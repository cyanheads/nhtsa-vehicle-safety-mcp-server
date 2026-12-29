/**
 * @fileoverview Typography shared by NHTSA request parameters and local text searches.
 * @module services/nhtsa/search-text
 */

function separators(value: string): string {
  return value.replaceAll(/[\u2010-\u2015\u2212]/gu, '-').replaceAll('\u00a0', ' ');
}

/** VPIC distinguishes straight and curly apostrophes in registered names. */
export function requestText(value: string): string {
  return separators(value).trim();
}

/** Compare both sides locally without changing the strings returned to the caller. */
export function localText(value: string): string {
  return separators(value).replaceAll(/[‘’]/gu, "'").replaceAll(/[“”]/gu, '"');
}

/** Match within one component name, never across two names on the same report. */
export function componentMatcher(component: string): (name: string) => boolean {
  const filter = localText(component).toLowerCase();
  return (name) => localText(name).toLowerCase().includes(filter);
}

/** Only whole makes admit absent separators, never models or substrings. */
export function makeKey(value: string): string {
  const name = localText(value).toUpperCase();
  return name.replaceAll(/[- ]/g, '') || name;
}

/** Only paired quotes group a phrase. A trailing unmatched quote leaves the words separate. */
export function queryTerms(value: string): string[] {
  const pieces = localText(value).toLowerCase().split('"');
  const terms = new Set<string>();
  for (const [index, piece] of pieces.entries()) {
    const text = piece.trim();
    if (!text) continue;
    if (index % 2 === 1 && index < pieces.length - 1) terms.add(text);
    else for (const word of text.split(/\s+/u)) terms.add(word);
  }
  return [...terms];
}

/** Each term must occur in one field. Quote-only filters never select the whole collection. */
export function matchesTerms(terms: readonly string[], ...values: (string | undefined)[]): boolean {
  if (!terms.length) return false;
  const fields = values.map((value) => value && localText(value).toLowerCase());
  return terms.every((term) => fields.some((field) => field?.includes(term)));
}
