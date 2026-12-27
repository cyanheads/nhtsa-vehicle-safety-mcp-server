/**
 * @fileoverview Recall text across the live JSON and indexed flat-file paths.
 * @module tests/recall-text
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getVehicleSafety } from '@/mcp-server/tools/definitions/get-vehicle-safety.tool.js';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { recallText } from '@/services/nhtsa/recall-text.js';
import { readerText } from './helpers/content.js';

const vehicle = { make: 'Hummer', model: 'H2', modelYear: 2006 };
const record = {
  NHTSACampaignNumber: '08V441000',
  Manufacturer: 'GM',
  Component: 'ELECTRICAL SYSTEM',
  ReportReceivedDate: '28/08/2008',
  Summary: 'Load 2 < 3, 5 > 2 <tag> &amp; *literal*.',
  Consequence: '6 ft<SUP>2</sup>.',
  Remedy: 'Open <a href="https://example.com/List?a=b#page">*List*</A>.',
  Notes: 'GO TO <A HREF=HTTP://WWW.SAFERCAR.GOV>HTTP://WWW.SAFERCAR.GOV</A> .',
};
beforeEach(() => {
  initNhtsaService();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('FLAT_RCL_') && !url.includes('Rpts')) {
      const row = [
        '1',
        '08V441000',
        'HUMMER',
        'H2',
        '2006',
        '',
        record.Component,
        'GM',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        '20080828',
        '',
        '',
        '',
        record.Summary,
        record.Consequence,
        record.Remedy,
        record.Notes,
      ].join('\t');
      return new Response(zipSync({ 'r.txt': new TextEncoder().encode(row) }));
    }
    if (url.includes('FLAT_')) return new Response(null, { status: 503 });
    if (url.includes('/recalls/')) return Response.json({ results: [record] });
    return Response.json({ Count: 0, Results: [], results: [] });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});
it.each([
  [
    "<a HrEf='http://www.sunroofcheck.com'> WWW.SUNROOFCHECK.COM</a>",
    'http://www.sunroofcheck.com',
  ],
  [
    '<A HREF=HTTP://WWW.CUSTOMER_SERVICE@GREATDANETRAILERS.COM>HTTP://WWW.CUSTOMER_SERVICE@GREATDANETRAILERS.COM</A>',
    'HTTP://WWW.CUSTOMER_SERVICE@GREATDANETRAILERS.COM',
  ],
  [
    'A<sup>2</SUP> <a href=https://gov.example/a>https://GOV.EXAMPLE/a</a>',
    'A2 https://gov.example/a',
  ],
  [
    '<a href=http://x>AFFECTED VEHICLE LIST</a> and <a href=http://y>http://y</a>',
    'AFFECTED VEHICLE LIST (http://x) and http://y',
  ],
  ['<a href="https://example.com/list"> </a>', 'https://example.com/list'],
  ['<a href=https://example.com/1>Item\n2</a>', 'Item\n2 (https://example.com/1)'],
])('reads the published address once for %s', (input, expected) => {
  expect(recallText(input)).toBe(expected);
});
it.each([
  'site.test/path?A#B',
  'site.test/Path?a#B',
  'site.test/Path?A#b',
  'https://site.test/Path?A#B',
  'site.test/Path?A#B/',
])('retains a distinct label %s', (label) => {
  const href = 'http://site.test/Path?A#B';
  expect(recallText(`<a href=${href}>${label}</a>`)).toBe(`${label} (${href})`);
});
it.each([
  '<a href=http://test>no close',
  '<a href=\'http://test">bad</a>',
  '<a href=oops>text</a>',
  '<a href=javascript:void(0)>bad</a>',
  '<sup>unpaired',
  '5 < 6 > 4 <em>x</em>',
  '<a href=http://test><b>x</b></a>',
])('preserves %s', (input) => {
  expect(recallText(input)).toBe(input);
});
it('keeps literal comparisons, entities and unknown tags through CommonMark', async () => {
  const result = await runToolContract(searchRecalls, vehicle);
  expect(result.structuredContent).toHaveProperty(
    'recalls.0.summary',
    'Load 2 < 3, 5 > 2 <tag> &amp; *literal*.',
  );
  expect(readerText(result.content)).toContain('Load 2 < 3, 5 > 2 <tag> &amp; *literal*.');
});
it.each(['vehicle', 'campaign', 'broad', 'profile'])(
  'normalizes paired recall markup on both %s surfaces',
  async (mode) => {
    const result =
      mode === 'profile'
        ? await runToolContract(getVehicleSafety, vehicle)
        : await runToolContract(
            searchRecalls,
            mode === 'vehicle'
              ? vehicle
              : mode === 'broad'
                ? { make: 'Hummer', includeSummary: true }
                : { campaignNumber: '08V441000' },
          );
    const expected = {
      consequence: '6 ft2.',
      remedy: 'Open *List* (https://example.com/List?a=b#page).',
      notes: 'GO TO HTTP://WWW.SAFERCAR.GOV .',
    };
    expect(result.structuredContent).toMatchObject({ recalls: [expected] });
    for (const text of Object.values(expected)) expect(readerText(result.content)).toContain(text);
  },
);
