/**
 * @fileoverview NHTSA safety issue links shared by bulletins, recalls and investigations.
 * @module services/nhtsa/safety-documents
 */
import { z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getNhtsaService } from './nhtsa-service.js';
import { matchesTerms } from './search-text.js';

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

interface DocumentRecord {
  associatedDocuments?: unknown;
  associatedDocumentsCount?: unknown;
}

/** Validate the entire list before filtering, even when only one link was requested. */
function matchingDocuments(record: DocumentRecord, terms?: readonly string[]) {
  const raw = rawDocuments.safeParse(record.associatedDocuments);
  if (!raw.success) return record.associatedDocuments == null ? 'missing' : 'unreadable';
  if (
    record.associatedDocumentsCount != null &&
    record.associatedDocumentsCount !== raw.data.length
  )
    return 'incomplete';
  const matches = terms
    ? raw.data.filter((doc) =>
        matchesTerms(terms, doc.summary ?? undefined, doc.fileName ?? undefined),
      )
    : raw.data;
  const documents = matches
    .map((doc) => ({
      title: doc.summary || doc.fileName || doc.url,
      url: doc.url,
      postedDate: reportingDay(doc.loadDate),
    }))
    .sort((a, b) => (b.postedDate ?? '').localeCompare(a.postedDate ?? ''));
  return { documents, documentTotal: raw.data.length, documentCount: documents.length };
}

/** Bulletin details return the complete list without paging. */
export function readDocuments(record: DocumentRecord): Documents | undefined {
  const matches = matchingDocuments(record);
  return typeof matches === 'string' ? undefined : matches.documents;
}

/** Resolve a single full ID after primary record filters and pagination. */
export function documentPage(
  record: DocumentRecord | undefined,
  id: string,
  page: { terms: readonly string[] | undefined; offset: number; limit: number },
  notices: string[],
) {
  const matches = record && matchingDocuments(record, page.terms);
  if (typeof matches === 'string' || !matches) {
    const reason = matches ? ` The document list is ${matches}.` : '';
    notices.push(`NHTSA documents could not be loaded for ${id}.${reason}`);
    return;
  }
  const { documentCount, documentTotal } = matches;
  const documents = matches.documents.slice(page.offset, page.offset + page.limit);
  const next = page.offset + documents.length;
  if (documentTotal && !documentCount) {
    notices.push(
      `No documents matched documentQuery for ${id}. Try fewer terms or omit documentQuery.`,
    );
  } else if (documentCount && !documents.length) {
    notices.push(
      `documentOffset=${page.offset} is past the end for ${id}. Try a smaller documentOffset.`,
    );
  } else if (next < documentCount) {
    notices.push(`For more documents for ${id}, continue at documentOffset=${next}.`);
  }
  return { documents, documentCount, documentTotal };
}

/** Render a link per document, retaining repeated titles and dates. */
export function formatDocuments(documents: Documents, count?: number, total?: number): string[] {
  const heading =
    count !== undefined && total !== undefined
      ? `**Documents:** ${count} matched of ${total} listed, showing ${documents.length}.`
      : '**Documents:**';
  if (!documents.length) return [total ? heading : `${heading} None listed.`];
  return [
    heading,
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
  dateClosed: z.unknown().optional(),
  associatedDocuments: z.unknown().optional(),
  associatedDocumentsCount: z.unknown().optional(),
});

/** A prefix resolves in one request. Only exact full IDs can receive a record's links. */
export async function documentIndex(
  kind: 'recalls' | 'investigations',
  nhtsaId: string,
  signal: AbortSignal,
  deadline: AbortSignal,
) {
  const index = new Map<string, z.infer<typeof recordSchema>>();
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
        if (id) index.set(id.toUpperCase(), record);
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof McpError)) throw error;
    // The handler names each missing record in its notice, including on upstream failure.
  }
  return index;
}
