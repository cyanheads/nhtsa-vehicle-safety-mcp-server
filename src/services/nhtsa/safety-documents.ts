/**
 * @fileoverview NHTSA safety issue links shared by bulletins, recalls and investigations.
 * @module services/nhtsa/safety-documents
 */
import { z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getNhtsaService } from './nhtsa-service.js';

/** A document list belongs only to a matched record. Absence means the list is unknown. */
export const documentsSchema = z
  .array(
    z
      .object({
        title: z.string().describe('NHTSA document title. Several reports can share a title.'),
        url: z.string().describe('Direct link to the document.'),
        postedDate: z
          .string()
          .optional()
          .describe('Date posted by NHTSA (YYYY-MM-DD), when supplied.'),
      })
      .describe('A linked NHTSA document.'),
  )
  .describe('NHTSA documents, newest posted first. An empty list means no documents were listed.');

type Documents = z.infer<typeof documentsSchema>;
const calendarDate = z.iso.date();

/** NHTSA supplies UTC timestamps and occasionally leaves dates blank. */
export function reportingDay(timestamp?: string | null): string | undefined {
  return calendarDate.safeParse(timestamp?.split('T', 1)[0]).data;
}

const rawDocuments = z.array(
  z.object({
    summary: z.string().nullish(),
    fileName: z.string().nullish(),
    url: z.url({ protocol: /^https?$/ }),
    loadDate: z.string().nullish(),
  }),
);

/** Never turn a missing, incomplete or malformed attachment list into a claim of zero links. */
export function readDocuments(record: {
  associatedDocuments?: unknown;
  associatedDocumentsCount?: number | null | undefined;
}): Documents | undefined {
  const raw = rawDocuments.safeParse(record.associatedDocuments);
  if (
    !raw.success ||
    (record.associatedDocumentsCount != null && record.associatedDocumentsCount !== raw.data.length)
  )
    return;
  return raw.data
    .map((doc) => ({
      title: doc.summary || doc.fileName || doc.url,
      url: doc.url,
      postedDate: reportingDay(doc.loadDate),
    }))
    .sort((a, b) => (b.postedDate ?? '').localeCompare(a.postedDate ?? ''));
}

/** Render a link per document, retaining repeated titles and dates. */
export function formatDocuments(documents: Documents): string[] {
  if (!documents.length) return ['**Documents:** None listed.'];
  return [
    '**Documents:**',
    ...documents.map(
      (doc) =>
        `- ${doc.postedDate ? `${doc.postedDate} — ` : ''}${markdownLink(doc.title, doc.url)}`,
    ),
  ];
}

/** Bound retries and backoffs together, including time spent on the base record. */
export async function safetyData(
  path: 'vehicles/byYmmt' | 'safetyIssues/byNhtsaId',
  params: URLSearchParams,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<unknown> {
  const combined = AbortSignal.any([signal, deadline]);
  try {
    const data = await getNhtsaService().getSafetyData(path, params, combined);
    combined.throwIfAborted();
    return data;
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted)
      throw timeout('The NHTSA safety data request timed out.', undefined, { cause: error });
    throw error;
  }
}

/** Validate this API's nested envelope independently of the legacy recall/complaint API. */
export function safetyResults<T>(raw: unknown, row: z.ZodType<T>): T[] {
  const response = z
    .object({
      meta: z.object({ status: z.literal(200).optional() }).optional(),
      results: z.array(row),
    })
    .safeParse(raw);
  if (!response.success)
    throw serviceUnavailable('NHTSA returned an unreadable safety issue response.');
  return response.data.results;
}

const recordSchema = z.object({
  nhtsaCampaignNumber: z.string().optional(),
  nhtsaActionNumber: z.string().optional(),
  associatedDocuments: z.unknown(),
  associatedDocumentsCount: z.number().nullish(),
});

/** A prefix resolves in one request. Only exact full IDs can receive a record's links. */
export async function documentIndex(
  kind: 'recalls' | 'investigations',
  nhtsaId: string,
  signal: AbortSignal,
  deadline: AbortSignal,
): Promise<Map<string, Documents>> {
  const index = new Map<string, Documents>();
  try {
    const raw = await safetyData(
      'safetyIssues/byNhtsaId',
      new URLSearchParams({ nhtsaId }),
      signal,
      deadline,
    );
    const rows = safetyResults(
      raw,
      z.object({
        recalls: z.array(recordSchema).optional(),
        investigations: z.array(recordSchema).optional(),
      }),
    );
    for (const group of rows) {
      for (const record of group[kind] ?? []) {
        const id = kind === 'recalls' ? record.nhtsaCampaignNumber : record.nhtsaActionNumber;
        const documents = readDocuments(record);
        if (id && documents) index.set(id.toUpperCase(), documents);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    // The handler names each missing record in its notice, including on upstream failure.
  }
  return index;
}
