/**
 * @fileoverview Complaint list reuse and isolation at the service HTTP boundary.
 * @module tests/services/nhtsa/complaint-cache
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getVehicleSafety } from '@/mcp-server/tools/definitions/get-vehicle-safety.tool.js';
import { searchComplaints } from '@/mcp-server/tools/definitions/search-complaints.tool.js';
import { ComplaintCache } from '@/services/nhtsa/complaint-cache.js';
import { getNhtsaService, initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from '../../helpers/content.js';

const vehicle = { make: 'Ford', model: 'F-150', modelYear: 2018 };
const fetchMock = vi.fn<typeof fetch>();
const rows = [
  { odiNumber: 1, summary: 'Loose rod bearing', dateComplaintFiled: '01/01/2020', fire: true },
  { odiNumber: 2, dateComplaintFiled: '02/02/2020', crash: true },
];
const response = () => Response.json({ count: 2, results: rows });

function read(signal?: AbortSignal) {
  return getNhtsaService().getComplaintsByVehicle('Ford', 'F-150', 2018, signal);
}

beforeEach(() => {
  initNhtsaService();
  vi.stubGlobal(
    'fetch',
    fetchMock.mockReset().mockImplementation(async () => response()),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('complaint downloads', () => {
  it('refuses malformed success responses and retries the next call', async () => {
    for (const body of [{}, { count: 2, results: [] }, { results: [null] }, { results: 'bad' }]) {
      fetchMock.mockResolvedValueOnce(Response.json(body));
      await expect(read()).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    }
    expect(await read()).toHaveLength(2);
    expect(await read()).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('shares unfiltered rows between search pages and the profile', async () => {
    const svc = getNhtsaService();
    vi.spyOn(svc, 'getInvestigationsWithin').mockResolvedValue({ kind: 'ready', value: [] });
    vi.spyOn(svc, 'getSafetyRatingVariants').mockResolvedValue([]);
    vi.spyOn(svc, 'getRecallsByVehicle').mockResolvedValue([]);
    const search = await runToolContract(searchComplaints, {
      ...vehicle,
      model: 'F‑150',
      query: 'bearing rod',
      severity: ['fire'],
    });
    expect(search.structuredContent).toMatchObject({ totalCount: 1, fireCount: 1, crashCount: 0 });
    expect(readerText(search.content)).toContain('#1 —');
    const profile = await runToolContract(getVehicleSafety, {
      ...vehicle,
      make: 'FORD',
      model: 'F‑150',
    });
    expect(profile.structuredContent).toMatchObject({
      effectiveQuery: 'FORD F-150 2018',
      complaintSummary: { totalCount: 2, fireCount: 1, crashCount: 1 },
    });
    expect(readerText(profile.content)).toContain('Complaints (2)');
    expect(readerText(profile.content)).toContain('FORD F-150 2018');
    const page = await runToolContract(searchComplaints, { ...vehicle, limit: 1, offset: 1 });
    expect(page.structuredContent).toMatchObject({ totalCount: 2, complaints: [{ odiNumber: 1 }] });
    expect(readerText(page.content)).toContain('#1 —');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('model=F-150');
  });

  it('keeps unavailable complaint data distinct from a valid empty profile', async () => {
    const svc = getNhtsaService();
    vi.spyOn(svc, 'getInvestigationsWithin').mockResolvedValue({ kind: 'ready', value: [] });
    vi.spyOn(svc, 'getSafetyRatingVariants').mockResolvedValue([]);
    vi.spyOn(svc, 'getRecallsByVehicle').mockResolvedValue([]);
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'unexpected response' }));
    const profile = await runToolContract(getVehicleSafety, vehicle);
    expect(profile.structuredContent).toMatchObject({
      sectionStatus: { complaints: 'unavailable' },
      warnings: ['Complaint data could not be retrieved.'],
    });
    expect(profile.structuredContent).not.toHaveProperty('complaintSummary');
    expect(readerText(profile.content)).toContain('Complaint data could not be retrieved.');
    expect(await read()).toHaveLength(2);
  });

  it('shares a successful third attempt even when the retries outlast a single attempt budget', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    fetchMock.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_300));
      return ++attempt < 3 ? Response.json({}, { status: 500 }) : response();
    });
    const wait = expect(Promise.all([read(), read()])).resolves.toMatchObject([
      [{ odiNumber: 1 }, { odiNumber: 2 }],
      [{ odiNumber: 1 }, { odiNumber: 2 }],
    ]);
    await vi.advanceTimersByTimeAsync(35_000);
    await wait;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('bounds retries and downloads by one shared deadline and clears it on settlement', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20_000));
      return Response.json({}, { status: 500 });
    });
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const stalled = Promise.withResolvers<Response>();
      init?.signal?.addEventListener('abort', () => stalled.reject(init.signal?.reason), {
        once: true,
      });
      return stalled.promise;
    });
    const wait = expect(read()).rejects.toMatchObject({ code: JsonRpcErrorCode.Timeout });
    await vi.advanceTimersByTimeAsync(44_999);
    expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await wait;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(await read()).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps identifier tuples distinct even with separators', async () => {
    const svc = getNhtsaService();
    for (const [make, model, year] of [
      ['A|B', 'C', 2018],
      ['A', 'B|C', 2018],
      ['Ford', 'F150', 2018],
      ['Ford', 'F-150', 2018],
      ['Ford', 'F-150', 2019],
    ] as const) {
      fetchMock.mockResolvedValueOnce(Response.json({ results: [{ summary: model + year }] }));
      expect(await svc.getComplaintsByVehicle(make, model, year)).toEqual([
        { summary: model + year },
      ]);
    }
    expect(await svc.getComplaintsByVehicle('ford', 'f-150', 2018)).toEqual([
      { summary: 'F-1502018' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('expires ten minutes after resolution regardless of intervening reads', async () => {
    vi.useFakeTimers();
    const deferred = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(deferred.promise);
    const first = read();
    await vi.advanceTimersByTimeAsync(1000);
    deferred.resolve(response());
    await first;
    await vi.advanceTimersByTimeAsync(599_999);
    await read();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await read();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('bounds distinct pending keys but still joins in-flight callers at capacity', async () => {
    const deferred = Promise.withResolvers<Response>();
    fetchMock.mockImplementation(async () => (await deferred.promise).clone());
    const svc = getNhtsaService();
    const active = Array.from({ length: 32 }, (_, year) =>
      svc.getComplaintsByVehicle('A', 'B', year),
    );
    const joined = svc.getComplaintsByVehicle('a', 'b', 0);
    const extra = read();
    deferred.resolve(response());
    await expect(extra).rejects.toThrow(/busy/i);
    await Promise.all([...active, joined]);
    expect(fetchMock).toHaveBeenCalledTimes(32);
    expect(await read()).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(33);
  });

  it('isolates cancelled waiters and rejects pre-aborted callers even on a cache hit', async () => {
    const deferred = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(deferred.promise);
    const controller = new AbortController();
    const first = read(controller.signal);
    const second = read();
    controller.abort();
    await expect(first).rejects.toBe(controller.signal.reason);
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    deferred.resolve(response());
    expect(await second).toHaveLength(2);
    await expect(read(controller.signal)).rejects.toBe(controller.signal.reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('propagates shared HTTP failures, clearing the load for a retry', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: 'failed' }, { status: 404 }));
    const results = await Promise.allSettled([read(), read()]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    expect(await read()).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('caches successful empty answers with an independent key limit', async () => {
    fetchMock.mockImplementation(async () =>
      Response.json(
        { count: 0, message: 'Results returned successfully', results: [] },
        { status: 400 },
      ),
    );
    const svc = getNhtsaService();
    const empty = (year: number) => svc.getComplaintsByVehicle('A', 'B', year);
    for (let year = 0; year < 513; year++) await empty(year);
    expect(await empty(512)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(513);
    await empty(0);
    expect(fetchMock).toHaveBeenCalledTimes(514);
  });

  it('evicts by row count and recency and serves oversized lists without caching', async () => {
    const cache = new ComplaintCache();
    const download = vi.fn(async () => rows);
    const load = (year: number) => cache.get(String(year), download, 30_000);
    download.mockResolvedValueOnce(rows.slice(0, 1));
    await load(1);
    download.mockResolvedValueOnce(Array(49_999).fill(rows[0]));
    expect(await load(2)).toHaveLength(49_999);
    await load(1);
    await load(3);
    expect(await load(1)).toHaveLength(1);
    expect(await load(2)).toHaveLength(2);
    expect(download).toHaveBeenCalledTimes(4);
    download.mockResolvedValueOnce(Array(50_001).fill(rows[0]));
    expect(await load(4)).toHaveLength(50_001);
    expect(await load(1)).toHaveLength(1);
    expect(await load(4)).toHaveLength(2);
    expect(download).toHaveBeenCalledTimes(6);
  });

  it('sorts a page without changing sparse records or upstream order', async () => {
    const result = await runToolContract(searchComplaints, { ...vehicle, limit: 1 });
    expect(result.structuredContent).toMatchObject({
      complaints: [{ odiNumber: 2, crash: true }],
      totalCount: 2,
    });
    const text = readerText(result.content);
    expect(text).toContain('#2 —');
    expect(text).not.toContain('Fire: no');
    expect((await read()).map((row) => row.odiNumber)).toEqual([1, 2]);
  });
});
