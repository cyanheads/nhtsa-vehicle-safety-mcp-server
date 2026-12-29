/**
 * @fileoverview Investigation status across the bulk index, open list and exact details.
 * @module tests/mcp-server/tools/definitions/investigation-status
 */
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getVehicleSafety } from '@/mcp-server/tools/definitions/get-vehicle-safety.tool.js';
import { searchInvestigations } from '@/mcp-server/tools/definitions/search-investigations.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from '../../../helpers/content.js';
import { investigationList } from '../../../helpers/investigation-list.js';

const vehicle = { make: 'Honda', model: 'Civic', modelYear: 2019 };
const rows = [
  'PE25012\tHONDA\tCIVIC\t2019\tENGINE\tHonda\t20250102',
  'EA22002\tHONDA\tCIVIC\t2019\tENGINE\tHonda\t20220101\t20240425',
  'PE21012\tHONDA\tCIVIC\t2019\tENGINE\tHonda\t20210101',
  'TA92012\tHONDA\tCIVIC\t2019\tENGINE\tHonda',
];
const archive = zipSync({ 'FLAT_INV.txt': new TextEncoder().encode(rows.join('\n')) });
const unknown = "No close date reported and not on NHTSA's open list";
const list = vi.fn<(url: URL, signal: AbortSignal) => Response | Promise<Response>>(() =>
  investigationList('PE25012', 'EA22002'),
);
const detail = vi.fn(() => Response.json({ results: [] }));
beforeEach(() => {
  initNhtsaService();
  list.mockReset();
  detail.mockReset();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const target = new URL(url);
    if (target.pathname.endsWith('FLAT_INV.zip')) return new Response(archive);
    if (target.pathname === '/investigations') return list(target, init.signal!);
    if (target.pathname === '/safetyIssues/byNhtsaId') return detail();
    return Response.json({ Count: 0, results: [], Results: [] });
  });
});
afterEach(() => vi.unstubAllGlobals());

it('shares the open list between searches and profiles without overwriting bulk dates', async () => {
  for (const r of [
    await runToolContract(searchInvestigations, vehicle),
    await runToolContract(getVehicleSafety, vehicle),
  ]) {
    expect(r.structuredContent).toMatchObject({
      investigations: [
        { nhtsaId: 'PE25012', status: 'O', statusName: 'Open' },
        { nhtsaId: 'EA22002', status: 'C', closeDate: '2024-04-25' },
        { nhtsaId: 'PE21012', status: 'U', statusName: unknown },
        { nhtsaId: 'TA92012', status: 'U', statusName: unknown },
      ],
    });
    const text = readerText(r.content);
    expect(text).toContain('PE25012 [O: Open]');
    expect(text).toContain(`TA92012 [U: ${unknown}]`);
  }
  expect(list).toHaveBeenCalledTimes(1);
  expect(detail).not.toHaveBeenCalled();
});

it.each(['O', 'U'] as const)('explains why %s cannot match a close date', async (status) => {
  const r = await runToolContract(searchInvestigations, {
    status,
    closeDateRange: { after: '2000-01-01' },
  });
  expect(r.structuredContent).toMatchObject({
    totalCount: 0,
    notice: expect.stringContaining('Omit closeDateRange'),
  });
  expect(readerText(r.content)).toContain('Omit closeDateRange');
});

it('filters before counting and paging, keeping close-date bounds independent of details', async () => {
  const args = { ...vehicle, status: 'U', limit: 1 } as const;
  for (const [offset, id] of ['PE21012', 'TA92012', undefined].entries()) {
    const result = await runToolContract(searchInvestigations, { ...args, offset });
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      investigations: id ? [{ nhtsaId: id }] : [],
    });
  }
  for (const filter of [{ closeDateRange: { after: '1990-01-01' } }, { status: 'C' }] as const) {
    const r = await runToolContract(searchInvestigations, filter);
    expect(r.structuredContent).toMatchObject({
      totalCount: 1,
      investigations: [{ nhtsaId: 'EA22002' }],
    });
  }
  for (const args of [
    { nhtsaId: 'PE25012' },
    { nhtsaId: 'EA22002' },
    { nhtsaId: 'PE21012', offset: 1 },
  ])
    await runToolContract(searchInvestigations, args);
  expect(detail).not.toHaveBeenCalled();
});

