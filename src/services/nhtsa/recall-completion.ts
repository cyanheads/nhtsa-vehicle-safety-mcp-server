/**
 * @fileoverview Latest submitted quarterly or annual report per full recall campaign number.
 * @module services/nhtsa/recall-completion
 */
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { FlatFileRow, ReadFlatFile } from './flat-file.js';

/** Reported counts for the given period, independent of the campaign's affected population. */
export const completionSchema = z.object({
  reportingPeriod: z.string().describe('Reporting quarter or annual range as submitted.'),
  submittedDate: z.iso.date().describe('Submission date (YYYY-MM-DD).'),
  unitsInvolved: z.int().nonnegative().describe('Involved population.'),
  unitsRemedied: z.int().nonnegative().describe('Total units remedied.'),
  unitsUnreachable: z.int().nonnegative().describe('Total units unreachable.'),
  unitsRemoved: z.int().nonnegative().describe('Total units removed.'),
});
type Completion = z.infer<typeof completionSchema>;

/** Some older rows contain an incomplete period. Keep the reported text but give it no rank. */
function endQuarter(period: string): string {
  return /^(?:\d{4}-[1-4] to )?\d{4}-[1-4]$/.test(period) ? period.slice(-6) : '';
}

function count(raw: string): number {
  if (!/^\d{1,9}$/.test(raw))
    throw serviceUnavailable('NHTSA recall completion report has an invalid count.');
  return Number(raw);
}

/** Annual rows arrive second, so replacing an exact tie prefers the annual report. */
export async function loadRecallCompletion(
  read: ReadFlatFile,
): Promise<ReadonlyMap<string, Completion>> {
  const reports = new Map<string, Completion>();
  function add(row: FlatFileRow) {
    const campaign = row.field(1);
    const reportingPeriod = row.field(7);
    const date = row.field(12);
    const submittedDate = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}`;
    if (
      row.fieldCount !== 13 ||
      !campaign ||
      !reportingPeriod ||
      !completionSchema.shape.submittedDate.safeParse(submittedDate).success
    )
      throw serviceUnavailable('NHTSA recall completion report has an invalid record.');
    const previous = reports.get(campaign);
    if (
      previous &&
      (previous.submittedDate > submittedDate ||
        (previous.submittedDate === submittedDate &&
          endQuarter(previous.reportingPeriod) > endQuarter(reportingPeriod)))
    )
      return;
    reports.set(campaign, {
      reportingPeriod,
      submittedDate,
      unitsInvolved: count(row.field(8)),
      unitsRemedied: count(row.field(9)),
      unitsUnreachable: count(row.field(10)),
      unitsRemoved: count(row.field(11)),
    });
  }
  await read('https://static.nhtsa.gov/odi/ffdd/rcl/FLAT_RCL_Qrtly_Rpts.zip', add);
  await read('https://static.nhtsa.gov/odi/ffdd/rcl/FLAT_RCL_Annual_Rpts.zip', add);
  return reports;
}
