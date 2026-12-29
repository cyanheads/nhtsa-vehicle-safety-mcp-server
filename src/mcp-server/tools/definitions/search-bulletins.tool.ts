/**
 * @fileoverview Search NHTSA manufacturer communications by vehicle or inspect a bulletin by ID.
 * @module mcp-server/tools/definitions/search-bulletins.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  limitClampNotice,
  limitSchema,
  limitTooLargeMessage,
  resolveLimit,
} from '@/mcp-server/tools/request-cap.js';
import { bulletinSchema, getBulletins } from '@/services/nhtsa/bulletins.js';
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
  renderNotice,
} from '@/services/nhtsa/format.js';
import { lookupMake, makeQuery, uncheckedMakeNotice } from '@/services/nhtsa/make-lookup.js';
import { formatDocuments } from '@/services/nhtsa/safety-documents.js';
import {
  componentMatcher,
  localText,
  matchesTerms,
  queryTerms,
  requestText,
} from '@/services/nhtsa/search-text.js';

const TOOL_NAME = 'nhtsa_search_bulletins';
const PAGE = { tool: TOOL_NAME, defaultLimit: 20, maxLimit: 50 } as const;

/** NHTSA exposes vehicle and individual communication lookups without a mode parameter. */
export const searchBulletins = tool(TOOL_NAME, {
  title: 'Search manufacturer service bulletins',
  description:
    'Search NHTSA manufacturer communications, including technical service bulletins and warranty extensions, by make, model and modelYear. Pass a single nhtsaId instead to see all covered vehicles and document links. Coverage can lag or omit bulletins.',
  annotations: { readOnlyHint: true },
  inputAliases: { year: 'modelYear' },
  input: z.object({
    make: z
      .string()
      .optional()
      .describe(
        'Required with model and modelYear. An empty bulletin list tries one space/hyphen alternate for the make.',
      ),
    model: z.string().optional().describe('Vehicle model as listed by NHTSA, e.g. CR-V.'),
    modelYear: z.number().int().optional().describe('Vehicle model year.'),
    nhtsaId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('NHTSA communication ID, e.g. 11037702. Send alone.'),
    query: z
      .string()
      .optional()
      .describe(
        'Match every word across summary and bulletin number, ignoring case. Use double quotes for phrases.',
      ),
    component: z
      .string()
      .optional()
      .describe('Case-insensitive substring of a component name, e.g. ENGINE.'),
    dateRange: dateRangeSchema
      .optional()
      .describe('Inclusive communication dates. Active bounds exclude unknown dates.'),
    limit: limitSchema()
      .optional()
      .describe(
        `Bulletins per vehicle page. Defaults to ${PAGE.defaultLimit}, at most ${PAGE.maxLimit}.`,
      ),
    offset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe('Number of matching bulletins to skip. Defaults to zero.'),
  }),
  output: z.object({
    bulletins: z
      .array(bulletinSchema)
      .describe(
        'Matching communications in first-seen NHTSA order across all vehicle variants, once per ID.',
      ),
    totalCount: z.number().describe('Matches before pagination.'),
    returned: z.number().describe('Bulletins returned.'),
    offset: z.number().describe('Starting offset.'),
    limit: z.number().describe('Applied page size, one for ID lookup.'),
  }),
  enrichment: {
    effectiveQuery: z
      .string()
      .describe(
        'Vehicle, active filters and any alternate make that matched, or NHTSA bulletin ID.',
      ),
    notice: z.string().describe('Coverage limitations, incomplete data and paging guidance.'),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'mode_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'nhtsaId was combined with vehicle, filter or pagination fields.',
      recovery: 'Send nhtsaId alone for one bulletin.',
    },
    {
      reason: 'missing_vehicle',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The vehicle is incomplete and no bulletin ID was supplied.',
      recovery: 'Supply make, model and modelYear together, or send nhtsaId alone.',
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
    const make = input.make && requestText(input.make);
    const model = input.model && requestText(input.model);
    const { modelYear, nhtsaId } = input;
    const component = input.component && localText(input.component).trim();
    const query = input.query && localText(input.query).trim();
    const range = normalizeDateRange(input.dateRange, 'dateRange');
    const notices = ['NHTSA coverage can lag or omit manufacturer communications.'];
    if (nhtsaId !== undefined) {
      if (
        make ||
        model ||
        modelYear !== undefined ||
        component ||
        query ||
        range ||
        input.limit !== undefined ||
        input.offset !== undefined
      )
        throw ctx.fail(
          'mode_conflict',
          'A bulletin ID cannot be combined with vehicle search arguments.',
        );
      const bulletins = await getBulletins({ nhtsaId }, ctx.signal);
      const record = bulletins[0];
      if (!record)
        notices.push(
          'No matching communication. Check the NHTSA ID, which differs from the manufacturer bulletin number.',
        );
      else {
        if (!record.vehicles) notices.push('The full list of covered products is unavailable.');
        if (!record.documents) notices.push('The document list is unavailable.');
        else if (record.documents.length)
          notices.push(
            'Check the linked documents for warranty terms and repairs omitted from the summary.',
          );
      }
      ctx.enrich({ effectiveQuery: `nhtsaId=${nhtsaId}`, notice: notices.join(' ') });
      return {
        bulletins,
        totalCount: bulletins.length,
        returned: bulletins.length,
        offset: 0,
        limit: 1,
      };
    }
    if (!make || !model || modelYear === undefined)
      throw ctx.fail('missing_vehicle', 'Vehicle search needs a full vehicle description.');
    const cap = resolveLimit(ctx, PAGE, input.limit);
    if (cap.kind === 'rejected') throw ctx.fail('limit_too_large', limitTooLargeMessage(cap));
    const limit = cap.applied;
    const offset = input.offset ?? 0;
    const terms = query ? queryTerms(query) : undefined;
    const matchesComponent = component && componentMatcher(component);
    const deadline = AbortSignal.timeout(45_000);
    const { rows, alternate, unchecked } = await lookupMake(make, ctx.signal, (name, signal) =>
      getBulletins({ make: name, model, modelYear }, signal, deadline),
    );
    const uncheckedMake = uncheckedMakeNotice({ bulletins: unchecked });
    if (uncheckedMake) notices.push(uncheckedMake);
    let unknownDates = 0;
    const matches = rows.filter((row) => {
      if (matchesComponent && !row.components?.some(matchesComponent)) return false;
      if (terms && !matchesTerms(terms, row.summary, row.bulletinNumber)) return false;
      if (!range) return true;
      const status = classifyDateRange(row.date, range);
      if (status === 'unknown') unknownDates++;
      return status === 'inside';
    });
    const bulletins = matches.slice(offset, offset + limit);
    const page = { offset, limit, totalCount: matches.length, returned: bulletins.length };
    const clamp = limitClampNotice(cap, page);
    if (clamp) notices.push(clamp);
    if (unknownDates)
      notices.push(
        `Excluded ${unknownDates} with unknown communication dates. Omit dateRange to include them.`,
      );
    if (!rows.length)
      notices.push(
        'No bulletins found. Check model names with nhtsa_lookup_vehicles operation="dataset_models".',
      );
    if (terms?.length === 0) notices.push('Supply words in query or omit it.');
    else if (rows.length && !matches.length)
      notices.push('No bulletins match these filters. Relax or omit the filters.');
    else if (matches.length && !bulletins.length) notices.push(outOfBoundsMessage(page));
    if (bulletins.length)
      notices.push(
        'Look up a bulletin by nhtsaId for available documents. Summaries can omit warranty terms and repairs.',
      );
    const effectiveQuery = [
      make,
      model,
      modelYear,
      query && `query=${query}`,
      component && `component=${component}`,
      describeDateRange('dateRange', range),
    ]
      .filter((value) => value !== undefined && value !== '')
      .join(' ');
    ctx.enrich({
      effectiveQuery: makeQuery(effectiveQuery, { bulletins: alternate }),
      notice: notices.join(' '),
    });
    return { ...page, bulletins };
  },
  format(result) {
    const lines = [
      `**Bulletins:** ${result.returned} of ${result.totalCount} (offset ${result.offset}, limit ${result.limit})`,
    ];
    for (const row of result.bulletins) {
      lines.push(
        `### NHTSA ${row.nhtsaId}`,
        `**Bulletin:** ${formatText(row.bulletinNumber)}`,
        `**Date:** ${formatText(row.date)}`,
        `**Components:** ${formatText(row.components?.join('; '))}`,
        `**Summary:** ${formatText(row.summary)}`,
      );
      if (row.documents) lines.push(...formatDocuments(row.documents));
      if (row.vehicles) {
        lines.push(
          row.vehicles.length ? '**Covered products:**' : '**Covered products:** None listed.',
        );
        for (const vehicle of row.vehicles) {
          const label = [
            vehicle.type,
            vehicle.years.join(', '),
            vehicle.make,
            vehicle.model,
            vehicle.manufacturer,
          ]
            .filter(Boolean)
            .join(' · ');
          lines.push(`- ${formatText(label)}`);
        }
      }
    }
    const next = nextPageHint(result);
    if (next) lines.push(next);
    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
