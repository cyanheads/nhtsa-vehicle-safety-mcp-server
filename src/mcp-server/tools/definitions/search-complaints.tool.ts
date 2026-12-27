/**
 * @fileoverview Search consumer safety complaints by vehicle. Summarizes by component
 * and returns the most recent complaints.
 * @module mcp-server/tools/definitions/search-complaints.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  limitClampNotice,
  limitSchema,
  limitTooLargeMessage,
  type PageLimit,
  resolveLimit,
} from '@/mcp-server/tools/request-cap.js';
import { complaintSummarySchema, summarizeComplaints } from '@/services/nhtsa/complaint-summary.js';
import {
  classifyDateRange,
  dateRangeSchema,
  describeDateRange,
  normalizeDateRange,
} from '@/services/nhtsa/date-range.js';
import {
  formatText,
  nextPageHint,
  outOfBoundsMessage,
  pluralize,
  renderNotice,
} from '@/services/nhtsa/format.js';
import { getNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import {
  componentMatcher,
  localText,
  matchesTerms,
  queryTerms,
  requestText,
} from '@/services/nhtsa/search-text.js';
import type {
  Complaint,
  ComponentBreakdown,
  UnreliableIncidentDateReason,
} from '@/services/nhtsa/types.js';
import { splitComponentNames, UNRELIABLE_INCIDENT_DATE_REASONS } from '@/services/nhtsa/types.js';

const PAGE = {
  tool: 'nhtsa_search_complaints',
  defaultLimit: 20,
  maxLimit: 50,
} as const satisfies PageLimit;

/** What each rejection reason contradicts, in the words a reader of the rendered line needs. */
const INCIDENT_DATE_REJECTIONS: Record<UnreliableIncidentDateReason, string> = {
  postdates_filing: 'falls after the complaint was filed',
  predates_model_year: 'predates the vehicle model year',
};

/**
 * Render the incident date. A date NHTSA reported but the record contradicts is disclosed
 * rather than shown as the incident date or hidden entirely — "Not available" would claim
 * NHTSA holds no date, which is a different fact. The raw reason token rides along so a client
 * reading only `content[]` gets the same machine-readable verdict `structuredContent` carries.
 *
 * Both fields render independently: the service sets one or the other, but format() owes every
 * declared output field a rendering rather than a rendering conditional on a sibling. Both dates
 * are escaped: the service passes an incident date it cannot parse through as NHTSA sent it.
 */
function formatIncidentDate(complaint: {
  dateOfIncident?: string | undefined;
  unreliableIncidentDate?: { reported: string; reason: UnreliableIncidentDateReason } | undefined;
}): string {
  const parts: string[] = [];
  if (complaint.dateOfIncident) parts.push(escapeMarkdownInline(complaint.dateOfIncident));
  const unreliable = complaint.unreliableIncidentDate;
  if (unreliable) {
    parts.push(
      `Unreliable (${unreliable.reason}) — NHTSA reported ${escapeMarkdownInline(unreliable.reported)}, which ${INCIDENT_DATE_REJECTIONS[unreliable.reason]}`,
    );
  }
  return parts.join(' · ') || 'Not available';
}

/**
 * Render the severity fields NHTSA recorded on a complaint, false and zero included, so an
 * explicitly clean report is distinguishable from one the complainant left blank. Returns
 * undefined when NHTSA reported none of them.
 */
function formatComplaintSeverity(complaint: {
  crash?: boolean | undefined;
  fire?: boolean | undefined;
  numberOfInjuries?: number | undefined;
  numberOfDeaths?: number | undefined;
}): string | undefined {
  const yesNo = (value: boolean) => (value ? 'yes' : 'no');
  const reported: string[] = [];
  if (complaint.crash !== undefined) reported.push(`Crash: ${yesNo(complaint.crash)}`);
  if (complaint.fire !== undefined) reported.push(`Fire: ${yesNo(complaint.fire)}`);
  if (complaint.numberOfInjuries !== undefined) {
    reported.push(`Injuries: ${complaint.numberOfInjuries}`);
  }
  if (complaint.numberOfDeaths !== undefined) {
    reported.push(`Deaths: ${complaint.numberOfDeaths}`);
  }

  return reported.length > 0 ? reported.join(' | ') : undefined;
}

