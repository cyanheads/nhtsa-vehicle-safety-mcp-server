/**
 * @fileoverview File timestamps shared by bulk searches and vehicle profiles.
 * @module services/nhtsa/bulk-metadata
 */
import { z } from '@cyanheads/mcp-ts-core';

/** A modification timestamp describes the file itself, not the extent of reporting. */
export const investigationsFileModifiedAt = z.iso
  .datetime()
  .optional()
  .describe(
    'UTC time NHTSA last modified the investigation file, when supplied. Reporting may lag this date.',
  );

/** Each archive can supply its own Last-Modified header. */
export const recallFilesModifiedAt = z
  .object({
    pre2010: z.iso.datetime().optional().describe('UTC modification time of FLAT_RCL_PRE_2010.'),
    post2010: z.iso.datetime().optional().describe('UTC modification time of FLAT_RCL_POST_2010.'),
  })
  .optional()
  .describe(
    'Times NHTSA last modified the recall files, where supplied. Reporting may lag these dates.',
  );

/** Name only archives whose modification time is known. */
export function renderRecallDates(
  dates: NonNullable<z.infer<typeof recallFilesModifiedAt>>,
): string {
  return [
    dates.pre2010 && `Pre-2010 recall file modified: ${dates.pre2010}`,
    dates.post2010 && `Post-2010 recall file modified: ${dates.post2010}`,
  ]
    .filter(Boolean)
    .join(' · ');
}
