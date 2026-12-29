/**
 * @fileoverview Vehicle manufacturer communications and their individual NHTSA detail records.
 * @module services/nhtsa/bulletins
 */
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { groupProductYears } from './product-years.js';
import {
  documentsSchema,
  readDocuments,
  reportingDay,
  safetyData,
  safetyResults,
} from './safety-documents.js';

const vehicleSchema = z
  .object({
    make: z.string().optional().describe('Product make as filed.'),
    model: z.string().optional().describe('Product model as filed.'),
    years: z
      .array(z.string().describe('Product year as filed, including nonnumeric values.'))
      .describe('Distinct years in ascending order. Empty when no year was reported.'),
    type: z.string().optional().describe('NHTSA product type.'),
    manufacturer: z.string().optional().describe('Reporting manufacturer.'),
  })
  .describe('One vehicle or product covered by the communication.');

/** Search rows are summaries. Only the detail endpoint supplies links and covered products. */
export const bulletinSchema = z
  .object({
    nhtsaId: z
      .number()
      .int()
      .describe('NHTSA communication ID. Pass as nhtsaId to retrieve details.'),
    bulletinNumber: z.string().optional().describe('Manufacturer communication number.'),
    date: z
      .string()
      .optional()
      .describe('Communication date in YYYY-MM-DD, independent of document posting dates.'),
    components: z.array(z.string()).optional().describe('Affected component names.'),
    summary: z
      .string()
      .optional()
      .describe('Manufacturer summary. Check the documents for full warranty terms.'),
    documents: documentsSchema.optional(),
    vehicles: z
      .array(vehicleSchema)
      .optional()
      .describe(
        'Covered products grouped by make, model, type and manufacturer, including every reported year.',
      ),
  })
  .describe('A manufacturer communication filed with NHTSA.');

const communication = z.object({
  nhtsaIdNumber: z.int().positive(),
  manufacturerCommunicationNumber: z.string().nullish(),
  communicationDate: z.string().nullish(),
  components: z.array(z.object({ name: z.string().nullish() })).nullish(),
  summary: z.string().nullish(),
});
const detail = communication.extend({
  associatedDocuments: z.unknown().optional(),
  associatedDocumentsCount: z.number().nullish(),
  associatedProductsCount: z.number().nullish(),
  associatedProducts: z
    .array(
      z.object({
        type: z.string().nullish(),
        productYear: z.string().nullish(),
        productMake: z.string().nullish(),
        productModel: z.string().nullish(),
        manufacturer: z.string().nullish(),
      }),
    )
    .nullish(),
});

function normalize(record: z.infer<typeof communication>): z.infer<typeof bulletinSchema> {
  return {
    nhtsaId: record.nhtsaIdNumber,
    bulletinNumber: record.manufacturerCommunicationNumber || undefined,
    date: reportingDay(record.communicationDate),
    components: record.components?.flatMap((component) => (component.name ? [component.name] : [])),
    summary: record.summary || undefined,
  };
}

const variantSchema = z.object({
  vehicleId: z.int().nullish(),
  manufacturerCommunicationsCount: z.int().nonnegative().nullish(),
  safetyIssues: z.object({ manufacturerCommunications: z.array(communication) }),
});

/** Variant lists overlap. NHTSA can report a page-sized total and no next URL even on page one. */
async function vehicleBulletins(
  params: URLSearchParams,
  signal: AbortSignal,
  deadline: AbortSignal,
) {
  const pageSize = 50;
  const variants = new Set<number>();
  const bulletins = new Map<number, z.infer<typeof bulletinSchema>>();
  params.set('max', String(pageSize));
  for (let offset = 0; ; offset += pageSize) {
    params.set('offset', String(offset));
    const raw = await safetyData('vehicles/byYmmt', params, signal, deadline);
    const rows = safetyResults(raw, variantSchema);
    for (const { vehicleId, manufacturerCommunicationsCount: count, safetyIssues } of rows) {
      const records = safetyIssues.manufacturerCommunications;
      if (count != null && count !== records.length)
        throw serviceUnavailable(
          'NHTSA returned an incomplete bulletin list. Retry the vehicle search.',
        );
      if (vehicleId != null) {
        if (variants.has(vehicleId))
          throw serviceUnavailable(
            'NHTSA repeated a vehicle variant while listing bulletins. Retry the vehicle search.',
          );
        variants.add(vehicleId);
      }
      for (const record of records) {
        if (!bulletins.has(record.nhtsaIdNumber))
          bulletins.set(record.nhtsaIdNumber, normalize(record));
      }
    }
    if (rows.length < pageSize) return [...bulletins.values()];
    if (rows.every((row) => row.vehicleId == null))
      throw serviceUnavailable(
        'NHTSA omitted the variant IDs needed to page through bulletins. Retry the vehicle search.',
      );
  }
}

/** ID lookups use a different nested response from the vehicle search. */
export async function getBulletins(
  input: { make: string; model: string; modelYear: number } | { nhtsaId: number },
  signal: AbortSignal,
  deadline = AbortSignal.timeout(45_000),
): Promise<z.infer<typeof bulletinSchema>[]> {
  if ('nhtsaId' in input) {
    const params = new URLSearchParams({
      nhtsaId: String(input.nhtsaId),
      filter: 'issueType',
      filterValue: 'manufacturerCommunications',
    });
    const raw = await safetyData('safetyIssues/byNhtsaId', params, signal, deadline);
    const records = safetyResults(
      raw,
      z.object({ manufacturerCommunications: z.array(detail) }),
    ).flatMap((group) => group.manufacturerCommunications);
    if (!records.length) return [];
    const record = records.find((row) => row.nhtsaIdNumber === input.nhtsaId);
    if (!record) throw serviceUnavailable('NHTSA returned a different bulletin than requested.');
    const products = record.associatedProducts;
    const vehicles =
      products &&
      (record.associatedProductsCount == null || products.length === record.associatedProductsCount)
        ? groupProductYears(
            products.map((product) => ({
              product: {
                type: product.type || undefined,
                make: product.productMake || undefined,
                model: product.productModel || undefined,
                manufacturer: product.manufacturer || undefined,
              },
              year:
                product.productYear?.trim() === '9999'
                  ? undefined
                  : product.productYear?.trim() || undefined,
            })),
          )
        : undefined;
    const documents = readDocuments(record);
    return [
      { ...normalize(record), ...(documents && { documents }), ...(vehicles && { vehicles }) },
    ];
  }
  const params = new URLSearchParams({
    make: input.make,
    model: input.model,
    modelYear: String(input.modelYear),
    data: 'manufacturercommunications',
    productDetail: 'all',
  });
  return vehicleBulletins(params, signal, deadline);
}
