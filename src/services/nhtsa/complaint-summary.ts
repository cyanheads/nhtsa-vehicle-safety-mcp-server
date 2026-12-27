/**
 * @fileoverview Shared complaint counts for a vehicle or a filtered set of reports.
 * @module services/nhtsa/complaint-summary
 */

import { z } from '@cyanheads/mcp-ts-core';
import { buildComponentBreakdown, type Complaint } from './types.js';

const counts = {
  crashCount: z.number().describe('Complaints reporting a crash'),
  fireCount: z.number().describe('Complaints reporting a fire'),
  injuryCount: z.number().describe('Total injuries reported'),
  deathCount: z.number().describe('Total deaths reported'),
};

/** A report with multiple components contributes to each row but only once to the overall totals. */
export const complaintSummarySchema = z.object({
  totalCount: z.number().describe('Total matching complaints before paging'),
  ...counts,
  componentBreakdown: z
    .array(
      z
        .object({
          component: z.string().describe('Component name'),
          count: z.number().describe('Number of complaints'),
          ...counts,
        })
        .describe('Complaint counts for a single component'),
    )
    .describe(
      'Matching complaints by component, most frequent first. One complaint can appear in several rows.',
    ),
});

/** Aggregate the reports themselves, including those with no component names. */
export function summarizeComplaints(
  complaints: Complaint[],
): z.infer<typeof complaintSummarySchema> {
  const summary = {
    totalCount: complaints.length,
    componentBreakdown: buildComponentBreakdown(complaints),
    crashCount: 0,
    fireCount: 0,
    injuryCount: 0,
    deathCount: 0,
  };
  for (const complaint of complaints) {
    if (complaint.crash) summary.crashCount++;
    if (complaint.fire) summary.fireCount++;
    summary.injuryCount += complaint.numberOfInjuries ?? 0;
    summary.deathCount += complaint.numberOfDeaths ?? 0;
  }
  return summary;
}
