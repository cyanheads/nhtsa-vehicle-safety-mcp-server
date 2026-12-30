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

const VARIANT_PAGE_SIZE = 50;
const SINGLE_BATCH_BULLETIN_LIMIT = 2000;
const MAX_VARIANT_CONCURRENCY = 3;
const INCOMPLETE_BULLETINS_MESSAGE =
  'NHTSA returned an incomplete bulletin list. Retry the vehicle search.';
const REPEATED_VARIANT_MESSAGE =
  'NHTSA repeated a vehicle variant while listing bulletins. Retry the vehicle search.';

interface VehicleQuery {
  readonly make: string;
  readonly model: string;
  readonly modelYear: number;
}

interface DiscoveredVariant {
  readonly count: number | null;
  readonly offset: number;
  readonly vehicleId: number | null;
}

type Bulletin = z.infer<typeof bulletinSchema>;
type Communication = z.infer<typeof communication>;

const discoveryVariantSchema = z
  .object({
    vehicleId: z.int().nullish(),
    manufacturerCommunicationsCount: z.int().nonnegative().nullish(),
  })
  .refine(
    (row) => row.vehicleId !== undefined || row.manufacturerCommunicationsCount !== undefined,
  );

const variantSchema = z.object({
  vehicleId: z.int().nullish(),
  manufacturerCommunicationsCount: z.int().nonnegative().nullish(),
  safetyIssues: z.object({ manufacturerCommunications: z.array(communication) }),
});

type VariantRow = z.infer<typeof variantSchema>;

function byYmmtParams(
  vehicle: VehicleQuery,
  data: 'none' | 'manufacturercommunications',
  max: number,
  offset: number,
): URLSearchParams {
  return new URLSearchParams({
    make: vehicle.make,
    model: vehicle.model,
    modelYear: String(vehicle.modelYear),
    data,
    productDetail: 'all',
    max: String(max),
    offset: String(offset),
  });
}

function validateVariantCountsAndId(
  row: VariantRow,
  expected: DiscoveredVariant,
): readonly Communication[] {
  if (expected.vehicleId !== null && row.vehicleId !== expected.vehicleId)
    throw serviceUnavailable(
      'NHTSA vehicle variants changed while listing bulletins. Retry the vehicle search.',
    );
  const records = row.safetyIssues.manufacturerCommunications;
  if (
    (row.manufacturerCommunicationsCount != null &&
      row.manufacturerCommunicationsCount !== records.length) ||
    (expected.count !== null && expected.count !== records.length)
  )
    throw serviceUnavailable(INCOMPLETE_BULLETINS_MESSAGE);
  return records;
}

function mergeVariants(
  rows: readonly (VariantRow | undefined)[],
  expected: readonly DiscoveredVariant[],
): Bulletin[] {
  if (rows.length !== expected.length) throw serviceUnavailable(INCOMPLETE_BULLETINS_MESSAGE);
  const seenVariantIds = new Set<number>();
  const bulletins = new Map<number, Bulletin>();
  for (const [index, target] of expected.entries()) {
    const row = rows[index];
    if (!row) throw serviceUnavailable(INCOMPLETE_BULLETINS_MESSAGE);
    const records = validateVariantCountsAndId(row, target);
    if (row.vehicleId != null) {
      if (seenVariantIds.has(row.vehicleId)) throw serviceUnavailable(REPEATED_VARIANT_MESSAGE);
      seenVariantIds.add(row.vehicleId);
    }
    for (const record of records) {
      if (!bulletins.has(record.nhtsaIdNumber))
        bulletins.set(record.nhtsaIdNumber, normalize(record));
    }
  }
  return [...bulletins.values()];
}

/**
 * Discover every variant's ID and bulletin count before downloading records. `data=none` shares
 * the endpoint's misleading `total`/`nextUrl`, so discovery continues across full 50-row pages.
 */
