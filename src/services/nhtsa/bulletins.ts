/**
 * @fileoverview Vehicle manufacturer communications and their individual NHTSA detail records.
 * @module services/nhtsa/bulletins
 */
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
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
    modelYear: z
      .string()
      .optional()
      .describe('Product year as filed, including nonnumeric values.'),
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
      .describe('All products listed for this bulletin, including every vehicle year.'),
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

/** One vehicle variant contains the model's list. ID lookups use a different nested response. */
export async function getBulletins(
  input: { make: string; model: string; modelYear: number } | { nhtsaId: number },
  signal: AbortSignal,
): Promise<z.infer<typeof bulletinSchema>[]> {
  const deadline = AbortSignal.timeout(45_000);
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
        ? products.map((product) => ({
            type: product.type || undefined,
            make: product.productMake || undefined,
            model: product.productModel || undefined,
            modelYear: product.productYear || undefined,
            manufacturer: product.manufacturer || undefined,
          }))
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
    max: '1',
  });
  const raw = await safetyData('vehicles/byYmmt', params, signal, deadline);
  const rows = safetyResults(
    raw,
    z.object({
      manufacturerCommunicationsCount: z.int().nonnegative().nullish(),
      safetyIssues: z.object({ manufacturerCommunications: z.array(communication) }),
    }),
  );
  return rows.flatMap(({ manufacturerCommunicationsCount: count, safetyIssues }) => {
    const records = safetyIssues.manufacturerCommunications;
    if (count != null && count !== records.length)
      throw serviceUnavailable(
        'NHTSA returned an incomplete bulletin list. Retry the vehicle search.',
      );
    return records.map(normalize);
  });
}
