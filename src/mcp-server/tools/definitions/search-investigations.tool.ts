/**
 * @fileoverview Search NHTSA defect investigations. Sourced from the ODI FLAT_INV.zip
 * bulk file (~5K deduplicated records), cached for 24 hours and ordered newest-opened first.
 * Make, model, and model year match on one vehicle association; every linked manufacturer and
 * recall campaign is listed; search rows carry full summaries only on request.
 * @module mcp-server/tools/definitions/search-investigations.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  DOCUMENT_MAX_LIMIT,
  documentFields,
  documentInputs,
  documentOptions,
} from '@/mcp-server/tools/document-page.js';
import {
  limitClampNotice,
  limitSchema,
  limitTooLargeMessage,
  type PageLimit,
  resolveLimit,
} from '@/mcp-server/tools/request-cap.js';
import { investigationsFileModifiedAt } from '@/services/nhtsa/bulk-metadata.js';
import {
  dateRangeSchema,
  describeDateRange,
  matchesDateRange,
  normalizeDateRange,
} from '@/services/nhtsa/date-range.js';
import {
  formatInvestigationDates,
  formatInvestigationHeading,
  nextPageHint,
  outOfBoundsMessage,
  renderNotice,
} from '@/services/nhtsa/format.js';
import {
  INVESTIGATION_TYPE_MAP,
  investigationStatusName,
  investigationTypeCode,
  investigationTypeName,
  matchedModels,
} from '@/services/nhtsa/investigation-match.js';
import { investigationCloseDate } from '@/services/nhtsa/investigation-status.js';
import { getNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { recordId } from '@/services/nhtsa/record-id.js';
import { documentIndex, documentPage, formatDocuments } from '@/services/nhtsa/safety-documents.js';
import {
  componentMatcher,
  localText,
  matchesTerms,
  queryTerms,
} from '@/services/nhtsa/search-text.js';
import type { Investigation, InvestigationVehicle } from '@/services/nhtsa/types.js';

const PAGE = {
  tool: 'nhtsa_search_investigations',
  defaultLimit: 20,
  maxLimit: 50,
} as const satisfies PageLimit;

/** The way back to the summaries a search page leaves out of its rows. */
const SUMMARIES_OMITTED =
  'Search rows omit summaries. To read any that NHTSA supplies, fetch one investigation by nhtsaId or repeat this search with includeSummary: true.';

/**
 * The type codes `investigationType` accepts: every code a loaded record carries, so a new ID
 * prefix needs no code change, plus the five named types' codes. Sorted.
 */
function acceptedTypeCodes(investigations: Investigation[]): string[] {
  const codes = new Set(INVESTIGATION_TYPE_MAP.keys());
  for (const { investigationType } of investigations) {
    if (investigationType) codes.add(investigationType);
  }
  return [...codes].sort();
}

/** The notice for an `investigationType` that is neither an accepted code nor a type name. */
function unrecognizedTypeNotice(value: string, codes: string[]): string {
  const names = [...INVESTIGATION_TYPE_MAP].map(([code, name]) => `${name} (${code})`);
  return `investigationType "${value}" is not a recognized investigation type. Accepted codes: ${codes.join(', ')}. Accepted names, matched whole ignoring case: ${names.join(', ')}.`;
}

/** The independent model and year lists do not describe which model years are covered. */
function vehicleGroups(rows: InvestigationVehicle[]) {
  const groups = new Map<string, { make?: string; model?: string; years: Set<number> }>();
  for (const { make, model, year } of rows) {
    const key = JSON.stringify([make, model]);
    let group = groups.get(key);
    if (!group) {
      group = { ...(make && { make }), ...(model && { model }), years: new Set() };
      groups.set(key, group);
    }
    if (year !== undefined) group.years.add(year);
  }
  const compare = (a = '', b = '') => Number(a > b) - Number(a < b);
  return [...groups.values()]
    .sort((a, b) => compare(a.make, b.make) || compare(a.model, b.model))
    .map(({ years, ...names }) => ({ ...names, years: [...years].sort((a, b) => a - b) }));
}

