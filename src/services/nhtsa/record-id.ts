/**
 * @fileoverview Exact NHTSA investigation and campaign numbers.
 * @module services/nhtsa/record-id
 */

/** Preserve a separator-only lookup as a miss. Blank form fields remain unset. */
export function recordId(value?: string): string | undefined {
  const id = value?.trim();
  if (!id) return;
  return id.replaceAll(/[\s\p{Dash}\u00ad]/gu, '') || id;
}
