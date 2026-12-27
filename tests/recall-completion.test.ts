/**
 * @fileoverview Campaign report joins through the JSON and bulk-file clients.
 * @module tests/recall-completion
 */
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { getNhtsaService, initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from './helpers/content.js';

const query = { campaignNumber: '00V419' };
const campaigns = ['00V419001', '00V419002'].map((NHTSACampaignNumber, i) => ({
  NHTSACampaignNumber,
  Manufacturer: 'Acme',
  ReportReceivedDate: i ? '02/01/2001' : '15/12/2000',
}));
const quarterly = 'Acme\t00V419002\t\t\t\t\t1\t2025-1\t80\t12\t0\t7\t20250401';
const annual = 'Acme\t00V419001\t\t\t\t\t1\t2024-1 to 2024-4\t38\t24\t1\t2\t20250201';
const zip = (rows: string) => new Response(zipSync({ 'data.txt': new TextEncoder().encode(rows) }));
const bulk = vi.fn((url: string) => zip(url.includes('Annual') ? annual : quarterly));
beforeEach(() => {
  initNhtsaService();
  bulk.mockReset();
  vi.stubGlobal('fetch', async (url: string) =>
    url.includes('FLAT_') ? bulk(url) : Response.json({ results: campaigns }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('filters each full campaign before reading any reports', async () => {
  const result = await runToolContract(searchRecalls, {
    ...query,
    dateRange: { before: '1900-01-01' },
  });
  expect(result.structuredContent).toMatchObject({
    recalls: [],
    totalCount: 0,
    notice: expect.stringMatching(/date range/),
  });
  expect(bulk).not.toHaveBeenCalled();
});

it('leaves an exhausted lookup budget to the campaign without starting a report load', async () => {
  vi.useFakeTimers({ now: 0 });
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('FLAT_')) return bulk(url);
    vi.setSystemTime(45_000);
    return Response.json({ results: campaigns });
  });
  const result = await runToolContract(searchRecalls, query);
  expect(result.structuredContent).toMatchObject({
    totalCount: 2,
    notice: expect.stringMatching(/completion reports are unavailable/i),
  });
  expect(readerText(result.content)).toContain('completion reports are unavailable');
  expect(bulk).not.toHaveBeenCalled();
});

it('joins a prefix by full ID and preserves zeroes', async () => {
  const result = await runToolContract(searchRecalls, query);
  expect(result.structuredContent).toMatchObject({
    recalls: [
      {
        campaignNumber: '00V419001',
        completion: { unitsRemedied: 24, reportingPeriod: '2024-1 to 2024-4' },
      },
      {
        campaignNumber: '00V419002',
        completion: {
          unitsInvolved: 80,
          unitsRemedied: 12,
          unitsUnreachable: 0,
          unitsRemoved: 7,
          reportingPeriod: '2025-1',
          submittedDate: '2025-04-01',
        },
      },
    ],
  });
  for (const value of [
    '2024-1 to 2024-4',
    '2025-1',
    '2025-04-01',
    '80 involved',
    '12 remedied',
    '0 unreachable',
    '7 removed',
  ])
    expect(readerText(result.content)).toContain(value);
});

it('selects by submission, then valid end quarter, then annual, regardless of row order', async () => {
  const tied = annual
    .replace('20250201', '20250401')
    .replace('2024-1 to 2024-4', '2024-2 to 2025-1');
  const id1 = quarterly.replace('002', '001');
  bulk.mockImplementation((url) =>
    url.includes('Annual')
      ? zip([tied, annual.replace('2024-4', '2026-4')].join('\n'))
      : zip(
          [
            id1,
            quarterly,
            quarterly.replace('2025-1', '2099-').replace('12', '14'),
            quarterly.replace('2025-1', '2024-4').replace('12', '15'),
            quarterly
              .replace('2025-1', '2026-4')
              .replace('20250401', '20250331')
              .replace('12', '16'),
          ].join('\n'),
        ),
  );
  const result = await runToolContract(searchRecalls, query);
  expect(result.structuredContent).toMatchObject({
    recalls: [
      { completion: { unitsRemedied: 24, reportingPeriod: '2024-2 to 2025-1' } },
      { completion: { unitsRemedied: 12 } },
    ],
  });
  const page = await runToolContract(searchRecalls, {
    ...query,
    dateRange: { after: '2001-01-01' },
  });
  expect(page.structuredContent).toMatchObject({
    recalls: [{ campaignNumber: '00V419002', completion: { unitsRemedied: 12 } }],
  });
  expect(bulk).toHaveBeenCalledTimes(2);
});

it('omits absent reports without assigning a sibling campaign’s counts', async () => {
  bulk.mockImplementation(() => zip(quarterly));
  const result = await runToolContract(searchRecalls, query);
  expect(result.structuredContent).not.toHaveProperty('recalls.0.completion');
  expect(result.structuredContent).toHaveProperty('recalls.1.completion.unitsRemedied', 12);
  expect(readerText(result.content).match(/Completion:/g)).toHaveLength(1);
});

it.each(['Qrtly', 'Annual'])(
  'returns campaigns without partial counts when %s fails',
  async (file) => {
    bulk.mockImplementation((url) =>
      url.includes(file) ? new Response(null, { status: 503 }) : zip(quarterly),
    );
    const result = await runToolContract(searchRecalls, query);
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      notice: expect.stringMatching(/completion reports are unavailable/i),
    });
    expect(result.structuredContent).not.toHaveProperty('recalls.1.completion');
    expect(readerText(result.content)).toMatch(/completion reports are unavailable/i);
    expect(readerText(result.content)).not.toContain('12 remedied');
  },
);

