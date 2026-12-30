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
  /** `byYmmt` nests a rated `rollover` child under `rolloverOverall` when pre-2011 rollover is split. */
  fourWheelDriveRated?: true;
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
  rating: optionalText,
  tip: optionalText,
  ratings: z.array(z.unknown()).optional(),
});

/** The positions NHTSA gives split 4x4 and 4x2 rollover scores under `rolloverOverall`. */
const FOUR_WHEEL_DRIVE = 'rollover';
const TWO_WHEEL_DRIVE = 'rollover2';

/** Test groups contain ratings within ratings. Keep parent and child comments in source order. */
function annotations(raw: unknown): Details {
  const groups = tests.safeParse(raw);
  if (!groups.success) return {};
  const safetyConcerns: NonNullable<Details['safetyConcerns']> = [];
  const testNotes: NonNullable<Details['testNotes']> = [];
  let twoWheelDriveTip: string | undefined;
  let fourWheelDriveRated = false;
  for (const group of groups.data) {
    const test = group.type;
    const stack: Array<{ raw: unknown; nested: boolean }> = [
      { raw: { ...group, position: group.position ?? test }, nested: false },
    ];
    for (let item = stack.pop(); item; item = stack.pop()) {
      const parsed = node.safeParse(item.raw);
      if (!parsed.success) return {};
      const { position, notes, safetyConcerns: concern, rating, ratings, tip } = parsed.data;
      if (item.nested && test === 'rollover') {
        if (tip && position === TWO_WHEEL_DRIVE) twoWheelDriveTip = tip;
        if (position === FOUR_WHEEL_DRIVE && rating && rating !== 'Not Rated')
          fourWheelDriveRated = true;
      }
      if (concern) safetyConcerns.push({ test, position, text: concern });
      if (notes) testNotes.push({ test, position, text: notes });
      if (ratings)
        for (let i = ratings.length - 1; i >= 0; i--) stack.push({ raw: ratings[i], nested: true });
    }
  }
  return {
    safetyConcerns,
    testNotes,
    ...(twoWheelDriveTip && { twoWheelDriveTip }),
    ...(fourWheelDriveRated && { fourWheelDriveRated }),
  };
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

/**
 * Apply supplemental rollover details from `byYmmt`: mark split 4x4-only records from their
 * nested `rollover` child, and attach the 4x2 tip test only to `twoWheelDrive` or a 4x2 score.
 */
function withRolloverDetails(
  rollover: SafetyRating['rollover'],
  twoWheelDriveTip: string | undefined,
  fourWheelDriveRated: boolean | undefined,
): SafetyRating['rollover'] {
  if (
    fourWheelDriveRated &&
    !rollover.twoWheelDrive &&
    !rollover.drivetrain &&
    rollover.rating &&
    rollover.rating !== 'Not Rated'
  ) {
    return { drivetrain: '4x4', ...rollover };
  }
  if (twoWheelDriveTip) {
    if (rollover.twoWheelDrive) {
      return {
        ...rollover,
        twoWheelDrive: { ...rollover.twoWheelDrive, dynamicTipResult: twoWheelDriveTip },
      };
    }
    if (rollover.drivetrain === '4x2' && !rollover.dynamicTipResult) {
      return { ...rollover, dynamicTipResult: twoWheelDriveTip };
    }
  }
  return rollover;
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
    const { twoWheelDriveTip, fourWheelDriveRated, ...extra } = index.get(rating.vehicleId) ?? {};
    const missing = [];
    if (!extra.safetyConcerns) {
      missing.push('safety concerns and test notes');
      if (rating.rollover.twoWheelDrive || rating.rollover.drivetrain === '4x2')
        missing.push('4x2 tip test');
    }
    if (!extra.recommendedFeatures) missing.push('recommended features');
    if (missing.length) unchecked.push(`vehicleId ${rating.vehicleId} (${missing.join(', ')})`);
    const rollover = withRolloverDetails(rating.rollover, twoWheelDriveTip, fourWheelDriveRated);
    return {
      ...rating,
      ...extra,
      ...(rollover !== rating.rollover && { rollover }),
    };
  });
  const notice = unchecked.length
    ? `NCAP details could not be checked for ${unchecked.join(', ')}. Retry with nhtsa_get_safety_ratings by vehicleId.`
    : undefined;
  return { ratings: enriched, notice };
}