export const searchInvestigations = tool('nhtsa_search_investigations', {
  description:
    "Search NHTSA defect investigations — Preliminary Evaluations (PE), Engineering Analyses (EA), Defect Petitions (DP), Recall Queries (RQ), Audit Queries (AQ), and additional ODI types — newest-opened first. make, model, and modelYear match the investigation's vehicle associations, all on the same association; component matches its affected components. All filters are ANDed. Search rows leave out the full summary unless includeSummary is true. Use nhtsaId to fetch one investigation and its full summary when available. The exact ID can be the investigationId that nhtsa_search_recalls returns for a campaign. recallCampaigns lists the recall campaigns NHTSA links to an investigation; pass any to nhtsa_search_recalls as campaignNumber.",
  annotations: { readOnlyHint: true },
  inputAliases: { year: 'modelYear' },
  input: z.object({
    nhtsaId: z
      .string()
      .optional()
      .describe(
        'One exact NHTSA investigation ID (e.g. "EA23-003"), ignoring case, spaces and dashes. Fetches the full summary when available. Mutually exclusive with investigation search filters.',
      ),
    query: z
      .string()
      .optional()
      .describe(
        'Match every term in any order across ID, subject and summary, including when summaries are hidden. Each term is a case-insensitive substring of one field. Group phrases in double quotes, e.g. "air bag" Honda.',
      ),
    make: z
      .string()
      .optional()
      .describe(
        'Vehicle make on one of the investigation\'s vehicle associations (e.g., "TOYOTA"), matched case-insensitively within the name. A whole make also matches across spaces and hyphens. With model or modelYear, all must match the same association.',
      ),
    model: z
      .string()
      .optional()
      .describe(
        "Vehicle model on one of the investigation's vehicle associations, matched case-insensitively within the name. With make or modelYear, all must match the same association.",
      ),
    modelYear: z
      .number()
      .int()
      .optional()
      .describe(
        'Model year, a whole number. Matches when one vehicle association carries this year together with every supplied make and model; an investigation with no model year on any association never matches.',
      ),
    component: z
      .string()
      .optional()
      .describe(
        'Structured filter — matches against the investigation\'s affected components (e.g., "STEERING"). ANDed with other filters.',
      ),
    investigationType: z
      .string()
      .optional()
      .describe(
        'Filter by ODI investigation type, as a code or a name, ignoring case. The code is the leading letters of the NHTSA ID: "PE" (Preliminary Evaluation), "EA" (Engineering Analysis), "DP" (Defect Petition), "RQ" (Recall Query), "AQ" (Audit Query), and codes without a name such as "SQ", "EQ", "RP", "ID", "TA", and "C". A name matches whole ("Preliminary Evaluation", not "Preliminary"). A value that is neither returns no investigations, with a notice listing the accepted codes and names.',
      ),
    status: z
      .enum(['O', 'C', 'U'])
      .optional()
      .describe(
        'C selects investigations with a bulk close date. Of the rest, O selects those NHTSA lists as open and U selects the others. If the open list is unavailable, O selects all without a close date and U returns none. Omit to include all.',
      ),
    openDateRange: dateRangeSchema
      .optional()
      .describe(
        'Inclusive opened-date bounds in calendar-valid YYYY-MM-DD. ANDed with other filters; blank bounds are unset.',
      ),
    closeDateRange: dateRangeSchema
      .optional()
      .describe(
        'Inclusive closed-date bounds in calendar-valid YYYY-MM-DD. Active bounds exclude investigations without a bulk close date (O and U).',
      ),
    ...documentInputs.shape,
    includeDocuments: z
      .boolean()
      .optional()
      .describe(
        'With nhtsaId, list NHTSA document links and posting dates. Off by default. Searches return guidance instead.',
      ),
    includeSummary: z
      .boolean()
      .default(false)
      .describe(
        'Include available summaries in search rows. Off by default. Rows still show subjects, dates, vehicle associations and campaign links. An nhtsaId lookup includes the summary whenever NHTSA supplies one. A summary can run several thousand characters, so pair this with a small limit.',
      ),
    limit: limitSchema()
      .optional()
      .describe(
        `Investigations per page. Defaults to ${PAGE.defaultLimit}; at most ${PAGE.maxLimit} per page.`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Pagination offset into the matching investigations, ordered newest-opened first: open date descending, then ID descending, undated last. Defaults to 0.',
      ),
  }),
  output: z.object({
    totalCount: z.number().describe('Total matching investigations'),
    returned: z.number().describe('Number of investigations in this page'),
    offset: z.number().describe('Pagination offset used for this page'),
    limit: z.number().describe('Pagination limit used for this page'),
    investigations: z
      .array(
        z
          .object({
            nhtsaId: z.string().optional().describe('NHTSA investigation ID'),
            ...documentFields,
            investigationType: z.string().optional().describe('Investigation type code'),
            investigationTypeName: z.string().optional().describe('Investigation type name'),
            status: z
              .string()
              .optional()
              .describe(
                'C means closed. O means listed open, or status unknown when the open list is unavailable. U means no close date and absent from the open list. An exact nhtsaId lookup checks U for a close date in the details.',
              ),
            statusName: z
              .string()
              .optional()
              .describe('Open, Closed, or the reason the current status is unknown.'),
            makes: z.array(z.string()).optional().describe('Associated vehicle makes'),
            models: z.array(z.string()).optional().describe('Associated vehicle models'),
            years: z
              .array(z.number())
              .optional()
              .describe(
                'Model years across all makes and models, ascending. Look up an nhtsaId for the years belonging to each vehicle.',
              ),
            vehicles: z
              .array(
                z
                  .object({
                    make: z.string().optional().describe('Make as filed.'),
                    model: z.string().optional().describe('Model as filed.'),
                    years: z
                      .array(z.number())
                      .describe(
                        'Distinct model years for this make and model, ascending. Empty when no year was supplied.',
                      ),
                  })
                  .describe('One make and model with its associated years.'),
              )
              .optional()
              .describe(
                'Vehicle associations grouped by make and model on an nhtsaId lookup only.',
              ),
            components: z.array(z.string()).optional().describe('Affected components'),
            manufacturers: z
              .array(z.string())
              .optional()
              .describe("Manufacturers named on the investigation's vehicle associations"),
            subject: z.string().optional().describe('Investigation subject'),
            summary: z
              .string()
              .optional()
              .describe(
                'Summary when supplied by NHTSA. Included on an nhtsaId lookup or in search rows with includeSummary: true.',
              ),
            openDate: z.string().optional().describe('Date investigation opened (YYYY-MM-DD)'),
            closeDate: z
              .string()
              .optional()
              .describe(
                'Bulk close date (YYYY-MM-DD) or the US Eastern date from NHTSA details on an exact lookup.',
              ),
            recallCampaigns: z
              .array(z.string())
              .optional()
              .describe(
                'Recall campaigns linked to the investigation, as NHTSA lists them — pass any to nhtsa_search_recalls as campaignNumber',
              ),
          })
          .describe('A single NHTSA investigation'),
      )
      .describe('Matching investigations'),
  }),
  enrichment: {
    investigationsFileModifiedAt,
    effectiveQuery: z
      .string()
      .describe(
        'Applied filters as a readable string, e.g. make="Ford", status="O". investigationType shows the type code applied, also when given as a name.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance for unmatched filters, unknown investigationType, pages past the end, clamped limits and omitted summaries. Identifies unavailable status data or documents and document requests without an ID. Includes the last successful load time when investigation data is stale.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: renderNotice },
    investigationsFileModifiedAt: { label: 'Investigation file modified' },
  },
  errors: [
    {
      reason: 'mode_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'nhtsaId was combined with another filter.',
      recovery:
        'Use nhtsaId alone, or search filters including modelYear and openDateRange/closeDateRange. limit, offset, and includeSummary work with either.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A date bound is not a calendar-valid YYYY-MM-DD date.',
      recovery: 'Use calendar-valid YYYY-MM-DD dates such as 2025-01-01.',
      thrownBy: 'service',
    },
    {
      reason: 'inverted_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A range has after later than before.',
      recovery: 'Set after on or before before, or omit a bound.',
      thrownBy: 'service',
    },
    {
      reason: 'limit_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: `limit exceeds ${PAGE.maxLimit} rows or documentLimit exceeds ${DOCUMENT_MAX_LIMIT} links on a server set to reject over-maximum limits.`,
      recovery: `Request a limit of ${PAGE.maxLimit} or less and page through the rest with offset.`,
    },
  ],

  async handler(input, ctx) {
    const deadline = input.nhtsaId ? AbortSignal.timeout(45_000) : undefined;
    const svc = getNhtsaService();
    const offset = input.offset ?? 0;
    input = {
      ...input,
      nhtsaId: recordId(input.nhtsaId),
      query: localText(input.query ?? '').trim() || undefined,
      make: localText(input.make ?? '').trim() || undefined,
      model: localText(input.model ?? '').trim() || undefined,
      component: localText(input.component ?? '').trim() || undefined,
      investigationType: input.investigationType?.trim() || undefined,
    };
    const openDateRange = normalizeDateRange(input.openDateRange, 'openDateRange');
    const closeDateRange = normalizeDateRange(input.closeDateRange, 'closeDateRange');

    if (
      input.nhtsaId &&
      (input.query ||
        input.make ||
        input.model ||
        input.modelYear !== undefined ||
        input.component ||
        input.investigationType ||
        input.status ||
        openDateRange ||
        closeDateRange)
    ) {
      throw ctx.fail(
        'mode_conflict',
        'Provide either nhtsaId for one investigation, or search filters including date ranges — not both.',
      );
    }

    const pageLimit = resolveLimit(ctx, PAGE, input.limit);
    if (pageLimit.kind === 'rejected') {
      throw ctx.fail('limit_too_large', limitTooLargeMessage(pageLimit));
    }
    const limit = pageLimit.applied;

    // The caller's value as given, and the type code it selects (a type name selects its code).
    const type = input.investigationType
      ? { value: input.investigationType, code: investigationTypeCode(input.investigationType) }
      : undefined;

    // The service hands the records over newest-opened first; every filter below keeps that order.
    const notices: string[] = [];
    const options = documentOptions(ctx, PAGE.tool, input, input.nhtsaId, notices);
    const loaded = await svc.getInvestigations(
      ctx.signal,
      (notice) => notices.push(notice),
      (modifiedAt) => ctx.enrich({ investigationsFileModifiedAt: modifiedAt }),
    );
    let investigations = loaded;

    if (input.nhtsaId) {
      const nhtsaId = input.nhtsaId.toUpperCase();
      investigations = investigations.filter((i) => i.nhtsaId?.toUpperCase() === nhtsaId);
    }

    if (type) {
      investigations = investigations.filter((i) => i.investigationType === type.code);
    }
    if (input.status) {
      const status = input.status;
      investigations = investigations.filter((i) => i.status === status);
    }
    if (input.make || input.model || input.modelYear !== undefined) {
      const vehicle = { make: input.make, model: input.model, modelYear: input.modelYear };
      investigations = investigations.filter((i) => matchedModels(i, vehicle) !== undefined);
    }
    if (input.component) {
      const matchesComponent = componentMatcher(input.component);
      investigations = investigations.filter((i) => i.components?.some(matchesComponent));
    }
    const terms = input.query ? queryTerms(input.query) : undefined;
    if (terms) {
      investigations = investigations.filter((i) =>
        matchesTerms(terms, i.nhtsaId, i.subject, i.summary),
      );
    }

    investigations = investigations.filter(
      (i) =>
        matchesDateRange(i.openDate, openDateRange) &&
        matchesDateRange(i.closeDate, closeDateRange),
    );
    const totalCount = investigations.length;
    const page = investigations.slice(offset, offset + limit);
    // Only search pages suppress available summaries.
    const omitSummaries = !input.nhtsaId && !input.includeSummary;

    ctx.log.info('Investigation search', {
      nhtsaId: input.nhtsaId,
      query: input.query,
      make: input.make,
      model: input.model,
      modelYear: input.modelYear,
      component: input.component,
      includeSummary: input.includeSummary,
      totalCount,
      returned: page.length,
      offset,
      limit,
    });

    const appliedFilters = [
      input.nhtsaId ? `nhtsaId="${input.nhtsaId}"` : null,
      input.query ? `query="${input.query}"` : null,
      input.make ? `make="${input.make}"` : null,
      input.model ? `model="${input.model}"` : null,
      input.modelYear !== undefined ? `modelYear=${input.modelYear}` : null,
      input.component ? `component="${input.component}"` : null,
      type ? `investigationType="${type.code}"` : null,
      input.status ? `status="${input.status}"` : null,
      describeDateRange('openDateRange', openDateRange) || null,
      describeDateRange('closeDateRange', closeDateRange) || null,
    ].filter((f): f is string => f !== null);

    const effectiveQuery = appliedFilters.length > 0 ? appliedFilters.join(', ') : '(all)';
    ctx.enrich({ effectiveQuery });

    const clamped = limitClampNotice(pageLimit, { offset, returned: page.length, totalCount });
    if (clamped) notices.push(clamped);
    if (totalCount === 0) {
      const typeCodes = type ? acceptedTypeCodes(loaded) : [];
      if (input.nhtsaId) {
        notices.push(
          `No investigation has the ID "${input.nhtsaId}". IDs are a type prefix plus a number, e.g. "EA23003" or "PE24010" (some older IDs hold a letter, as in "EA78N34"); nhtsa_search_recalls returns one as investigationId for campaigns NHTSA links to an investigation.`,
        );
      } else if (type && !typeCodes.includes(type.code)) {
        // An unknown type alone explains the empty result: the other filters never come into it.
        notices.push(unrecognizedTypeNotice(type.value, typeCodes));
      } else if (closeDateRange && (input.status === 'O' || input.status === 'U')) {
        notices.push(
          `Status ${input.status} only selects investigations without a bulk close date. Omit closeDateRange or use status C to search by close date.`,
        );
      } else if (appliedFilters.length === 0) {
        notices.push(
          'No investigations found. This is unexpected — the investigations dataset should contain thousands of records.',
        );
      } else {
        notices.push(
          `No investigations matched the applied filters (${appliedFilters.join(', ')}). Filters are ANDed; try broadening by removing a filter. make, model, and modelYear must all match on the same vehicle association; component matches any of the investigation's components.`,
        );
      }
    } else if (page.length === 0) {
      notices.push(outOfBoundsMessage({ offset, limit, totalCount }));
    } else if (omitSummaries && page.some((i) => i.summary !== undefined)) {
      notices.push(SUMMARIES_OMITTED);
    }
    if (totalCount === 0 && terms) {
      if (!terms.length) notices.push('Supply words in query. Quotation marks alone cannot match.');
      else if (terms.length > 1) notices.push('Try fewer terms in query.');
    }
    let documents: ReturnType<typeof documentPage>;
    const exact = page[0];
    if (deadline && input.nhtsaId && exact && (options || exact.status === 'U')) {
      const id = input.nhtsaId.toUpperCase();
      const record = (await documentIndex('investigations', id, ctx.signal, deadline)).get(id);
      if (exact.status === 'U') {
        const closeDate = investigationCloseDate(record?.dateClosed);
        if (closeDate) page[0] = { ...exact, closeDate, status: 'C' };
        else
          notices.push(
            `NHTSA investigation details did not provide a verifiable close date for ${id}. Its status remains unknown.`,
          );
      }
      if (options) documents = documentPage(record, id, options, notices);
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      totalCount,
      returned: page.length,
      offset,
      limit,
      investigations: page.map((i) => ({
        nhtsaId: i.nhtsaId,
        ...documents,
        investigationType: i.investigationType,
        investigationTypeName: i.investigationType
          ? investigationTypeName(i.investigationType)
          : undefined,
        status: i.status,
        statusName: i.status ? investigationStatusName(i.status, i.listedOpen) : undefined,
        makes: i.makes && i.makes.length > 0 ? i.makes : undefined,
        models: i.models && i.models.length > 0 ? i.models : undefined,
        years: i.years && i.years.length > 0 ? i.years : undefined,
        ...(input.nhtsaId && { vehicles: vehicleGroups(i.vehicles) }),
        components: i.components && i.components.length > 0 ? i.components : undefined,
        manufacturers: i.manufacturers,
        subject: i.subject,
        ...(omitSummaries || i.summary === undefined ? {} : { summary: i.summary }),
        openDate: i.openDate,
        ...(i.closeDate && { closeDate: i.closeDate }),
        recallCampaigns: i.recallCampaigns,
      })),
    };
  },

  format: (result) => {
    if (result.totalCount === 0) {
      return [
        {
          type: 'text' as const,
          text: 'No investigations found matching the search criteria.',
        },
      ];
    }

    const lines = [
      `**${result.totalCount} investigation(s) found** (showing ${result.returned}, offset ${result.offset}, limit ${result.limit})\n`,
    ];
    const nextPage = nextPageHint(result);
    if (nextPage) lines.push(nextPage);

    /**
     * Upstream strings are Markdown-escaped so `content[]` reads back as `structuredContent`.
     * Names join on "; " because some makes, models, components, and manufacturer names contain
     * commas and none contains a semicolon; years and campaign numbers contain neither. A list is
     * escaped after the join: an element ending "&amp" escaped alone would form an entity with the
     * "; " after it.
     */
    const list = (values: string[], separator: string) =>
      escapeMarkdownInline(values.join(separator));

    for (const i of result.investigations) {
      lines.push(...formatInvestigationHeading(i));
      if (i.makes && i.makes.length > 0) lines.push(`**Makes:** ${list(i.makes, '; ')}`);
      if (i.models && i.models.length > 0) lines.push(`**Models:** ${list(i.models, '; ')}`);
      if (i.years && i.years.length > 0) lines.push(`**Years:** ${i.years.join(', ')}`);
      if (i.vehicles) {
        lines.push(`**Vehicles (${i.vehicles.length}):**`);
        for (const { make, model, years } of i.vehicles) {
          const name = [make, model].filter(Boolean).join(' ') || 'Unknown vehicle';
          lines.push(
            `- ${escapeMarkdownInline(name)} — ${years.length ? years.join(', ') : 'year unknown'}`,
          );
        }
      }
      if (i.components && i.components.length > 0)
        lines.push(`**Components:** ${list(i.components, '; ')}`);
      if (i.manufacturers && i.manufacturers.length > 0)
        lines.push(`**Manufacturers:** ${list(i.manufacturers, '; ')}`);
      if (i.subject) lines.push(`**Subject:** ${escapeMarkdownInline(i.subject)}`);
      lines.push(formatInvestigationDates(i));
      if (i.recallCampaigns && i.recallCampaigns.length > 0)
        lines.push(`**Recall Campaigns:** ${list(i.recallCampaigns, ', ')}`);
      if (i.summary) lines.push(`\n${escapeMarkdownInline(i.summary)}`);
      if (i.documents)
        lines.push(...formatDocuments(i.documents, i.documentCount, i.documentTotal));
      lines.push('');
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
