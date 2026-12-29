/**
 * @fileoverview Attach supplemental NCAP data to primary records by variant ID.
 * @module services/nhtsa/rating-details
 */
import { z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { EXTRA_REQUEST_TIMEOUT_MS } from './make-lookup.js';
import { safetyData, safetyResults } from './safety-documents.js';
import type { safetyRatingSchema } from './safety-rating-schema.js';
import type { RatingLookup, SafetyRating } from './types.js';

type Details = Pick<
  z.infer<typeof safetyRatingSchema>,
  'recommendedFeatures' | 'safetyConcerns' | 'testNotes'
> & {
  /** The primary record publishes no tip test for 4x2, even when that is its only score. */
  twoWheelDriveTip?: string;
};
const label = z.string().trim().min(1);
const optionalText = z.string().trim().nullish();
const features = z.array(
  z.object({
    label,
    type: optionalText,
    nhtsaEvaluation: optionalText,
  }),
);
const variant = z.object({
  ncapId: z.number().int().positive(),
  safetyRatings: z
    .object({
      crashTestRatings: z.unknown().optional(),
      recommendedFeatures: z.unknown().optional(),
      recommendedFeaturesFor2026AndAbove: z.unknown().optional(),
    })
    .nullish(),
});
const tests = z.array(
  z.object({
    type: label,
    ratings: z.array(z.unknown()),
    position: label.optional(),
    notes: optionalText,
    safetyConcerns: optionalText,
  }),
);
const node = z.object({
  position: label,
  notes: optionalText,
  safetyConcerns: optionalText,
  tip: optionalText,
  ratings: z.array(z.unknown()).optional(),
});

/** The position NHTSA gives the 4x2 rollover score. */
const TWO_WHEEL_DRIVE = 'rollover2';

/** Test groups contain ratings within ratings. Keep parent and child comments in source order. */
function annotations(raw: unknown): Details {
  const groups = tests.safeParse(raw);
  if (!groups.success) return {};
  const safetyConcerns: NonNullable<Details['safetyConcerns']> = [];
  const testNotes: NonNullable<Details['testNotes']> = [];
  let twoWheelDriveTip: string | undefined;
  for (const group of groups.data) {
    const test = group.type;
    const stack: unknown[] = [{ ...group, position: group.position ?? test }];
    while (stack.length) {
      const parsed = node.safeParse(stack.pop());
      if (!parsed.success) return {};
      const { position, notes, safetyConcerns: concern, ratings, tip } = parsed.data;
      if (tip && position === TWO_WHEEL_DRIVE) twoWheelDriveTip = tip;
      if (concern) safetyConcerns.push({ test, position, text: concern });
      if (notes) testNotes.push({ test, position, text: notes });
      if (ratings) for (let i = ratings.length - 1; i >= 0; i--) stack.push(ratings[i]);
    }
  }
  return { safetyConcerns, testNotes, ...(twoWheelDriveTip && { twoWheelDriveTip }) };
}

/** Malformed features do not erase crash findings on the same variant, or vice versa. */
function details(raw: z.infer<typeof variant>['safetyRatings']): Details {
  const recommended = features.safeParse(
    raw?.recommendedFeaturesFor2026AndAbove ?? raw?.recommendedFeatures,
  );
  return {
    ...annotations(raw?.crashTestRatings),
    ...(recommended.success && {
      recommendedFeatures: recommended.data.map(({ label, type, nhtsaEvaluation }) => ({
        feature: label,
        ...(type && { availability: type }),
        ...(nhtsaEvaluation && { nhtsaEvaluation }),
      })),
    }),
  };
}

/** Add the 4x2 tip test to the 4x2 score, whether it stands alone or beside a 4x4 score. */
function withTip(rollover: SafetyRating['rollover'], tip: string): SafetyRating['rollover'] {
  const { twoWheelDrive } = rollover;
  if (twoWheelDrive)
    return { ...rollover, twoWheelDrive: { ...twoWheelDrive, dynamicTipResult: tip } };
  return rollover.dynamicTipResult ? rollover : { ...rollover, dynamicTipResult: tip };
}

/**
 * Request all variants once. A byYmmt vehicleId is unrelated to a SafetyRatings VehicleId. The
 * ratings are already in hand, so a slow answer is dropped long before the call's `deadline`.
 */
export async function supplementRatings(
  ratings: SafetyRating[],
  fallback: RatingLookup | undefined,
  signal: AbortSignal,
  deadline: AbortSignal,
) {
  signal.throwIfAborted();
  const lookup = ratings.find((rating) => rating.lookup)?.lookup ?? fallback;
  const index = new Map<number, Details>();
  if (ratings.length && lookup) {
    const params = new URLSearchParams({
      make: lookup.make,
      model: lookup.model,
      modelYear: String(lookup.modelYear),
      data: 'crashtestratings,recommendedfeatures',
      productDetail: 'all',
      max: String(Math.max(50, ratings.length)),
    });
    try {
      const bound = AbortSignal.any([deadline, AbortSignal.timeout(EXTRA_REQUEST_TIMEOUT_MS)]);
      const raw = await safetyData('vehicles/byYmmt', params, signal, bound);
      for (const row of safetyResults(raw, z.unknown())) {
        const parsed = variant.safeParse(row);
        if (!parsed.success) continue;
        const { ncapId, safetyRatings } = parsed.data;
        // An ambiguous ID cannot establish which findings belong to the variant.
        index.set(ncapId, index.has(ncapId) ? {} : details(safetyRatings));
      }
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof McpError)) throw error;
      // Missing sections are named per variant below, including when the whole request failed.
    }
  }
  const unchecked: string[] = [];
  const enriched = ratings.map(({ lookup: _lookup, ...rating }) => {
    const { twoWheelDriveTip, ...extra } = index.get(rating.vehicleId) ?? {};
    const missing = [];
    if (!extra.safetyConcerns) {
      missing.push('safety concerns and test notes');
      if (rating.rollover.twoWheelDrive) missing.push('4x2 tip test');
    }
    if (!extra.recommendedFeatures) missing.push('recommended features');
    if (missing.length) unchecked.push(`vehicleId ${rating.vehicleId} (${missing.join(', ')})`);
    return {
      ...rating,
      ...extra,
      ...(twoWheelDriveTip && { rollover: withTip(rating.rollover, twoWheelDriveTip) }),
    };
  });
  const notice = unchecked.length
    ? `NCAP details could not be checked for ${unchecked.join(', ')}. Retry with nhtsa_get_safety_ratings by vehicleId.`
    : undefined;
  return { ratings: enriched, notice };
}