it.each(['invalid', annual.replace('20250201', '20250230'), annual.replace('38', '')])(
  'rejects malformed rows in a readable archive (%#)',
  async (row) => {
    bulk.mockImplementation(() => zip(row));
    const result = await runToolContract(searchRecalls, query);
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      notice: expect.stringMatching(/completion reports are unavailable/i),
    });
  },
);

it('keeps the prior complete generation through a failed second read and refreshes after cooldown', async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  const fetchReports = () => runToolContract(searchRecalls, query);
  const first = await fetchReports();
  expect(first.structuredContent).toHaveProperty('recalls.1.completion.unitsRemedied', 12);
  await vi.advanceTimersByTimeAsync(86_400_000);
  const replacement = quarterly.replace('12', '26');
  bulk
    .mockImplementationOnce(() => zip(replacement))
    .mockImplementationOnce(() => new Response('bad archive'));
  const stale = await fetchReports();
  await vi.advanceTimersByTimeAsync(59_999);
  for (const result of [stale, await fetchReports()]) {
    expect(result.structuredContent).toHaveProperty('recalls.1.completion.unitsRemedied', 12);
    expect(result.structuredContent).toHaveProperty(
      'notice',
      expect.stringContaining('2026-01-01T00:00:00.000Z'),
    );
    expect(readerText(result.content)).toContain('2026-01-01T00:00:00.000Z');
  }
  expect(bulk).toHaveBeenCalledTimes(4);
  bulk.mockImplementationOnce(() => zip(replacement));
  await vi.advanceTimersByTimeAsync(1);
  await fetchReports();
  await vi.advanceTimersByTimeAsync(0);
  const renewed = await fetchReports();
  expect(renewed.structuredContent).toHaveProperty('recalls.1.completion.unitsRemedied', 26);
  expect(readerText(renewed.content)).not.toContain('is stale');
});

it('bounds a shared wait, isolates the initiating caller’s cancellation and warms the cache', async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('Qrtly')) {
      started.resolve();
      return first.promise;
    }
    return url.includes('Annual') ? zip(annual) : Response.json({ results: campaigns });
  });
  const controller = new AbortController();
  const call = searchRecalls.handler(
    searchRecalls.input.parse(query),
    createMockContext({ signal: controller.signal, errors: searchRecalls.errors }),
  );
  await started.promise;
  const waiting = runToolContract(searchRecalls, query);
  const cancelled = expect(call).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await cancelled;
  await vi.advanceTimersByTimeAsync(20_000);
  for (const result of [await waiting, await runToolContract(searchRecalls, query)]) {
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      notice: expect.stringMatching(/completion reports are still loading/i),
    });
    expect(readerText(result.content)).toContain('completion reports are still loading');
  }
  first.resolve(zip(quarterly));
  await vi.advanceTimersByTimeAsync(0);
  expect(await getNhtsaService().getRecallCompletionWithin(1)).toMatchObject({ kind: 'ready' });
});
