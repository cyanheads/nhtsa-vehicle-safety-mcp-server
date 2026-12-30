/**
 * @fileoverview Search recall campaigns by campaign number, by vehicle, or broadly across
 * NHTSA's recall flat files by vehicle, text, component, advisory and received date. Date bounds apply
 * in every mode.
 * @module mcp-server/tools/definitions/search-recalls.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createCounter, escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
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
import { recallFilesModifiedAt, renderRecallDates } from '@/services/nhtsa/bulk-metadata.js';
import {
  dateRangeSchema,
  describeDateRange,
  matchesDateRange,
  normalizeDateRange,
} from '@/services/nhtsa/date-range.js';
import {
  formatRecallAdvisories,
  formatText,
  nextPageHint,
  outOfBoundsMessage,
  renderNotice,
} from '@/services/nhtsa/format.js';
import { lookupMake, makeQuery, uncheckedMakeNotice } from '@/services/nhtsa/make-lookup.js';
import { getNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { completionSchema } from '@/services/nhtsa/recall-completion.js';
import { recordId } from '@/services/nhtsa/record-id.js';
import { documentIndex, documentPage, formatDocuments } from '@/services/nhtsa/safety-documents.js';
import { localText, queryTerms, requestText } from '@/services/nhtsa/search-text.js';
import type { IndexedRecall } from '@/services/nhtsa/types.js';

const vehiclePages = createCounter(
  'nhtsa.recall.vehicle_pages',
  'Paged vehicle recall lookups',
  '{lookup}',
);

const PAGE = {
  tool: 'nhtsa_search_recalls',
  defaultLimit: 20,
  maxLimit: 50,
} as const satisfies PageLimit;

/** Bounds one live recall lookup, retries and campaign enrichment included. */
const CALL_TIMEOUT_MS = 45_000;

const listFormat = new Intl.ListFormat('en', { type: 'conjunction' });

/**
 * The broad-search notice for zero matches: the filters to relax, named as the caller sends
 * them. Composed from which filters are set, never from their values.
 */
function noMatchNotice(filters: string[], byName: boolean): string {
  const relax = `No recall campaign matches ${listFormat.format(filters)}. Relax or remove ${filters.length > 1 ? 'one of these filters' : 'this filter'}.`;
  return byName
    ? `${relax} The make and model filters match whole names as NHTSA's recall records spell them, ignoring case, and NHTSA may file a vehicle's recalls under another model name: nhtsa_lookup_vehicles operation="dataset_models" lists a make and model year's names and tags the ones recall records use "recalls".`
    : relax;
}

/** The way back to the campaign text a default broad page leaves out of its rows. */
const TEXT_OMITTED =
  "Broad-search rows leave out each campaign's summary, consequence, remedy, and notes: look one campaign up by campaignNumber for its text, every vehicle it covers, and its investigationId when NHTSA links one, or repeat this search with includeSummary: true.";

/** A broad row without the campaign text `includeSummary` opts into. */
function withoutCampaignText({
  summary: _summary,
  consequence: _consequence,
  remedy: _remedy,
  notes: _notes,
  ...row
}: IndexedRecall) {
  return row;
}