async function discoverVariants(
  vehicle: VehicleQuery,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<DiscoveredVariant[]> {
  const seenIds = new Set<number>();
  const discovered: DiscoveredVariant[] = [];
  for (let offset = 0; ; offset += VARIANT_PAGE_SIZE) {
    const params = byYmmtParams(vehicle, 'none', VARIANT_PAGE_SIZE, offset);
    const raw = await safetyData('vehicles/byYmmt', params, signal, deadline);
    const rows = safetyResults(raw, discoveryVariantSchema);
    for (const [index, row] of rows.entries()) {
      const vehicleId = row.vehicleId ?? null;
      if (vehicleId !== null) {
        if (seenIds.has(vehicleId)) throw serviceUnavailable(REPEATED_VARIANT_MESSAGE);
        seenIds.add(vehicleId);
      }
      discovered.push({
        count: row.manufacturerCommunicationsCount ?? null,
        offset: offset + index,
        vehicleId,
      });
    }
    if (rows.length < VARIANT_PAGE_SIZE) return discovered;
    if (rows.every((row) => row.vehicleId == null))
      throw serviceUnavailable(
        'NHTSA omitted the variant IDs needed to page through bulletins. Retry the vehicle search.',
      );
  }
}

/**
 * Fetch high-volume or multi-page variants individually (`max=1&offset=i`) with concurrency capped
 * at 3 so large multi-variant trucks stay under NHTSA's gateway timeout and rate ceiling, then
 * merge in discovery offset order regardless of completion order.
 */
async function fetchVariantsByOffset(
  vehicle: VehicleQuery,
  targets: readonly DiscoveredVariant[],
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<Bulletin[]> {
  const groupAbort = new AbortController();
  const workerSignal = AbortSignal.any([signal, groupAbort.signal]);
  const rowsByTarget: Array<VariantRow | undefined> = Array.from({ length: targets.length });
  let nextIndex = 0;
  let firstError: { error: unknown } | undefined;

  const worker = async (): Promise<void> => {
    for (;;) {
      if (firstError || workerSignal.aborted) return;
      const targetIndex = nextIndex++;
      const expected = targets[targetIndex];
      if (!expected) return;
      try {
        const params = byYmmtParams(vehicle, 'manufacturercommunications', 1, expected.offset);
        const raw = await safetyData('vehicles/byYmmt', params, workerSignal, deadline);
        const rows = safetyResults(raw, variantSchema);
        const [row] = rows;
        if (rows.length !== 1 || !row) throw serviceUnavailable(INCOMPLETE_BULLETINS_MESSAGE);
        validateVariantCountsAndId(row, expected);
        rowsByTarget[targetIndex] = row;
      } catch (error) {
        if (!firstError) {
          firstError = { error };
          groupAbort.abort();
        }
        return;
      }
    }
  };

  const workerCount = Math.min(MAX_VARIANT_CONCURRENCY, targets.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  signal.throwIfAborted();
  if (firstError) throw firstError.error;

  return mergeVariants(rowsByTarget, targets);
}

/**
 * Probe variants with `data=none` first, then return `[]` for empty or all-zero counts, fetch one
 * `max=50` batch when every variant fits on one page with known counts totaling at most 2,000, or
 * fetch nonzero/unknown-count variants via `max=1&offset=i` at bounded concurrency 3.
 */
async function vehicleBulletins(
  vehicle: VehicleQuery,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<Bulletin[]> {
  const discovered = await discoverVariants(vehicle, signal, deadline);
  if (!discovered.length) return [];

  let totalCount: number | undefined = 0;
  for (const { count } of discovered) {
    if (count === null) {
      totalCount = undefined;
      break;
    }
    totalCount += count;
  }
  if (totalCount === 0) return [];

  if (
    totalCount !== undefined &&
    discovered.length <= VARIANT_PAGE_SIZE &&
    totalCount <= SINGLE_BATCH_BULLETIN_LIMIT
  ) {
    const params = byYmmtParams(vehicle, 'manufacturercommunications', VARIANT_PAGE_SIZE, 0);
    const raw = await safetyData('vehicles/byYmmt', params, signal, deadline);
    return mergeVariants(safetyResults(raw, variantSchema), discovered);
  }

  const targets = discovered.filter((variant) => variant.count !== 0);
  return fetchVariantsByOffset(vehicle, targets, signal, deadline);
}

/** ID lookups use a different nested response from the vehicle search. */
export async function getBulletins(
  input: { make: string; model: string; modelYear: number } | { nhtsaId: number },
  signal: AbortSignal,
  deadline = AbortSignal.timeout(45_000),
): Promise<Bulletin[]> {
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
  return vehicleBulletins(input, signal, deadline);
}
