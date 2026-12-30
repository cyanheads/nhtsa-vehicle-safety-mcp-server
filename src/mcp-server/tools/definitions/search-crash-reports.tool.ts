/**
 * @fileoverview Search the latest SGO report versions by engagement, vehicle and incident.
 * @module mcp-server/tools/definitions/search-crash-reports.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  limitClampNotice,
  limitSchema,
  limitTooLargeMessage,
  resolveLimit,
} from '@/mcp-server/tools/request-cap.js';
import { crashReportSchema, crashSystem } from '@/services/nhtsa/crash-reports.js';
import {
  dateRangeSchema,
  describeDateRange,
  normalizeDateRange,
} from '@/services/nhtsa/date-range.js';
import {
  formatText,
  outOfBoundsMessage,
  pluralize,
  renderNotice,
} from '@/services/nhtsa/format.js';
import { getNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import {
  componentMatcher,
  localText,
  makeKey,
  matchesTerms,
  queryTerms,
  requestText,
} from '@/services/nhtsa/search-text.js';

const TOOL_NAME = 'nhtsa_search_crash_reports';
const PAGE = { tool: TOOL_NAME, defaultLimit: 20, maxLimit: 50 } as const;
const caveat =
  'Reports can be incomplete, unverified or duplicated. Counts lack exposure data and cannot establish crash rates.';
const severity = z.enum(['fatality', 'serious', 'moderate', 'minor', 'no_injury', 'unknown']);

function severityGroup(value?: string): z.infer<typeof severity> {
  switch (value?.split(' W/')[0]) {
    case 'Fatality':
      return 'fatality';
    case 'Serious':
      return 'serious';
    case 'Moderate':
      return 'moderate';
    case 'Minor':
      return 'minor';
    case 'No Injuries Reported':
    case 'Property Damage. No Injured Reported':
    case 'No Injured Reported':
      return 'no_injury';
    default:
      return 'unknown';
  }
}

/** Counts use the complete filtered set, even on a page beyond the last report. */
export const searchCrashReports = tool(TOOL_NAME, {
  title: 'Search automated-driving and driver-assistance crash reports',
  description: `Search NHTSA Standing General Order 2021-01 incident reports, including archived filings. Returns the latest version per report and counts distinct known incident IDs. Combine filters or omit all for overall totals. ${caveat}`,
  annotations: { readOnlyHint: true },
  inputAliases: { year: 'modelYear' },
  input: z.object({
    reportId: z
      .string()
      .optional()
      .describe(
        'Report ID such as 13781-8739. A citation like 13781-8739-1 also returns the latest version.',
      ),
    make: z.string().optional().describe('Whole vehicle make, ignoring case, spaces and hyphens.'),
    model: z.string().optional().describe('Whole model name, ignoring case.'),
    modelYear: z.number().int().optional().describe('Subject vehicle model year.'),
    reportingEntity: z
      .string()
      .optional()
      .describe('Case-insensitive substring of the filing organization name.'),
    query: z
      .string()
      .optional()
      .describe(
        'Match every word in published narrative text, ignoring case. Use double quotes for phrases.',
      ),
    system: crashSystem
      .optional()
      .describe(
        'Reported engagement from 30 seconds before the crash through its end. driver_assistance means ADAS engaged and automated_driving means ADS engaged. other covers systems verified as not engaged and unknown engagement.',
      ),
    severity: severity
      .optional()
      .describe(
        'Highest injury severity alleged. Includes hospitalization variants. Blank severity counts as unknown.',
      ),
    state: z.string().optional().describe('State or territory abbreviation, e.g. CA.'),
    dateRange: dateRangeSchema
      .optional()
      .describe(
        'Include both boundary months in full. Discard unknown months only with active bounds.',
      ),
    includeNarrative: z
      .boolean()
      .optional()
      .describe(
        'Return published narratives. Defaults to false. Report ID lookups always include available text.',
      ),
    limit: limitSchema()
      .optional()
      .describe(`Reports per page. Defaults to ${PAGE.defaultLimit}, at most ${PAGE.maxLimit}.`),
    offset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Number of matching reports to skip. Defaults to zero.'),
  }),
  output: z.object({
    reports: z
      .array(crashReportSchema.describe('A single crash report at its latest version.'))
      .describe(
        'Latest filings, newest incident month first, then report ID. Undated reports come last.',
      ),
    reportCount: z.number().describe('Matching reports before pagination.'),
    incidentCount: z.number().describe('Distinct known incident IDs across matching reports.'),
    reportsWithoutIncidentId: z
      .number()
      .describe(
        'Matching reports excluded from incidentCount because their incident ID is missing.',
      ),
    severityCounts: z
      .record(severity, z.number())
      .describe('Matching report counts by alleged severity before pagination.'),
    excludedUndated: z
      .number()
      .describe(
        'Reports not ruled out by other known filter values that were excluded because the incident month is unknown.',
      ),
    returned: z.number().describe('Reports on this page.'),
    offset: z.number().describe('Starting offset.'),
    limit: z.number().describe('Applied page size.'),
    nextOffset: z
      .number()
      .optional()
      .describe('Starting offset of the next page, when one remains.'),
  }),
  enrichment: {
    effectiveQuery: z.string().describe('Active filters, or all reports.'),
    notice: z
      .string()
      .describe('Interpretation, coverage, unknown-value exclusion and paging guidance.'),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'invalid_report_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'reportId is malformed.',
      recovery: 'Use a report ID like 13781-8739 or a citation like 13781-8739-1.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A dateRange bound is invalid.',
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
      when: 'limit exceeds the page maximum and clamping is disabled.',
      recovery: `Request a limit of ${PAGE.maxLimit} or less and page through the rest with offset.`,
    },
  ],
  async handler(input, ctx) {
    const citation = input.reportId && requestText(input.reportId);
    const reportId = citation && /^(\d+-\d+)(?:-\d+)?$/.exec(citation)?.[1];
    if (citation && !reportId) throw ctx.fail('invalid_report_id', 'Invalid crash report ID.');
    const make = input.make && localText(input.make).trim();
    const makeMatch = make && makeKey(make);
    const model = input.model && localText(input.model).trim();
    const modelMatch = model?.toLowerCase();
    const state = input.state?.trim().toUpperCase();
    const entity = input.reportingEntity && localText(input.reportingEntity).trim();
    const matchesEntity = entity && componentMatcher(entity);
    const query = input.query && localText(input.query).trim();
    const terms = query ? queryTerms(query) : undefined;
    const range = normalizeDateRange(input.dateRange, 'dateRange');
    const after = range?.after?.slice(0, 7);
    const before = range?.before?.slice(0, 7);
    const cap = resolveLimit(ctx, PAGE, input.limit);
    if (cap.kind === 'rejected') throw ctx.fail('limit_too_large', limitTooLargeMessage(cap));
    const limit = cap.applied;
    const offset = input.offset ?? 0;
    const notices = [caveat];
    const rows = await getNhtsaService().crashReports.get(ctx.signal, (notice) =>
      notices.push(notice),
    );
    const incidents = new Set<string>();
    const severityCounts = {
      fatality: 0,
      serious: 0,
      moderate: 0,
      minor: 0,
      no_injury: 0,
      unknown: 0,
    };
    let reportsWithoutIncidentId = 0;
    let excludedNoNarrative = 0;
    let excludedUnknownSeverity = 0;
    let excludedUndated = 0;
    let undatedOverlaps = false;
    let excludedUnique = 0;
    const matches =
      terms?.length === 0
        ? []
        : rows.filter((row) => {
            if (reportId && reportId !== row.reportId) return false;
            if (makeMatch && (!row.make || makeKey(row.make) !== makeMatch)) return false;
            if (modelMatch && (!row.model || localText(row.model).toLowerCase() !== modelMatch))
              return false;
            if (input.modelYear !== undefined && row.modelYear !== input.modelYear) return false;
            if (input.system && row.system !== input.system) return false;
            if (state && row.state?.toUpperCase() !== state) return false;
            if (matchesEntity && (!row.reportingEntity || !matchesEntity(row.reportingEntity)))
              return false;
            const group = severityGroup(row.severity);
            const unknownSeverity =
              input.severity !== undefined && input.severity !== 'unknown' && group === 'unknown';
            if (input.severity && !unknownSeverity && input.severity !== group) return false;
            const missingNarrative = terms !== undefined && !row.narrative;
            if (terms && !missingNarrative && !matchesTerms(terms, row.narrative)) return false;
            const undated = range !== undefined && !row.incidentMonth;
            if (range && row.incidentMonth) {
              if ((after && row.incidentMonth < after) || (before && row.incidentMonth > before))
                return false;
            }
            if (missingNarrative || unknownSeverity || undated) {
              if (missingNarrative) excludedNoNarrative++;
              if (unknownSeverity) excludedUnknownSeverity++;
              if (undated) {
                excludedUndated++;
                if (missingNarrative || unknownSeverity) undatedOverlaps = true;
              }
              excludedUnique++;
              return false;
            }
            severityCounts[group]++;
            if (row.incidentId) incidents.add(row.incidentId);
            else reportsWithoutIncidentId++;
            return true;
          });
    const reports = matches
      .slice(offset, offset + limit)
      .map(({ narrative, ...row }) =>
        (reportId || input.includeNarrative) && narrative ? { ...row, narrative } : row,
      );
    const page = { totalCount: matches.length, returned: reports.length, offset, limit };
    const clamp = limitClampNotice(cap, page);
    if (clamp) notices.push(clamp);
    if (excludedNoNarrative)
      notices.push(
        `Excluded ${excludedNoNarrative} ${pluralize(excludedNoNarrative, 'report')} with no published narrative when filtering by query.`,
      );
    if (excludedUnknownSeverity)
      notices.push(
        `Excluded ${excludedUnknownSeverity} ${pluralize(excludedUnknownSeverity, 'report')} with unknown severity when filtering by severity, so the count is a minimum.`,
      );
    if (excludedUndated) {
      const omit = undatedOverlaps
        ? 'dateRange and any overlapping query or severity filters'
        : 'dateRange';
      notices.push(
        `Excluded ${excludedUndated} ${pluralize(excludedUndated, 'report with an unknown incident month', 'reports with unknown incident months')}. Omit ${omit} to include ${pluralize(excludedUndated, 'it', 'them')}.`,
      );
    }
    if (excludedNoNarrative + excludedUnknownSeverity + excludedUndated > excludedUnique)
      notices.push(
        `These exclusion counts overlap and cover ${excludedUnique} unique ${pluralize(excludedUnique, 'report')}; do not sum them.`,
      );
    if (!input.severity && severityCounts.unknown)
      notices.push(
        `Severity is unknown on ${severityCounts.unknown} of ${matches.length} matching reports, so the other severity counts are minimums.`,
      );
    if (terms?.length === 0) notices.push('Supply words in query or omit it.');
    else if (!matches.length)
      notices.push('No reports match. Check the report ID or relax the filters.');
    else if (!reports.length) notices.push(outOfBoundsMessage(page));
    else if (!reportId && !input.includeNarrative)
      notices.push('Set includeNarrative to read available narratives.');
    const filters = {
      reportId,
      make,
      model,
      modelYear: input.modelYear,
      state,
      reportingEntity: entity,
      query,
      system: input.system,
      severity: input.severity,
    };
    const active = Object.entries(filters)
      .filter(([, value]) => value !== undefined && value !== '')
      .map(([key, value]) => `${key}=${value}`);
    if (range) active.push(describeDateRange('dateRange', range));
    ctx.enrich({ effectiveQuery: active.join(' ') || 'All reports', notice: notices.join(' ') });
    return {
      reports,
      reportCount: matches.length,
      incidentCount: incidents.size,
      reportsWithoutIncidentId,
      severityCounts,
      excludedUndated,
      returned: reports.length,
      ...(offset + reports.length < matches.length && { nextOffset: offset + reports.length }),
      offset,
      limit,
    };
  },
  format(result) {
    const lines = [
      `**Reports:** ${result.returned} of ${result.reportCount} (offset ${result.offset}, limit ${result.limit})`,
      `**Distinct known incidents:** ${result.incidentCount} · **Reports without incident ID:** ${result.reportsWithoutIncidentId}`,
      `**Excluded undated reports:** ${result.excludedUndated}`,
      `**Reports by severity:** ${Object.entries(result.severityCounts)
        .map(([key, count]) => `${formatText(key)} ${count}`)
        .join(' · ')}`,
    ];
    for (const row of result.reports) {
      lines.push(
        `### ${formatText(row.reportId)} (version ${row.reportVersion})`,
        `**Incident:** ${formatText(row.incidentId)} · **Month:** ${formatText(row.incidentMonth)}`,
        `**Reporting entity:** ${formatText(row.reportingEntity)}`,
        `**System:** ${formatText(row.system)} · **Filed as:** ${formatText(row.filedSystem)} · **Engagement status:** ${formatText(row.engagementStatus)} · **Engagement unknown:** ${row.engagementUnknown}`,
        `**Vehicle:** ${row.modelYear ?? 'Not available'} · ${formatText(row.make)} · ${formatText(row.model)}`,
        `**Location:** ${formatText(row.city)} · ${formatText(row.state)}`,
        `**Crash with:** ${formatText(row.crashWith)} · **Severity:** ${formatText(row.severity)}`,
        `**Redacted fields:** ${row.redactedFields.join(', ') || 'None'}`,
      );
      if (row.narrative) lines.push(`**Narrative:** ${formatText(row.narrative)}`);
    }
    if (result.nextOffset !== undefined)
      lines.push(`*Use offset=${result.nextOffset} to retrieve the next page.*`);
    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
