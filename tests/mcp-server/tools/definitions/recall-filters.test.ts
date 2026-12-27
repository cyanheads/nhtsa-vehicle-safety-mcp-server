/**
 * @fileoverview Recall search routing, advisory and component filters, and paged vehicle lookups.
 * @module tests/mcp-server/tools/definitions/recall-filters
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from '../../../helpers/content.js';

const vehicle = { make: 'Ford', model: 'Explorer', modelYear: 2020 };
const fetch = vi.fn(
  async (): Promise<Response> =>
    Response.json({
      results: [
        {
          NHTSACampaignNumber: '19V000002',
          Manufacturer: 'Ford',
          ReportReceivedDate: '05/03/2019',
        },
        {
          NHTSACampaignNumber: '20V000001',
          Manufacturer: 'Ford',
          ReportReceivedDate: '01/01/2020',
        },
        {
          NHTSACampaignNumber: '20V000002',
          Manufacturer: 'Ford',
          ReportReceivedDate: '01/01/2020',
        },
      ],
    }),
);
beforeEach(() => {
  initNhtsaService();
  vi.stubGlobal('fetch', fetch.mockClear());
});
afterEach(() => vi.unstubAllGlobals());

it('retains upstream order and no page metadata without paging', async () => {
  const r = await runToolContract(searchRecalls, vehicle);
  expect(r.structuredContent).toMatchObject({
    totalCount: 3,
    recalls: [
      { campaignNumber: '19V000002' },
      { campaignNumber: '20V000001' },
      { campaignNumber: '20V000002' },
    ],
  });
  expect(r.structuredContent).not.toHaveProperty('returned');
  expect(readerText(r.content)).toContain('Not available');
});
it('rejects model year zero with a campaign before I/O', async () => {
  const r = await runToolContract(searchRecalls, { campaignNumber: '26V558000', modelYear: 0 });
  expect(r.structuredContent).toMatchObject({ error: { data: { reason: 'mode_conflict' } } });
  expect(fetch).not.toHaveBeenCalled();
});

it('pages a full vehicle newest first after filtering, with missing text explicit', async () => {
  const r = await runToolContract(searchRecalls, {
    ...vehicle,
    limit: 1,
    dateRange: { after: '2020-01-01' },
  });
  expect(r.structuredContent).toMatchObject({
    limit: 1,
    returned: 1,
    totalCount: 2,
    offset: 0,
    recalls: [{ campaignNumber: '20V000002' }],
  });
  const text = readerText(r.content);
  for (const s of ['20V000002', 'Not available', 'offset=1', 'returned 1 of 2'])
    expect(text).toContain(s);
  const last = await runToolContract(searchRecalls, { ...vehicle, offset: 2 });
  expect(last.structuredContent).toMatchObject({
    returned: 1,
    limit: 20,
    recalls: [{ campaignNumber: '19V000002' }],
  });
  expect(readerText(last.content)).not.toContain('offset=');
});
it('distinguishes page overshoot, range exclusions and missing vehicle data', async () => {
  const r = await runToolContract(searchRecalls, { ...vehicle, offset: 3, limit: 51 });
  expect(r.structuredContent).toMatchObject({ limit: 50, returned: 0, totalCount: 3 });
  expect(readerText(r.content)).toContain('smaller offset');
  expect(readerText(r.content)).toContain('exceeds the maximum');
  const excluded = await runToolContract(searchRecalls, {
    ...vehicle,
    offset: 1,
    dateRange: { before: '2010-01-01' },
  });
  expect(readerText(excluded.content)).toContain('none match the date range');
  fetch.mockResolvedValueOnce(Response.json({ results: [] }));
  expect(
    readerText((await runToolContract(searchRecalls, { ...vehicle, limit: 1 })).content),
  ).toContain('dataset_models');
});
it.each([{ component: 'ENGINE' }, { advisory: 'do_not_drive' }] as const)(
  'rejects lookup conflicts with %j',
  async (filter) => {
    for (const lookup of [vehicle, { campaignNumber: '26V558000' }]) {
      const r = await runToolContract(searchRecalls, { ...lookup, ...filter });
      expect(r.structuredContent).toMatchObject({ error: { data: { reason: 'mode_conflict' } } });
      expect(readerText(r.content)).toContain('Drop component and advisory');
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);
it('matches each component independently and intersects advisory, date and vehicle before paging', async () => {
  const records = [
    ['26V001000', 'FRONT', 'Yes', 'No'],
    ['26V001000', 'EV-BATTERY', 'Yes', 'No'],
    ['26V002000', 'EV-BATTERY', 'No', 'Yes'],
    ['26V003000', 'EV-BATTERY', '', ''],
    ['26V004000', 'EV-BATTERY', 'Yes', 'No'],
  ].map(([number, component, drive, park]) => {
    const fields = Array<string>(29).fill('');
    Object.assign(fields, {
      1: number,
      2: 'FORD',
      3: 'Explorer',
      4: '2020',
      6: component,
      7: 'Ford',
      15: '20260401',
      27: drive,
      28: park,
    });
    return fields.join('\t');
  });
  fetch.mockImplementation(
    async () =>
      new Response(zipSync({ 'recalls.txt': new TextEncoder().encode(records.join('\n')) })),
  );
  const component = 'ev–battery';
  const r = await runToolContract(searchRecalls, {
    make: 'Ford',
    component,
    advisory: 'do_not_drive',
    dateRange: { after: '2026-04-01' },
    offset: 1,
    limit: 1,
  });
  expect(r.structuredContent).toMatchObject({
    recalls: [{ campaignNumber: '26V001000', component: 'FRONT | EV-BATTERY' }],
    totalCount: 2,
    returned: 1,
  });
  const text = readerText(r.content);
  expect(text).toContain('component=ev-battery');
  expect(text).toContain('advisory=do_not_drive');
  expect((await runToolContract(searchRecalls, { component })).structuredContent).toMatchObject({
    totalCount: 4,
  });
  expect(
    (await runToolContract(searchRecalls, { advisory: 'park_outside' })).structuredContent,
  ).toMatchObject({ totalCount: 1, recalls: [{ campaignNumber: '26V002000' }] });
  const miss = await runToolContract(searchRecalls, {
    component: 'front | ev',
    advisory: 'do_not_drive',
  });
  expect(miss.structuredContent).toMatchObject({ totalCount: 0 });
  expect(readerText(miss.content)).toContain('component and advisory');
});
