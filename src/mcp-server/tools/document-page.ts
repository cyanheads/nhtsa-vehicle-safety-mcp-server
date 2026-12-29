/**
 * @fileoverview Options shared by investigation and recall document pages.
 * @module mcp-server/tools/document-page
 */
import { type Context, type TypedFail, z } from '@cyanheads/mcp-ts-core';
import { documentsSchema } from '@/services/nhtsa/safety-documents.js';
import { queryTerms } from '@/services/nhtsa/search-text.js';
import { holdToCap, limitSchema } from './request-cap.js';

const defaultLimit = 100;
/** Shared by documentLimit validation, recovery and both tools' error contracts. */
export const DOCUMENT_MAX_LIMIT = 5000;

/** Leave options unset so explicit values can be disclosed when documents are off. */
export const documentInputs = z.object({
  documentQuery: z
    .string()
    .optional()
    .describe(
      'With includeDocuments, match every case-insensitive term in the document title or file name. Group phrases in double quotes.',
    ),
  documentOffset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('With includeDocuments, skip this many matching links per record. Defaults to 0.'),
  documentLimit: limitSchema('documentLimit')
    .optional()
    .describe(
      `With includeDocuments, return this many links per record, newest first. Defaults to ${defaultLimit}, at most ${DOCUMENT_MAX_LIMIT}.`,
    ),
});

/** These fields appear together only for a complete source list. */
export const documentFields = {
  documents: documentsSchema
    .optional()
    .describe(
      'Matching links on this page, newest posted first and undated last. See documentCount for all matches.',
    ),
  documentCount: z.number().optional().describe('Documents matching documentQuery before paging.'),
  documentTotal: z.number().optional().describe('Documents listed by NHTSA before filtering.'),
};

/** Resolve once per call so even a campaign prefix incurs a single clamp. */
export function documentOptions(
  ctx: Pick<Context, 'log'> & { fail: TypedFail<'limit_too_large'> },
  tool: 'nhtsa_search_recalls' | 'nhtsa_search_investigations',
  input: z.infer<typeof documentInputs> & { includeDocuments?: boolean | undefined },
  id: string | undefined,
  notices: string[],
) {
  const { documentQuery, documentLimit, documentOffset } = input;
  if (!input.includeDocuments) {
    if (documentQuery !== undefined || documentLimit !== undefined || documentOffset !== undefined)
      notices.push(
        'documentQuery, documentOffset and documentLimit have no effect without includeDocuments: true.',
      );
    return;
  }
  if (!id) {
    const field = tool === 'nhtsa_search_recalls' ? 'campaignNumber' : 'nhtsaId';
    notices.push(`Use includeDocuments with ${field} to list documents.`);
    return;
  }
  const cap = holdToCap(ctx, {
    tool,
    input: 'documentLimit',
    requested: documentLimit ?? defaultLimit,
    cap: DOCUMENT_MAX_LIMIT,
  });
  if (cap.kind === 'rejected') {
    throw ctx.fail(
      'limit_too_large',
      `documentLimit ${cap.requested} exceeds the maximum of ${cap.cap}.`,
      {
        recovery: {
          hint: `Request a documentLimit of ${cap.cap} or less and page through the rest with documentOffset.`,
        },
      },
    );
  }
  if (cap.kind === 'clamped')
    notices.push(`documentLimit ${cap.requested} was lowered to ${cap.applied} per record.`);
  return {
    limit: cap.applied,
    offset: documentOffset ?? 0,
    terms: documentQuery?.trim() ? queryTerms(documentQuery) : undefined,
  };
}