const outcome = z.enum(['crash', 'fire', 'injury', 'death']);

function reported(c: Complaint, severity: z.infer<typeof outcome>): boolean {
  switch (severity) {
    case 'crash':
    case 'fire':
      return c[severity] === true;
    case 'injury':
      return c.numberOfInjuries !== undefined && c.numberOfInjuries > 0;
    case 'death':
      return c.numberOfDeaths !== undefined && c.numberOfDeaths > 0;
  }
}

function formatCounts(counts: Omit<ComponentBreakdown, 'component' | 'count'>): string {
  const { crashCount, fireCount, injuryCount, deathCount } = counts;
  return `${crashCount} ${pluralize(crashCount, 'crash', 'crashes')}, ${fireCount} ${pluralize(fireCount, 'fire')}, ${injuryCount} ${pluralize(injuryCount, 'injury', 'injuries')}, ${deathCount} ${pluralize(deathCount, 'death')}`;
}

export const searchComplaints = tool('nhtsa_search_complaints', {
  description:
    'Search consumer safety complaints filed with NHTSA for a specific vehicle. Combine narrative, severity, component and filing date filters. Totals and component counts cover all matches before paging. Narrative counts reflect the words owners used, not failure rates. Complaint data may be cached for up to ten minutes.',
  annotations: { readOnlyHint: true },
  inputAliases: { year: 'modelYear' },
  input: z.object({
    make: z.string().trim().min(1).describe('Nonblank vehicle manufacturer.'),
    model: z.string().trim().min(1).describe('Nonblank vehicle model.'),
    modelYear: z.number().int().describe('Model year, a whole number.'),
    query: z
      .string()
      .optional()
      .describe(
        'Search complaint summaries for every term in any order, ignoring case. Terms match within words. Use double quotes for a phrase, e.g. "rod bearing" stall. Blank means unset.',
      ),
    severity: z
      .array(outcome)
      .optional()
      .describe(
        'Keep complaints reporting any selected outcome. Crash and fire require a true flag, injury and death a positive reported count. An empty list leaves outcomes unfiltered.',
      ),
    component: z
      .string()
      .optional()
      .describe(
        'Filter to complaints naming a component (e.g., "ENGINE", "AIR BAGS", "SERVICE BRAKES, HYDRAULIC"). Matches case-insensitively within each component name a complaint lists, so "BRAKES" matches "SERVICE BRAKES, HYDRAULIC". Omit to see all.',
      ),
    dateRange: dateRangeSchema
      .optional()
      .describe(
        'Filter by dateComplaintFiled, independently of the incident date. Either inclusive bound excludes complaints with missing or invalid filing dates.',
      ),
    limit: limitSchema()
      .optional()
      .describe(
        `Complaint narratives per page. Defaults to ${PAGE.defaultLimit}; at most ${PAGE.maxLimit} per page. componentBreakdown always reflects all matching complaints.`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Pagination offset into the filing-date-descending complaint list. Defaults to 0. componentBreakdown is unaffected by pagination.',
      ),
  }),
  output: z.object({
    ...complaintSummarySchema.shape,
    returned: z.number().describe('Number of complaints in this page'),
    offset: z.number().describe('Pagination offset used for this page'),
    limit: z.number().describe('Pagination limit used for this page'),
    complaints: z
      .array(
        z
          .object({
            odiNumber: z.number().optional().describe('NHTSA complaint ID'),
            dateOfIncident: z
              .string()
              .optional()
              .describe('Date the incident occurred (ISO YYYY-MM-DD)'),
            unreliableIncidentDate: z
              .object({
                reported: z.string().describe('The incident date NHTSA reported, ISO YYYY-MM-DD'),
                reason: z
                  .enum(UNRELIABLE_INCIDENT_DATE_REASONS)
                  .describe(
                    'What the reported date contradicts: "postdates_filing" — it falls after this complaint was filed; "predates_model_year" — it falls before a vehicle of this model year existed.',
                  ),
              })
              .optional()
              .describe(
                "An incident date NHTSA reported that this complaint's own filing date or model year rules out — report it as contradicted, never as when the incident happened. Appears in place of dateOfIncident, never alongside it; both absent means NHTSA reported no incident date at all.",
              ),
            dateComplaintFiled: z
              .string()
              .optional()
              .describe('Date complaint was filed (ISO YYYY-MM-DD)'),
            components: z
              .string()
              .optional()
              .describe(
                'Affected component names as NHTSA lists them, joined by a bare comma. A name can itself contain ", " (e.g., "SERVICE BRAKES, HYDRAULIC,AIR BAGS" is two names).',
              ),
            summary: z.string().optional().describe('Consumer-reported description'),
            crash: z.boolean().optional().describe('Involved a crash'),
            fire: z.boolean().optional().describe('Involved a fire'),
            numberOfInjuries: z.number().optional().describe('Number of injuries'),
            numberOfDeaths: z.number().optional().describe('Number of deaths'),
            vin: z.string().optional().describe('VIN prefix (partial)'),
          })
          .describe('A single consumer complaint'),
      )
      .describe('Paginated slice of the most recent complaints, date-descending'),
  }),
  enrichment: {
    effectiveQuery: z
      .string()
      .describe(
        '"make model modelYear" with active component, narrative, severity and filing date filters.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when the vehicle has no complaints, filters exclude every complaint, the requested page overshoots the result set, or limit was lowered to the page maximum. Counts otherwise matching complaints excluded for unknown filing dates.',
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A dateRange bound is not a calendar-valid YYYY-MM-DD date.',
      recovery: 'Use calendar-valid YYYY-MM-DD dates, for example 2024-02-29.',
      thrownBy: 'service',
    },
    {
      reason: 'inverted_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'dateRange.after is later than dateRange.before.',
      recovery: 'Set after on or before before, or omit a bound.',
      thrownBy: 'service',
    },
    {
      reason: 'limit_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: `limit exceeds the ${PAGE.maxLimit}-row page maximum on a server set to reject an over-maximum limit rather than lower it.`,
      recovery: `Request a limit of ${PAGE.maxLimit} or less and page through the rest with offset.`,
    },
  ],

  async handler(input, ctx) {
    const dateRange = normalizeDateRange(input.dateRange, 'dateRange');
    const make = requestText(input.make);
    const model = requestText(input.model);
    const component = localText(input.component ?? '').trim();
    const query = localText(input.query ?? '').trim();
    const severity = [...new Set(input.severity)];
    const terms = query ? queryTerms(query) : undefined;
    const pageLimit = resolveLimit(ctx, PAGE, input.limit);
    if (pageLimit.kind === 'rejected') {
      throw ctx.fail('limit_too_large', limitTooLargeMessage(pageLimit));
    }
    const svc = getNhtsaService();
    const limit = pageLimit.applied;
    const offset = input.offset ?? 0;
    const onFile = await svc.getComplaintsByVehicle(make, model, input.modelYear, ctx.signal);
    const matchesComponent = component && componentMatcher(component);
    const matches =
      matchesComponent || terms || severity.length
        ? onFile.filter((c) => {
            if (severity.length && !severity.some((value) => reported(c, value))) return false;
            if (matchesComponent && !splitComponentNames(c.components).some(matchesComponent))
              return false;
            return !terms || matchesTerms(terms, c.summary);
          })
        : onFile;
    let unknownDates = 0;
    const complaints = dateRange
      ? matches.filter(({ dateComplaintFiled }) => {
          const status = classifyDateRange(dateComplaintFiled, dateRange);
          if (status === 'unknown') unknownDates++;
          return status === 'inside';
        })
      : matches;

    const sorted = [...complaints].sort(
      (a, b) =>
        new Date(b.dateComplaintFiled ?? 0).getTime() -
        new Date(a.dateComplaintFiled ?? 0).getTime(),
    );
    const page = sorted.slice(offset, offset + limit);

    ctx.log.info('Complaint search', {
      make,
      model,
      modelYear: input.modelYear,
      component,
      severity,
      total: complaints.length,
      returned: page.length,
      offset,
      limit,
    });

    const effectiveQuery = [
      `${make} ${model} ${input.modelYear}`,
      component && `component=${component}`,
      query && `query=${query}`,
      severity.length > 0 && `severity=${severity.join(',')}`,
      describeDateRange('dateRange', dateRange),
    ]
      .filter(Boolean)
      .join(' ');
    ctx.enrich({ effectiveQuery });
    const notices: string[] = [];
    const clamped = limitClampNotice(pageLimit, {
      offset,
      returned: page.length,
      totalCount: complaints.length,
    });
    if (clamped) notices.push(clamped);
    if (unknownDates > 0) {
      notices.push(
        unknownDates === 1
          ? 'Excluded 1 complaint with an unknown filing date.'
          : `Excluded ${unknownDates} complaints with unknown filing dates.`,
      );
    }
    if (onFile.length === 0) {
      notices.push(
        'No complaints found. This vehicle may have no complaints on file, or NHTSA may list them under another model name. List the names with nhtsa_lookup_vehicles operation="dataset_models" for this make and model year, then search complaints under each.',
      );
    } else if (terms?.length === 0) {
      notices.push('Supply words in query or omit it to search without a narrative filter.');
    } else if (!matches.length && (query || severity.length)) {
      const filters = [
        component && 'component',
        query && 'query',
        severity.length && 'severity',
      ].filter(Boolean);
      notices.push(
        `The vehicle has complaints, but none match the selected filters. Try removing a filter (${filters.join(', ')}).`,
      );
      if (query) notices.push('Try fewer terms or another wording.');
    } else if (matches.length === 0) {
      notices.push(
        dateRange
          ? 'The vehicle has complaints, but none match the component filter. Omit component and dateRange to see all complaints.'
          : 'The vehicle has complaints, but none match the component filter. Omit component to see every component on file for this vehicle.',
      );
    } else if (complaints.length === 0) {
      notices.push(
        unknownDates === matches.length
          ? 'Omit dateRange to include complaints with unknown filing dates.'
          : 'No known filing dates match the filing date range. Broaden or omit dateRange to see more complaints.',
      );
    } else if (page.length === 0) {
      notices.push(outOfBoundsMessage({ offset, limit, totalCount: complaints.length }));
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return {
      ...summarizeComplaints(complaints),
      returned: page.length,
      offset,
      limit,
      complaints: page,
    };
  },

  format: (result) => {
    const total = `**${result.totalCount} complaint(s)** (${formatCounts(result)})`;
    if (result.totalCount === 0) {
      return [
        {
          type: 'text' as const,
          text: `${total}\n\nNo complaints found matching the search criteria. Returned ${result.returned}, offset ${result.offset}, limit ${result.limit}.`,
        },
      ];
    }

    const lines = [total];

    lines.push('## Component Breakdown\n');
    for (const b of result.componentBreakdown) {
      lines.push(
        `- **${escapeMarkdownInline(b.component)}:** ${b.count} ${pluralize(b.count, 'complaint')} (${formatCounts(b)})`,
      );
    }

    lines.push(
      `\n## Recent Complaints (returned ${result.returned} of ${result.totalCount}, offset ${result.offset}, limit ${result.limit}, date-descending)\n`,
    );
    const nextPage = nextPageHint(result);
    if (nextPage) lines.push(nextPage);
    for (const c of result.complaints) {
      const flags: string[] = [];
      if (c.crash) flags.push('CRASH');
      if (c.fire) flags.push('FIRE');
      const injuries = c.numberOfInjuries ?? 0;
      const deaths = c.numberOfDeaths ?? 0;
      if (injuries > 0) flags.push(`${injuries} ${pluralize(injuries, 'injury', 'injuries')}`);
      if (deaths > 0) flags.push(`${deaths} ${pluralize(deaths, 'death')}`);
      const flagStr = flags.length > 0 ? ` [${flags.join(', ')}]` : '';

      lines.push(
        `**#${c.odiNumber ?? 'Unknown'}** — ${formatIncidentDate(c)} (filed ${formatText(c.dateComplaintFiled)})${flagStr}`,
      );
      const severity = formatComplaintSeverity(c);
      if (severity) lines.push(`Reported: ${severity}`);
      if (c.vin) lines.push(`VIN: ${escapeMarkdownInline(c.vin)}`);
      lines.push(`Components: ${formatText(c.components)}`);
      lines.push(`${formatText(c.summary)}\n`);
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
