/**
 * @fileoverview NCAP crash test ratings and ADAS feature availability tool.
 * Two-step lookup: year/make/model → variant IDs → full ratings per variant.
 * @module mcp-server/tools/definitions/get-safety-ratings.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  formatRatingDetails,
  formatRollover,
  formatStars,
  formatText,
  renderNotice,
} from '@/services/nhtsa/format.js';
import { lookupMake, makeQuery, uncheckedMakeNotice } from '@/services/nhtsa/make-lookup.js';
import { getNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { supplementRatings } from '@/services/nhtsa/rating-details.js';
import { safetyRatingSchema } from '@/services/nhtsa/safety-rating-schema.js';
import { requestText } from '@/services/nhtsa/search-text.js';
import type { RatingLookup, SafetyRating } from '@/services/nhtsa/types.js';

function formatCount(count: number | undefined): string {
  return count == null ? 'N/A' : String(count);
}

export const getSafetyRatings = tool('nhtsa_get_safety_ratings', {
  description:
    'Get NCAP crash test ratings, safety concerns, test notes, ADAS availability and recommended feature evaluations. Use for crash test stars, rollover risk or comparing safety features across vehicles. NCAP data available from 1990+, best coverage for 2011+.',
  annotations: { readOnlyHint: true },
  inputAliases: { year: 'modelYear' },
  input: z.object({
    make: z
      .string()
      .optional()
      .describe(
        'Required with model and modelYear when vehicleId is omitted. An empty variant list tries one space/hyphen alternate for the make.',
      ),
    model: z
      .string()
      .optional()
      .describe(
        'Vehicle model as listed by NCAP, including any slash. Required with make and modelYear when vehicleId is omitted.',
      ),
    modelYear: z
      .number()
      .int()
      .optional()
      .describe(
        'Model year, a whole number. Required with make and model when vehicleId is omitted. NCAP coverage increases significantly for 2011+.',
      ),
    vehicleId: z
      .number()
      .optional()
      .describe(
        'Specific NCAP vehicle ID (from prior results). Mutually exclusive with active make/model/modelYear criteria.',
      ),
  }),
  output: z.object({
    ratings: z
      .array(
        safetyRatingSchema
          .extend({
            complaintsCount: z
              .number()
              .optional()
              .describe(
                'Complaints linked by NHTSA to this specific NCAP record. Variant-scoped — for vehicle-level totals call nhtsa_search_complaints.',
              ),
            recallsCount: z
              .number()
              .optional()
              .describe(
                'Recalls linked by NHTSA to this specific NCAP record. Variant-scoped — for vehicle-level totals call nhtsa_search_recalls.',
              ),
            investigationCount: z
              .number()
              .optional()
              .describe(
                'Investigations linked by NHTSA to this specific NCAP record. Variant-scoped — for vehicle-level totals call nhtsa_search_investigations.',
              ),
          })
          .describe('Safety ratings for a single vehicle variant'),
      )
      .describe('Safety ratings per vehicle variant'),
  }),
  enrichment: {
    effectiveQuery: z
      .string()
      .describe(
        'Vehicle ID or requested vehicle, including the alternate make if NCAP matched it.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Unchecked supplemental sections by vehicleId, or coverage and model-name guidance when no ratings are found, naming an alternate make spelling that could not be read.',
      ),
  },
  enrichmentTrailer: { notice: { render: renderNotice } },
  errors: [
    {
      reason: 'mode_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'vehicleId was combined with active vehicle criteria.',
      recovery: 'Use vehicleId alone, or make + model + modelYear.',
    },
    {
      reason: 'missing_required_combo',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither vehicleId nor a complete vehicle triple was supplied.',
      recovery: 'Provide vehicleId, or all of make, model, and modelYear.',
    },
  ],

  async handler(input, ctx) {
    const svc = getNhtsaService();
    input = {
      ...input,
      make: requestText(input.make ?? '') || undefined,
      model: requestText(input.model ?? '') || undefined,
    };
    if (input.vehicleId != null && (input.make || input.model || input.modelYear != null)) {
      throw ctx.fail('mode_conflict', 'Use vehicleId alone, or make + model + modelYear.');
    }
    let ratings: SafetyRating[] = [];
    let lookup: RatingLookup | undefined;
    const deadline = AbortSignal.timeout(45_000);
    const signal = AbortSignal.any([ctx.signal, deadline]);

    if (input.vehicleId != null) {
      ctx.enrich({ effectiveQuery: `vehicleId=${input.vehicleId}` });
      const rating = await svc.getSafetyRating(input.vehicleId, signal);
      if (rating) {
        ratings = [rating];
      } else {
        ctx.enrich.notice(
          `No NCAP vehicle found for vehicleId ${input.vehicleId}. Verify the ID — look it up via make/model/modelYear first.`,
        );
      }
    } else {
      if (!input.make || !input.model || input.modelYear == null) {
        throw ctx.fail(
          'missing_required_combo',
          'Provide either vehicleId, or make + model + modelYear to look up NCAP safety ratings.',
        );
      }
      const { make, model, modelYear } = input;
      const {
        rows: variants,
        alternate,
        unchecked,
      } = await lookupMake(make, signal, (name, bound) =>
        svc.getSafetyRatingVariants(modelYear, name, model, bound),
      );
      lookup = { make: alternate ?? make, model, modelYear };
      ctx.enrich({
        effectiveQuery: makeQuery(`${make} ${model} ${modelYear}`, { ncap: alternate }),
      });
      if (variants.length === 0) {
        const uncheckedMake = uncheckedMakeNotice({ ncap: unchecked });
        ctx.enrich.notice(
          `${uncheckedMake ? `${uncheckedMake} ` : ''}No NCAP crash test data for ${input.make} ${input.model} ${input.modelYear}. NCAP coverage starts from 1990, with best coverage for 2011+. Adjacent model years or a different trim or drivetrain may have ratings, or NHTSA may list them under another model name. List the names with nhtsa_lookup_vehicles operation="dataset_models" for this make and model year, then search ratings under each.`,
        );
      } else {
        ratings = (
          await Promise.all(variants.map((v) => svc.getSafetyRating(v.vehicleId, signal)))
        ).filter((r): r is NonNullable<typeof r> => r !== null);
      }
    }

    ctx.log.info('Safety ratings fetched', {
      make: input.make,
      model: input.model,
      modelYear: input.modelYear,
      variants: ratings.length,
    });

    const details = await supplementRatings(ratings, lookup, ctx.signal, deadline);
    if (details.notice) ctx.enrich.notice(details.notice);
    return { ratings: details.ratings };
  },

  format: (result) => {
    if (result.ratings.length === 0) {
      return [
        {
          type: 'text' as const,
          text: 'No NCAP safety ratings available for this vehicle. Ratings are most comprehensive for 2011+ model years.',
        },
      ];
    }

    const lines: string[] = [];
    for (const r of result.ratings) {
      /** A heading holds one line, so the free-text description sits on its own labeled line. */
      lines.push(`## Vehicle ${r.vehicleId}\n`);
      lines.push(`**Description:** ${formatText(r.vehicleDescription)}`);
      lines.push(`**Overall:** ${formatStars(r.overallRating)}\n`);

      lines.push('### Frontal Crash');
      lines.push(`Overall: ${formatStars(r.frontalCrash.overall)}`);
      lines.push(
        `Driver: ${formatStars(r.frontalCrash.driverSide)} | Passenger: ${formatStars(r.frontalCrash.passengerSide)}\n`,
      );

      lines.push('### Side Crash');
      lines.push(`Overall: ${formatStars(r.sideCrash.overall)}`);
      lines.push(
        `Driver: ${formatStars(r.sideCrash.driverSide)} | Passenger: ${formatStars(r.sideCrash.passengerSide)}`,
      );
      lines.push(
        `Barrier: ${formatStars(r.sideCrash.barrierOverall)} | Pole: ${formatStars(r.sideCrash.pole)}`,
      );
      lines.push(
        `Combined Barrier/Pole — Front: ${formatStars(r.sideCrash.combinedBarrierPoleFront)} | Rear: ${formatStars(r.sideCrash.combinedBarrierPoleRear)}\n`,
      );

      lines.push(...formatRollover(r.rollover, 'standalone'), '');

      lines.push('### ADAS Features');
      lines.push(`ESC: ${formatText(r.adasFeatures.electronicStabilityControl)}`);
      lines.push(
        `Forward Collision Warning: ${formatText(r.adasFeatures.forwardCollisionWarning)}`,
      );
      lines.push(`Lane Departure Warning: ${formatText(r.adasFeatures.laneDepartureWarning)}\n`);
      lines.push(...formatRatingDetails(r));

      lines.push(
        `*Linked to this NCAP record only — Complaints: ${formatCount(r.complaintsCount)} | Recalls: ${formatCount(r.recallsCount)} | Investigations: ${formatCount(r.investigationCount)}. Use nhtsa_search_complaints / nhtsa_search_recalls / nhtsa_search_investigations for vehicle-level totals.*\n`,
      );
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
