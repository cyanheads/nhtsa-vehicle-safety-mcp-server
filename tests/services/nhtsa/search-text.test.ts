/**
 * @fileoverview Shared comparison rules for NHTSA local and outbound text.
 * @module tests/services/nhtsa/search-text
 */
import { expect, it } from 'vitest';
import {
  localText,
  makeKey,
  matchesTerms,
  queryTerms,
  requestText,
} from '@/services/nhtsa/search-text.js';

it.each(['‐', '‑', '‒', '–', '—', '―', '−'])(
  'normalizes %s without replacing registered apostrophes',
  (dash) => {
    const input = ` Hug’s\u00a0F${dash}150 `;
    expect(requestText(input)).toBe('Hug’s F-150');
    expect(localText(input)).toBe(" Hug's F-150 ");
    expect(makeKey(input)).toBe("HUG'SF150");
  },
);

it('keeps source spelling separate from whole-make keys', () => {
  expect(makeKey('Blue Bird')).toBe('BLUEBIRD');
  expect(makeKey('Blue‑Bird')).toBe('BLUEBIRD');
  expect(requestText('F150')).toBe('F150');
  expect(makeKey('-')).toBe('-');
});

it.each([
  [' “Air\u00a0Bag”\tHONDA  ', ['air bag', 'honda']],
  ['"" engine "air bag', ['engine', 'air', 'bag']],
  ['"one two" "three four" five', ['one two', 'three four', 'five']],
  [' A " " a B', ['a', 'b']],
  ['" ""', []],
] as const)('parses %j', (text, terms) => expect(queryTerms(text)).toEqual(terms));

it('requires every term, never across a field boundary or on missing text', () => {
  expect(matchesTerms(['abc', 'rod bearing'], 'Rod bearing', undefined, 'aBc')).toBe(true);
  expect(matchesTerms(['abc', 'rod bearing'], 'Rod', 'Bearing', 'ABC')).toBe(false);
  expect(matchesTerms(["owner's", 'f-150'], 'Owner’s F‑150')).toBe(true);
  expect(matchesTerms(['recall'], undefined)).toBe(false);
  expect(matchesTerms([], 'anything')).toBe(false);
});
