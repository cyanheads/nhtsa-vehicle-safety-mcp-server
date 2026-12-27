/**
 * @fileoverview NCAP crash test ratings and ADAS feature availability tool.
 * Two-step lookup: year/make/model → variant IDs → full ratings per variant.
 * @module mcp-server/tools/definitions/get-safety-ratings.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  formatRolloverProbability,
  formatStars,
  formatText,
  renderNotice,
} from '@/services/nhtsa/format.js';
import { getNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { requestText } from '@/services/nhtsa/search-text.js';
import type { SafetyRating } from '@/services/nhtsa/types.js';

function formatCount(count: number | undefined): string {
  return count == null ? 'N/A' : String(count);
}

export const getSafetyRatings = tool('nhtsa_get_safety_ratings', {
  description:
    'Get NCAP crash test ratings and ADAS feature availability for a vehicle. Use when the user specifically wants crash test stars, rollover risk, or wants to compare safety features across vehicles. NCAP data available from 1990+, best coverage for 2011+.',
  annotations: { readOnlyHint: true },
  inputAliases: { year: 'modelYear' },
  input: z.object({
    make: z
      .string()
      .optional()
      .describe(
        'Vehicle manufacturer. Required with model and modelYear when vehicleId is omitted.',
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
        z
          .object({
            vehicleId: z.number().describe('NCAP vehicle ID'),
            vehicleDescription: z.string().optional().describe('Vehicle variant description'),
            overallRating: z
              .string()
              .optional()
              .describe('Overall safety rating (1-5 stars or "Not Rated")'),
            frontalCrash: z
              .object({
                overall: z.string().optional().describe('Overall frontal crash rating'),
                driverSide: z.string().optional().describe('Driver-side rating'),
                passengerSide: z.string().optional().describe('Passenger-side rating'),
              })
              .describe('Frontal crash test results'),
            sideCrash: z
              .object({
                overall: z.string().optional().describe('Overall side crash rating'),
                driverSide: z.string().optional().describe('Driver-side rating'),
                passengerSide: z.string().optional().describe('Passenger-side rating'),
                combinedBarrierPoleFront: z
                  .string()
                  .optional()
                  .describe('Combined barrier/pole front rating'),
                combinedBarrierPoleRear: z
                  .string()
                  .optional()
                  .describe('Combined barrier/pole rear rating'),
                barrierOverall: z.string().optional().describe('Side barrier overall rating'),
                pole: z.string().optional().describe('Side pole crash rating'),
              })
              .describe('Side crash test results'),
            rollover: z
              .object({
                rating: z.string().optional().describe('Rollover resistance rating'),
                probability: z.number().optional().describe('Rollover probability (0-1 scale)'),
                dynamicTipResult: z.string().optional().describe('Dynamic tip test result'),
              })
              .describe('Rollover risk assessment'),
            adasFeatures: z
              .object({
                electronicStabilityControl: z
                  .string()
                  .optional()
                  .describe('Electronic stability control: "Standard", "Optional", or "No"'),
                forwardCollisionWarning: z
                  .string()
                  .optional()
                  .describe('Forward collision warning: "Standard", "Optional", or "No"'),
                laneDepartureWarning: z
                  .string()
                  .optional()
                  .describe('Lane departure warning: "Standard", "Optional", or "No"'),
              })
              .describe('Advanced driver assistance features'),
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
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when no NCAP ratings are found — coverage notes, adjacent years, and the lookup listing the model names NCAP files the vehicle under.',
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

    if (input.vehicleId != null) {
      const rating = await svc.getSafetyRating(input.vehicleId, ctx.signal);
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
      const variants = await svc.getSafetyRatingVariants(
        input.modelYear,
        input.make,
        input.model,
        ctx.signal,
      );
      if (variants.length === 0) {
        ctx.enrich.notice(
          `No NCAP crash test data for ${input.make} ${input.model} ${input.modelYear}. NCAP coverage starts from 1990, with best coverage for 2011+. Adjacent model years or a different trim or drivetrain may have ratings, or NHTSA may list them under another model name. List the names with nhtsa_lookup_vehicles operation="dataset_models" for this make and model year, then search ratings under each.`,
        );
      } else {
        ratings = (
          await Promise.all(variants.map((v) => svc.getSafetyRating(v.vehicleId, ctx.signal)))
        ).filter((r): r is NonNullable<typeof r> => r !== null);
      }
    }

    ctx.log.info('Safety ratings fetched', {
      make: input.make,
      model: input.model,
      modelYear: input.modelYear,
      variants: ratings.length,
    });

    return { ratings };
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

      lines.push('### Rollover');
      lines.push(`Rating: ${formatStars(r.rollover.rating)}`);
      lines.push(
        `Probability: ${formatRolloverProbability(r.rollover.probability)} | Tip test: ${formatText(r.rollover.dynamicTipResult)}\n`,
      );

      lines.push('### ADAS Features');
      lines.push(`ESC: ${formatText(r.adasFeatures.electronicStabilityControl)}`);
      lines.push(
        `Forward Collision Warning: ${formatText(r.adasFeatures.forwardCollisionWarning)}`,
      );
      lines.push(`Lane Departure Warning: ${formatText(r.adasFeatures.laneDepartureWarning)}\n`);

      lines.push(
        `*Linked to this NCAP record only — Complaints: ${formatCount(r.complaintsCount)} | Recalls: ${formatCount(r.recallsCount)} | Investigations: ${formatCount(r.investigationCount)}. Use nhtsa_search_complaints / nhtsa_search_recalls / nhtsa_search_investigations for vehicle-level totals.*\n`,
      );
    }

    return [{ type: 'text' as const, text: lines.join('\n') }];
  },
});