export const searchRecalls = tool('nhtsa_search_recalls', {
  description:
    'Search recalls by NHTSA campaign number, vehicle, text or manufacturer campaign number. campaignNumber returns every covered vehicle, the latest reported repair counts when available and document links with includeDocuments enabled. A full make, model and modelYear without query, component or advisory returns all recalls in NHTSA order unless limit or offset requests a newest-first page. All other searches page through the recall files newest first. These broad searches apply every filter, including vehicle fields together on a single record, and omit campaign text unless includeSummary is true. The received date in the files can fall one day before the date the lookups report.',
  annotations: { readOnlyHint: true },
  inputAliases: { year: 'modelYear' },
  input: z.object({
    campaignNumber: z
      .string()
      .optional()
      .describe(
        'One NHTSA campaign number (e.g., "20V682000"). Spaces and dashes are ignored. A 6-character number (e.g., "00V419") returns every campaign it covers, each with its own detail and vehicles. Omit vehicle fields, query, component, advisory, limit and offset. For a manufacturer campaign number use query instead.',
      ),
    make: z
      .string()
      .optional()
      .describe(
        'Vehicle make. An empty vehicle lookup tries one space/hyphen alternate. Broad searches match the whole name, ignoring case, spaces and hyphens.',
      ),
    model: z
      .string()
      .optional()
      .describe('Vehicle model. Broad searches match the whole name, ignoring case.'),
    modelYear: z.number().int().optional().describe('Vehicle model year, a whole number.'),
    query: z
      .string()
      .optional()
      .describe(
        'Search the recall files for every term in any order across manufacturer campaign number, summary, consequence, remedy and notes, even with text hidden. Each term matches a case-insensitive substring of one field. Double quotes group phrases, e.g. "loss of drive power". A manufacturer number such as 25S77 also works alone.',
      ),
    component: z
      .string()
      .optional()
      .describe(
        'Search the recall files for a case-insensitive substring within any single component name, e.g. TRACTION BATTERY.',
      ),
    advisory: z
      .enum(['do_not_drive', 'park_outside'])
      .optional()
      .describe(
        'Search the recall files for campaigns issued with this advisory, regardless of whether individual vehicles have since been repaired.',
      ),
    dateRange: dateRangeSchema
      .optional()
      .describe(
        'Inclusive received-date bounds in YYYY-MM-DD, in every mode; a bound alone is a broad search. Blank bounds are unset; records without a usable date are excluded only with active bounds.',
      ),
    ...documentInputs.shape,
    includeDocuments: z
      .boolean()
      .optional()
      .describe(
        'With campaignNumber, list document links and posting dates for each matching campaign. Off by default. Other searches return guidance instead.',
      ),
    includeSummary: z
      .boolean()
      .default(false)
      .describe(
        "Include each campaign's summary, consequence, remedy and notes in broad-search rows. Off by default. Campaign and live vehicle lookups always return the text. A campaign's text can run past a thousand characters, so pair this with a small limit.",
      ),
    limit: limitSchema()
      .optional()
      .describe(
        `Campaigns per broad or vehicle page. Defaults to ${PAGE.defaultLimit}; at most ${PAGE.maxLimit} per page. Omit both limit and offset for all vehicle recalls. Unavailable with campaignNumber.`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Skip this many newest-first broad or vehicle matches. Defaults to 0. Unavailable with campaignNumber.',
      ),
  }),
  output: z.object({
    recalls: z
      .array(
        z
          .object({
            campaignNumber: z.string().describe('NHTSA campaign number'),
            manufacturerCampaignNumber: z
              .string()
              .optional()
              .describe(
                'Manufacturer campaign number when reported in the recall files, on broad searches only.',
              ),
            ...documentFields,
            completion: completionSchema
              .optional()
              .describe(
                'Latest submitted quarterly or annual completion report for this full campaign number, when available on campaign lookups.',
              ),
            manufacturer: z.string().describe('Vehicle/equipment manufacturer'),
            component: z
              .string()
              .optional()
              .describe(
                'Campaign and vehicle lookups show only the API component, which can differ from the component that matched. A broad search joins all of the campaign\'s components with " | ".',
              ),
            summary: z
              .string()
              .optional()
              .describe(
                'Recall summary. Campaign and vehicle lookups always return it; broad-search rows carry it only with includeSummary: true. Omitted for older campaigns whose record leaves it blank.',
              ),
            consequence: z
              .string()
              .optional()
              .describe(
                'Safety consequence. Campaign and vehicle lookups always return it; broad-search rows carry it only with includeSummary: true. Omitted for older campaigns whose record leaves it blank.',
              ),
            remedy: z
              .string()
              .optional()
              .describe(
                'Corrective action. Campaign and vehicle lookups always return it; broad-search rows carry it only with includeSummary: true. Omitted for older campaigns whose record leaves it blank.',
              ),
            notes: z
              .string()
              .optional()
              .describe(
                "NHTSA's recall notes as published: the defect description for many campaigns received before 2000, and NHTSA's hotline sentence on most received since 2010. Campaign and vehicle lookups always return it; broad-search rows carry it only with includeSummary: true. Omitted when NHTSA leaves it blank.",
              ),
            reportReceivedDate: z.string().describe('Date received by NHTSA (ISO YYYY-MM-DD)'),
            potentialUnitsAffected: z
              .number()
              .optional()
              .describe('Units affected (campaign queries and broad searches)'),
            affectedVehicles: z
              .array(
                z
                  .object({
                    make: z.string().optional().describe('Vehicle make'),
                    model: z.string().optional().describe('Vehicle model'),
                    modelYears: z
                      .array(z.number().describe('Model year'))
                      .describe(
                        'Distinct model years in ascending order, empty when no year was reported.',
                      ),
                  })
                  .describe('One vehicle covered by the campaign'),
              )
              .optional()
              .describe(
                'Every distinct make and model the campaign covers, grouped across years. For parts and tires, make names the brand and model names the part.',
              ),
            investigationId: z
              .string()
              .optional()
              .describe(
                'ODI investigation that preceded this campaign, when NHTSA links one (campaign queries) — pass it as nhtsaId to nhtsa_search_investigations for the full record.',
              ),
            parkIt: z.boolean().optional().describe('Do-not-drive advisory when provided by NHTSA'),
            parkOutSide: z
              .boolean()
              .optional()
              .describe('Park-outside advisory when provided by NHTSA'),
            overTheAirUpdate: z
              .boolean()
              .optional()
              .describe(
                "OTA update availability when provided by NHTSA. Never set by a broad search: NHTSA's recall files carry no such flag.",
              ),
          })
          .describe('A single recall campaign'),
      )
      .describe('Matching recall campaigns; in a broad search, one page of them'),
    totalCount: z.number().describe('Total matching recalls across all pages'),
    pageScope: z
      .literal('vehicle')
      .optional()
      .describe(
        'Identifies a vehicle page, which retains the campaign text even when includeSummary is false.',
      ),
    returned: z.number().optional().describe('Campaigns on this broad or vehicle page'),
    offset: z.number().optional().describe('Offset used for this broad or vehicle page'),
    limit: z.number().optional().describe('Limit used for this broad or vehicle page'),
  }),
  enrichment: {
    recallFilesModifiedAt,
    effectiveQuery: z
      .string()
      .describe(
        'Campaign number, vehicle with any matching alternate make, or broad-search filters as key=value pairs with make and model uppercased as matched, plus any active date bounds.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when no recalls match: for a broad search, which filters to relax; for a vehicle lookup or a broad search by make or model, that nhtsa_lookup_vehicles operation="dataset_models" lists the model names a make and model year go by and tags the ones recall records use "recalls". Also explains a date range that excluded every recall, an offset past the last match, a limit lowered to the page maximum, and how to get back the campaign text a broad-search page leaves out. Names an alternate make spelling a vehicle lookup could not read. Explains unavailable reports or documents and includes the last successful load time for stale reports or broad-search data.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: renderNotice },
    recallFilesModifiedAt: { render: renderRecallDates },
  },
  errors: [
    {
      reason: 'mode_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A campaign lookup included vehicle fields, component, advisory, query or paging, or a vehicle lookup requested paging while it was disabled.',
      recovery: 'Use either campaignNumber or make + model + modelYear, not both.',
    },
    {
      reason: 'missing_required_combo',
      code: JsonRpcErrorCode.ValidationError,
      when: 'No campaignNumber, make, model, modelYear, component, advisory, query or active dateRange bound was supplied.',
      recovery:
        'Provide a campaignNumber, or at least one of make, model, modelYear, component, advisory, query, or a dateRange bound.',
    },
    {
      reason: 'limit_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: `limit exceeds ${PAGE.maxLimit} rows or documentLimit exceeds ${DOCUMENT_MAX_LIMIT} links on a server set to reject over-maximum limits.`,
      recovery: `Request a limit of ${PAGE.maxLimit} or less and page through the rest with offset.`,
    },
    {
      reason: 'campaign_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The campaignNumber did not match any NHTSA recall.',
      recovery: 'Verify the campaign number format like 24V744000, or query by vehicle.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A dateRange bound is not a calendar-valid YYYY-MM-DD date.',
      recovery: 'Use calendar-valid YYYY-MM-DD dates such as 2025-01-01.',
      thrownBy: 'service',
    },
    {
      reason: 'inverted_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'dateRange.after is later than dateRange.before.',
      recovery: 'Set after on or before before, or omit a bound.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const svc = getNhtsaService();
    input = {
      ...input,
      campaignNumber: recordId(input.campaignNumber),
      make: (input.make && requestText(input.make)) || undefined,
      model: (input.model && requestText(input.model)) || undefined,
      component: (input.component && localText(input.component).trim()) || undefined,
      query: localText(input.query ?? '').trim() || undefined,
    };
    const dateRange = normalizeDateRange(input.dateRange, 'dateRange');
    const dateQuery = describeDateRange('dateRange', dateRange);

    if (input.campaignNumber && (input.make || input.model || input.modelYear !== undefined)) {
      throw ctx.fail(
        'mode_conflict',
        'Provide either campaignNumber OR make/model/modelYear, not both.',
      );
    }
    const requiresFiles = input.component || input.advisory || input.query;
    if (requiresFiles && input.campaignNumber) {
      throw ctx.fail(
        'mode_conflict',
        'Campaign lookups cannot filter by component, advisory or query.',
        {
          recovery: {
            hint: 'Drop component, advisory and query for a campaign lookup, or omit campaignNumber for a broad search.',
          },
        },
      );
    }
    const vehicle =
      !requiresFiles && input.make && input.model && input.modelYear != null
        ? { make: input.make, model: input.model, modelYear: input.modelYear }
        : undefined;
    const paging = input.limit !== undefined || input.offset !== undefined;
    if (paging && (input.campaignNumber || (vehicle && !getServerConfig().vehiclePaging))) {
      throw ctx.fail(
        'mode_conflict',
        input.campaignNumber
          ? 'A campaign number returns every match at once.'
          : 'Vehicle recall paging is disabled on this server.',
        {
          recovery: {
            hint: 'Drop limit and offset to get every match at once, or omit campaignNumber and at least one vehicle field to page a broad search.',
          },
        },
      );
    }

    const notices: string[] = [];
    const options = documentOptions(ctx, PAGE.tool, input, input.campaignNumber, notices);
    // Campaign number lookup; a 6-character number can cover several campaigns
    if (input.campaignNumber) {
      const deadline = AbortSignal.timeout(CALL_TIMEOUT_MS);
      const deadlineMs = Date.now() + CALL_TIMEOUT_MS;
      const signal = AbortSignal.any([ctx.signal, deadline]);
      const campaigns = await svc.getRecallCampaigns(input.campaignNumber, signal);
      ctx.log.info('Campaign lookup', {
        campaignNumber: input.campaignNumber,
        campaigns: campaigns.length,
      });

      if (campaigns.length === 0) {
        throw ctx.fail(
          'campaign_not_found',
          `No recall found for campaign "${input.campaignNumber}". Verify the campaign number format (e.g., "24V744000").`,
        );
      }

      ctx.enrich({ effectiveQuery: [input.campaignNumber, dateQuery].filter(Boolean).join(' ') });
      const matching = campaigns.filter((campaign) =>
        matchesDateRange(campaign.receivedDate, dateRange),
      );
      const remainingMs = deadline.aborted ? 0 : Math.max(0, deadlineMs - Date.now());
      const waitMs = Math.min(20_000, remainingMs);
      ctx.signal.throwIfAborted();
      const [reports, links] = await Promise.all([
        matching.length && waitMs > 0
          ? svc.getRecallCompletionWithin(waitMs, ctx.signal)
          : undefined,
        matching.length && options && remainingMs > 0
          ? documentIndex('recalls', input.campaignNumber.toUpperCase(), ctx.signal, deadline)
          : undefined,
      ]);
      ctx.signal.throwIfAborted();
      if (matching.length && reports?.kind !== 'ready')
        notices.push(
          reports?.kind === 'pending'
            ? 'Recall completion reports are still loading. Retry later for reported counts.'
            : 'Recall completion reports are unavailable. Retry later for reported counts.',
        );
      if (reports?.kind === 'ready' && reports.staleNotice) notices.push(reports.staleNotice);
      const recalls = matching.map((campaign) => {
        const id = campaign.campaignNumber.toUpperCase();
        const completion = reports?.kind === 'ready' && reports.value.get(campaign.campaignNumber);
        return {
          ...(options && documentPage(links?.get(id), id, options, notices)),
          ...(completion && { completion }),
          campaignNumber: campaign.campaignNumber,
          manufacturer: campaign.manufacturer,
          component: campaign.component,
          ...(campaign.summary !== undefined ? { summary: campaign.summary } : {}),
          ...(campaign.consequence !== undefined ? { consequence: campaign.consequence } : {}),
          ...(campaign.remedy !== undefined ? { remedy: campaign.remedy } : {}),
          ...(campaign.notes !== undefined ? { notes: campaign.notes } : {}),
          reportReceivedDate: campaign.receivedDate,
          ...(campaign.potentialUnitsAffected !== undefined
            ? { potentialUnitsAffected: campaign.potentialUnitsAffected }
            : {}),
          affectedVehicles: campaign.affectedVehicles,
          ...(campaign.investigationId !== undefined
            ? { investigationId: campaign.investigationId }
            : {}),
          ...(campaign.parkIt !== undefined ? { parkIt: campaign.parkIt } : {}),
          ...(campaign.parkOutSide !== undefined ? { parkOutSide: campaign.parkOutSide } : {}),
          ...(campaign.overTheAirUpdate !== undefined
            ? { overTheAirUpdate: campaign.overTheAirUpdate }
            : {}),
        };
      });
      if (recalls.length === 0)
        notices.push(
          campaigns.length === 1
            ? 'The campaign exists, but no recalls match the date range. Broaden or remove the date bounds.'
            : `The campaign number covers ${campaigns.length} campaigns, but none match the date range. Broaden or remove the date bounds.`,
        );
      if (notices.length) ctx.enrich.notice(notices.join(' '));
      return { recalls, totalCount: recalls.length };
    }

    // Vehicle-scoped lookup
    if (vehicle) {
      const pageLimit = paging ? resolveLimit(ctx, PAGE, input.limit) : undefined;
      if (pageLimit?.kind === 'rejected')
        throw ctx.fail('limit_too_large', limitTooLargeMessage(pageLimit));
      if (pageLimit) {
        vehiclePages.add(1);
        ctx.log.info('Paged vehicle recall lookup', {
          limit: pageLimit.applied,
          offset: input.offset ?? 0,
        });
      }
      const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
      const {
        rows: all,
        alternate,
        unchecked,
      } = await lookupMake(vehicle.make, signal, (name, bound) =>
        svc.getRecallsByVehicle(name, vehicle.model, vehicle.modelYear, bound),
      );
      const uncheckedMake = uncheckedMakeNotice({ recalls: unchecked });
      if (uncheckedMake) notices.push(uncheckedMake);

      const recalls = all.filter((r) => matchesDateRange(r.reportReceivedDate, dateRange));

      ctx.log.info('Vehicle recall search', {
        make: vehicle.make,
        model: vehicle.model,
        modelYear: vehicle.modelYear,
        count: recalls.length,
      });

      const effectiveQuery = [`${vehicle.make} ${vehicle.model} ${vehicle.modelYear}`, dateQuery]
        .filter(Boolean)
        .join(' ');
      ctx.enrich({ effectiveQuery: makeQuery(effectiveQuery, { recalls: alternate }) });
      if (all.length > 0 && recalls.length === 0) {
        notices.push(
          'The vehicle has recalls, but none match the date range. Broaden or remove the date bounds.',
        );
      } else if (all.length === 0) {
        notices.push(
          'No recalls found. This vehicle may have no recalls on file, or NHTSA may list them under another model name. List the names with nhtsa_lookup_vehicles operation="dataset_models" for this make and model year, then search recalls under each name it tags "recalls". If a name tagged "recalls" still finds none, search it with make and model and no modelYear: that broad search matches the recall files\' spelling.',
        );
      }

      const totalCount = recalls.length;
      if (pageLimit) {
        const limit = pageLimit.applied;
        const offset = input.offset ?? 0;
        recalls.sort(
          (a, b) =>
            b.reportReceivedDate.localeCompare(a.reportReceivedDate) ||
            b.campaignNumber.localeCompare(a.campaignNumber),
        );
        const rows = recalls.slice(offset, offset + limit);
        const page = { limit, offset, totalCount, returned: rows.length };
        const clamp = limitClampNotice(pageLimit, page);
        if (clamp) notices.push(clamp);
        if (totalCount && !rows.length) notices.push(outOfBoundsMessage(page));
        if (notices.length) ctx.enrich.notice(notices.join(' '));
        return { ...page, pageScope: 'vehicle' as const, recalls: rows };
      }
      if (notices.length) ctx.enrich.notice(notices.join(' '));
      return { recalls, totalCount };
    }

    // Broad search of the recall flat files
    const { make, model, modelYear, component, advisory, query } = input;
    const filters = [
      ...(make ? ['make'] : []),
      ...(model ? ['model'] : []),
      ...(modelYear != null ? ['modelYear'] : []),
      ...(component ? ['component'] : []),
      ...(advisory ? ['advisory'] : []),
      ...(query ? ['query'] : []),
      ...(dateRange ? ['dateRange'] : []),
    ];
    if (filters.length === 0) {
      throw ctx.fail(
        'missing_required_combo',
        "Provide campaignNumber for one recall, make + model + modelYear for one vehicle's recalls, or at least one of make, model, modelYear, component, advisory, query, or a dateRange bound to search every campaign.",
      );
    }
    const pageLimit = resolveLimit(ctx, PAGE, input.limit);
    if (pageLimit.kind === 'rejected') {
      throw ctx.fail('limit_too_large', limitTooLargeMessage(pageLimit));
    }
    const limit = pageLimit.applied;
    const offset = input.offset ?? 0;
    const {
      recalls,
      totalCount,
      recallFilesModifiedAt: modifiedAt,
    } = await svc.searchRecallFiles(
      {
        make,
        model,
        modelYear,
        dateRange,
        limit,
        offset,
        ...(component && { component }),
        ...(advisory && { advisory }),
        ...(query && { query }),
      },
      ctx.signal,
      (notice) => notices.push(notice),
    );

    ctx.log.info('Broad recall search', {
      make,
      model,
      modelYear,
      dateQuery,
      includeSummary: input.includeSummary,
      total: totalCount,
      returned: recalls.length,
      offset,
      limit,
    });

    ctx.enrich({
      ...(modifiedAt && { recallFilesModifiedAt: modifiedAt }),
      effectiveQuery: [
        make && `make=${make.toUpperCase()}`,
        model && `model=${model.toUpperCase()}`,
        modelYear != null && `modelYear=${modelYear}`,
        component && `component=${component}`,
        advisory && `advisory=${advisory}`,
        query && `query=${query}`,
        dateQuery,
      ]
        .filter(Boolean)
        .join(' '),
    });
    const clamped = limitClampNotice(pageLimit, { offset, returned: recalls.length, totalCount });
    if (clamped) notices.push(clamped);
    const queried = query && queryTerms(query);
    if (totalCount === 0) {
      notices.push(noMatchNotice(filters, Boolean(make || model)));
      if (queried)
        notices.push(
          queried.length
            ? 'query does not search NHTSA campaign numbers. Pass one as campaignNumber.'
            : 'Supply words in query. Quotation marks alone cannot match.',
        );
    } else if (recalls.length === 0) {
      notices.push(outOfBoundsMessage({ offset, limit, totalCount }));
    } else if (
      !input.includeSummary &&
      recalls.some((r) =>
        [r.summary, r.consequence, r.remedy, r.notes].some((text) => text !== undefined),
      )
    ) {
      if (queried) notices.push('query can match text these rows leave out.');
      notices.push(TEXT_OMITTED);
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      recalls: input.includeSummary ? recalls : recalls.map(withoutCampaignText),
      totalCount,
      returned: recalls.length,
      offset,
      limit,
    };
  },

  format: (result) => {
    const page = formatPage(result);
    if (result.totalCount === 0) {
      const none = 'No recalls found matching the search criteria.';
      return [{ type: 'text' as const, text: page ? `${none}\n\n${page}` : none }];
    }

    // Lookups show unavailable fields explicitly. Broad rows omit text unless requested.
    const broad = result.returned !== undefined && !result.pageScope;
    const textLine = (label: string, value: string | undefined) =>
      value || !broad ? [`**${label}:** ${formatText(value)}`] : [];

    const lines = [`**${result.totalCount} recall(s) found**\n`];
    if (page) lines.push(page);
    for (const r of result.recalls) {
      const alerts: string[] = [];
      if (r.parkIt) alerts.push('DO NOT DRIVE');
      if (r.parkOutSide) alerts.push('PARK OUTSIDE');
      if (r.overTheAirUpdate) alerts.push('OTA update available');
      const alertStr = alerts.length > 0 ? ` [${alerts.join(', ')}]` : '';

      lines.push(`### ${escapeMarkdownInline(r.campaignNumber)}${alertStr}`);
      if (r.component) lines.push(`**Component:** ${escapeMarkdownInline(r.component)}`);
      if (r.potentialUnitsAffected != null) {
        lines.push(`**Units Affected:** ${r.potentialUnitsAffected}`);
      }
      lines.push(`**Date:** ${escapeMarkdownInline(r.reportReceivedDate)}`);
      if (r.completion) {
        const c = r.completion;
        lines.push(
          `**Completion:** ${escapeMarkdownInline(c.reportingPeriod)} (submitted ${c.submittedDate}) — ${c.unitsInvolved} involved, ${c.unitsRemedied} remedied, ${c.unitsUnreachable} unreachable, ${c.unitsRemoved} removed`,
        );
      }
      lines.push(`**Manufacturer:** ${escapeMarkdownInline(r.manufacturer)}`);
      if (r.manufacturerCampaignNumber)
        lines.push(
          `**Manufacturer campaign number:** ${escapeMarkdownInline(r.manufacturerCampaignNumber)}`,
        );
      lines.push(`**Advisories:** ${formatRecallAdvisories(r)}`);
      if (r.investigationId) {
        lines.push(
          `**Investigation:** ${escapeMarkdownInline(r.investigationId)} — pass as nhtsaId to nhtsa_search_investigations`,
        );
      }
      if (r.affectedVehicles && r.affectedVehicles.length > 0) {
        lines.push(`**Affected Vehicles (${r.affectedVehicles.length}):**`);
        for (const v of r.affectedVehicles) {
          // Join, then escape once: an element's trailing `&amp` must not meet a separator.
          const vehicle = [v.modelYears.join(', '), v.make, v.model].filter(Boolean).join(' ');
          lines.push(`- ${escapeMarkdownInline(vehicle)}`);
        }
      }
      if (r.summary) lines.push('', escapeMarkdownInline(r.summary));
      else if (!broad) lines.push('', 'Summary: Not available');
      const details = [
        ...textLine('Consequence', r.consequence),
        ...textLine('Remedy', r.remedy),
        ...(r.notes ? [`**Notes:** ${escapeMarkdownInline(r.notes)}`] : []),
      ];
      if (details.length > 0) lines.push('', ...details);
      if (r.documents)
        lines.push(...formatDocuments(r.documents, r.documentCount, r.documentTotal));
      lines.push('');
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});

/** A broad or vehicle page, with the next offset while matches remain. */
function formatPage(result: {
  pageScope?: 'vehicle' | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
  returned?: number | undefined;
  totalCount: number;
}): string | undefined {
  const { limit, offset, returned, totalCount } = result;
  const parts = [
    returned !== undefined && `returned ${returned} of ${totalCount}`,
    offset !== undefined && `offset ${offset}`,
    limit !== undefined && `limit ${limit}`,
  ].filter(Boolean);
  if (parts.length === 0) return;
  const line = `**Page:** ${result.pageScope ? 'vehicle, ' : ''}${parts.join(', ')}, newest received date first\n`;
  const nextPage = nextPageHint({ offset: offset ?? 0, returned: returned ?? 0, totalCount });
  return nextPage ? `${line}\n${nextPage}` : line;
}