it.each([
  ['2024-04-26T01:09:02Z', '2024-04-25', true],
  ['2024-02-17T04:40:24Z', '2024-02-16', false],
  ['2024-04-26T04:09:02Z', '2024-04-26', false],
] as const)(
  'converts %s to Eastern time for one lookup only',
  async (dateClosed, closeDate, includeDocuments) => {
    detail.mockReturnValue(
      Response.json({
        results: [
          {
            investigations: [
              {
                nhtsaActionNumber: 'PE21012',
                dateClosed,
                associatedDocuments: [],
                associatedDocumentsCount: 2,
              },
            ],
          },
        ],
      }),
    );
    const r = await runToolContract(searchInvestigations, {
      nhtsaId: 'pe21-012',
      includeDocuments,
    });
    expect(r.structuredContent).toMatchObject({
      investigations: [{ closeDate, status: 'C', statusName: 'Closed' }],
    });
    expect(readerText(r.content)).toContain(closeDate);
    if (includeDocuments) expect(readerText(r.content)).toContain('incomplete');
    const again = await runToolContract(searchInvestigations, { status: 'U' });
    expect(again.structuredContent).toMatchObject({ totalCount: 2 });
    expect(again.structuredContent).not.toHaveProperty('investigations.0.closeDate');
    expect(detail).toHaveBeenCalledTimes(1);
  },
);

it.each([
  new Response(null, { status: 404 }),
  Response.json({ results: [] }),
  Response.json({
    results: [
      { investigations: [{ nhtsaActionNumber: 'XX', dateClosed: '2020-02-01T00:00:00Z' }] },
    ],
  }),
  ...[undefined, null, '2023-02-29T01:15:00Z', '2021-04-02T07:00:00', 123].map((dateClosed) =>
    Response.json({
      results: [{ investigations: [{ nhtsaActionNumber: 'PE21012', dateClosed }] }],
    }),
  ),
])('keeps U when details cannot establish a close date %#', async (response) => {
  detail.mockReturnValue(response);
  const r = await runToolContract(searchInvestigations, { nhtsaId: 'PE21012' });
  expect(r.structuredContent).toMatchObject({
    investigations: [{ status: 'U', statusName: unknown }],
    notice: expect.stringContaining('investigation details'),
  });
  expect(readerText(r.content)).toContain('investigation details');
  expect(readerText(r.content)).toContain(unknown);
});

function page(offset: number, count: number, total: number, closedAt = count) {
  return {
    meta: {
      status: 200,
      pagination: { offset, count, total, max: 100, order: 'desc', sort: 'status' },
    },
    results: Array.from({ length: count }, (_, i) => ({
      nhtsaId: offset + i === 201 ? 'PE25012' : `EA${String(offset + i).padStart(5, '0')}`,
      status: i < closedAt ? 'O' : 'C',
    })),
  };
}

it.each([202, 510])(
  'walks pages of 100 until the end or the first closed record (%i)',
  async (total) => {
    list.mockImplementation((url) => {
      const offset = Number(url.searchParams.get('offset'));
      return Response.json(
        page(offset, Math.min(total - offset, 100), total, offset === 200 ? 2 : 100),
      );
    });
    const r = await runToolContract(searchInvestigations, { status: 'O' });
    expect(r.structuredContent).toMatchObject({
      totalCount: 1,
      investigations: [{ nhtsaId: 'PE25012', statusName: 'Open' }],
    });
    expect(list.mock.calls.map(([url]) => url.search)).toEqual(
      [0, 100, 200].map((offset) => `?sort=status&order=desc&max=100&offset=${offset}`),
    );
  },
);

