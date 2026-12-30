/**
 * @fileoverview NCAP output common to vehicle profiles and standalone ratings.
 * @module services/nhtsa/safety-rating-schema
 */
import { z } from '@cyanheads/mcp-ts-core';
import { ROLLOVER_DRIVETRAINS } from './types.js';

const annotation = z
  .object({
    test: z.string().describe('NCAP test type, for example side or frontal.'),
    position: z.string().describe('NCAP rating position, for example sideDriver.'),
    text: z.string().describe('NHTSA’s published text.'),
  })
  .describe('A published comment on a specific NCAP test and position.');

const probability = z
  .number()
  .optional()
  .describe('Rollover probability as a fraction from 0 to 1, omitted for placeholders.');

/** Standalone ratings also include counts linked to the NCAP record. */
export const safetyRatingSchema = z
  .object({
    vehicleId: z.number().describe('NCAP vehicle ID for follow-up queries'),
    vehicleDescription: z.string().optional().describe('Vehicle variant description'),
    overallRating: z
      .string()
      .optional()
      .describe('Overall safety rating (1-5 stars or "Not Rated")'),
    frontalCrash: z
      .object({
        overall: z.string().optional().describe('Overall frontal crash rating'),
        driverSide: z.string().optional().describe('Driver-side frontal crash rating'),
        passengerSide: z.string().optional().describe('Passenger-side frontal crash rating'),
      })
      .describe('Frontal crash test ratings'),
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
      .describe('Side crash test ratings'),
    rollover: z
      .object({
        drivetrain: z
          .enum(ROLLOVER_DRIVETRAINS)
          .optional()
          .describe(
            'Drivetrain for rating, probability, and dynamicTipResult when NCAP splits rollover scores by drivetrain; omitted when unsplit, unrated, or unchecked.',
          ),
        rating: z
          .string()
          .optional()
          .describe(
            'Rollover resistance rating. Applies to drivetrain when set; with twoWheelDrive present this is the 4x4 result.',
          ),
        probability,
        twoWheelDrive: z
          .object({
            rating: z.string().describe('Rollover resistance rating for 4x2.'),
            probability,
            dynamicTipResult: z
              .string()
              .optional()
              .describe('Dynamic tip test result for 4x2, omitted when unpublished or unchecked.'),
          })
          .optional()
          .describe('4x2 result when NCAP rates both 4x4 and 4x2.'),
        dynamicTipResult: z
          .string()
          .optional()
          .describe(
            'Dynamic tip test result, omitted when unpublished or unchecked. Applies to drivetrain when set; with twoWheelDrive present this is the 4x4 result.',
          ),
      })
      .describe('Rollover risk assessment'),
    safetyConcerns: z
      .array(annotation)
      .optional()
      .describe('NCAP safety concerns. Empty when none listed, omitted when unchecked.'),
    testNotes: z
      .array(annotation)
      .optional()
      .describe('NCAP test notes. Empty when none listed, omitted when unchecked.'),
    recommendedFeatures: z
      .array(
        z
          .object({
            feature: z.string().describe('Recommended safety technology.'),
            availability: z
              .string()
              .optional()
              .describe('Equipment availability for the variant, not a specific VIN.'),
            nhtsaEvaluation: z
              .string()
              .optional()
              .describe('Performance assessment when published. Absence does not imply failure.'),
          })
          .describe('One NCAP technology and its published assessment.'),
      )
      .optional()
      .describe(
        'NCAP recommended features and evaluations. Empty when none listed, omitted when unchecked.',
      ),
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
  })
  .describe('Safety ratings for a single vehicle variant');