it.each([
  () => page(0, 100, 201),
  () => page(100, 99, 201),
  () => page(100, 100, 202),
  () => page(100, 0, 201),
  () => {
    const p = page(100, 100, 201);
    p.results[1]!.nhtsaId = 'EA00001';
    return p;
  },
  () => {
    const p = page(100, 100, 201);
    p.results[1]!.status = 'C';
    return p;
  },
  () => {
    const p = page(100, 100, 201);
    p.meta.pagination.order = 'asc';
    return p;
  },
  () => {
    const p = page(100, 100, 201);
    p.results[2]!.status = 'X';
    return p;
  },
])('discards the open prefix after an inconsistent page %#', async (badPage) => {
  list
    .mockReturnValueOnce(Response.json(page(0, 100, 201)))
    .mockImplementation(() => Response.json(badPage()));
  const u = await runToolContract(searchInvestigations, { status: 'U' });
  expect(u.structuredContent).toMatchObject({
    totalCount: 0,
    notice: expect.stringContaining('U returns no rows'),
  });
  expect(readerText(u.content)).toContain('open list');
  const o = await runToolContract(searchInvestigations, { status: 'O' });
  expect(o.structuredContent).toMatchObject({
    totalCount: 3,
    notice: expect.stringContaining('open list'),
  });
  expect(readerText(o.content)).toContain('No close date reported (status unknown)');
  expect(list).toHaveBeenCalledTimes(2);
});

it('rechecks an unavailable open list after ten minutes and a complete one after a day', async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1) });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const open = () => runToolContract(searchInvestigations, { status: 'O' });
  const minute = 60 * 1000;
  list.mockReturnValueOnce(Response.json({})).mockReturnValue(investigationList('PE25012'));
  expect((await open()).structuredContent).toMatchObject({ totalCount: 3 });
  vi.setSystemTime(Date.now() + 10 * minute - 1);
  expect((await open()).structuredContent).toMatchObject({ totalCount: 3 });
  expect(list).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 1);
  await open();
  await vi.waitFor(async () =>
    expect((await open()).structuredContent).toMatchObject({ totalCount: 1 }),
  );
  expect(list).toHaveBeenCalledTimes(2);
  vi.setSystemTime(Date.now() + 23 * 60 * minute);
  await open();
  expect(list).toHaveBeenCalledTimes(2);
});

it('keeps the open list refresh alive for another caller when one cancels', async () => {
  const response = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal>();
  list.mockImplementation((_url, signal) => {
    started.resolve(signal);
    return response.promise;
  });
  const controller = new AbortController();
  const leaving = searchInvestigations.handler(
    searchInvestigations.input.parse({ status: 'O' }),
    createMockContext({ signal: controller.signal, errors: searchInvestigations.errors }),
  );
  const waiting = runToolContract(searchInvestigations, { status: 'O' });
  const signal = await started.promise;
  controller.abort();
  await expect(leaving).rejects.toBe(controller.signal.reason);
  expect(signal.aborted).toBe(false);
  response.resolve(investigationList('PE25012'));
  expect((await waiting).structuredContent).toMatchObject({
    totalCount: 1,
    investigations: [{ statusName: 'Open' }],
  });
  expect(list).toHaveBeenCalledTimes(1);
});

it('keeps the bulk result when the open list exceeds its budget', async ({ onTestFinished }) => {
  const controller = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms) => (ms === 20_000 ? controller.signal : timeout(ms)));
  onTestFinished(() => {
    spy.mockRestore();
  });
  list.mockImplementation((_url, signal) => {
    controller.abort(new DOMException('expired', 'TimeoutError'));
    signal.throwIfAborted();
    return investigationList('PE25012');
  });
  const r = await runToolContract(searchInvestigations, { status: 'O' });
  expect(r.structuredContent).toMatchObject({
    totalCount: 3,
    notice: expect.stringContaining('open list'),
  });
  expect(readerText(r.content)).toContain('status unknown');
  expect(list).toHaveBeenCalledTimes(1);
});

it('propagates caller cancellation during an exact lookup', async () => {
  const controller = new AbortController();
  detail.mockImplementation(() => {
    controller.abort();
    return Response.json({ results: [] });
  });
  await expect(
    searchInvestigations.handler(
      searchInvestigations.input.parse({ nhtsaId: 'PE21012' }),
      createMockContext({ signal: controller.signal, errors: searchInvestigations.errors }),
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(detail).toHaveBeenCalledTimes(1);
});
