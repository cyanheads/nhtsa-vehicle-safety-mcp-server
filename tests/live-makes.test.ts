/**
 * @fileoverview Make spelling across live sources, including the shared complaint cache.
 * @module tests/live-makes
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSafetyRatings } from '@/mcp-server/tools/definitions/get-safety-ratings.tool.js';
import { getVehicleSafety } from '@/mcp-server/tools/definitions/get-vehicle-safety.tool.js';
import { lookupVehicles } from '@/mcp-server/tools/definitions/lookup-vehicles.tool.js';
import { searchBulletins } from '@/mcp-server/tools/definitions/search-bulletins.tool.js';
import { searchComplaints } from '@/mcp-server/tools/definitions/search-complaints.tool.js';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { lookupMake } from '@/services/nhtsa/make-lookup.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from './helpers/content.js';
import { investigationList } from './helpers/investigation-list.js';

const vehicle = { make: 'Blue Bird', model: 'X‑5', modelYear: 2020 };
const requests: URL[] = [];
const echo = (result: Awaited<ReturnType<typeof runToolContract>>, query: string) => {
  expect(result.structuredContent).toMatchObject({ effectiveQuery: query });
  expect(readerText(result.content)).toContain(query);
};

beforeEach(() => {
  initNhtsaService();
  requests.length = 0;
  vi.stubGlobal('fetch', async (url: string) => {
    const endpoint = new URL(url);
    requests.push(endpoint);
    const { pathname, searchParams } = endpoint;
    const alternate = pathname.includes('Blue-Bird') || searchParams.get('make') === 'Blue-Bird';
    if (pathname === '/investigations') return investigationList('PE22002');
    if (pathname.includes('FLAT_')) {
      const line = pathname.includes('FLAT_INV')
        ? 'PE22002\tOTHER\tX\t2020\tBRAKES\tABC'
        : '1\t25V001000\tBLUE BIRD\tX-5\t2020\t\tBRAKES\tBus\t\t\t\t1\t\t\t\t20251101\t\t\t\tBrake noise';
      return new Response(zipSync({ 'records.txt': new TextEncoder().encode(line) }));
    }
    if (pathname.includes('GetAllMakes'))
      return Response.json({
        Results: ['AMERI-CAMP', 'IC', 'BLUEBIRD TRAILER', 'BLUEBIRD', 'BLUE BIRD BUS'].map(
          (Make_Name, Make_ID) => ({ Make_ID, Make_Name }),
        ),
      });
    if (pathname.includes('GetModels'))
      return Response.json({
        Results: [
          {
            Make_Name: alternate ? 'BLUEBIRD' : 'BLUE BIRD TRAILER',
            Model_Name: alternate ? 'X-5' : 'Trailer',
            Make_ID: 1,
            Model_ID: 2,
          },
        ],
      });
    if (pathname.includes('GetVehicleTypes'))
      return Response.json({
        Results: alternate ? [{ VehicleTypeId: 2, VehicleTypeName: 'Bus' }] : [],
      });
    if (pathname.includes('/products/'))
      return Response.json({ results: alternate ? [{ model: 'X-5' }] : [] });
    if (pathname.includes('/complaints/'))
      return Response.json({
        results: alternate ? [{ odiNumber: 456, summary: 'Seat belt' }] : [],
      });
    if (pathname.includes('/recalls/'))
      return Response.json({
        results: alternate
          ? []
          : [
              {
                NHTSACampaignNumber: '25V001000',
                Component: 'Brake',
                Manufacturer: 'Bus',
                ReportReceivedDate: '01/01/2025',
              },
            ],
      });
    if (pathname.includes('/VehicleId/'))
      return Response.json({ Results: [{ VehicleId: 123, OverallRating: '5' }] });
    if (pathname.includes('/model/'))
      return Response.json({ Results: alternate ? [{ VehicleId: 123 }] : [] });
    if (pathname.includes('/SafetyRatings/')) return Response.json({ Results: [{ Model: 'X-5' }] });
    if (pathname === '/vehicles/byYmmt') {
      if (searchParams.get('data') === 'none')
        return Response.json({
          results: alternate ? [{ vehicleId: 123, manufacturerCommunicationsCount: 1 }] : [],
        });
      if (searchParams.get('data') === 'manufacturercommunications')
        return Response.json({
          results: alternate
            ? [
                {
                  vehicleId: 123,
                  manufacturerCommunicationsCount: 1,
                  safetyIssues: {
                    manufacturerCommunications: [{ nhtsaIdNumber: 12345, summary: 'Repair' }],
                  },
                },
              ]
            : [],
        });
      return Response.json({
        results: alternate
          ? [{ ncapId: 123, safetyRatings: { crashTestRatings: [], recommendedFeatures: [] } }]
          : [],
      });
    }
    return new Response(null, { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());

it.each([
  ['Harley  Davidson', 'Harley-Davidson'],
  ['Mercedes - Benz', 'Mercedes Benz'],
  ['Blue-Bird', 'Blue Bird'],
])('tries one distinct spelling after an empty %s list', async (make, alternate) => {
  const read = vi.fn(async (_make: string) => []);
  await expect(lookupMake(make, new AbortController().signal, read)).resolves.toEqual({ rows: [] });
  expect(read.mock.calls.map(([name]) => name)).toEqual([make, alternate]);
});

it.each([1, 2])('propagates cancellation during spelling %i', async (stop) => {
  const caller = new AbortController();
  const read = vi.fn(async () => {
    if (read.mock.calls.length === stop) caller.abort();
    return [];
  });
  await expect(lookupMake('Blue Bird', caller.signal, read)).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(read).toHaveBeenCalledTimes(stop);
});

it.each([{}, { Count: 1, results: [] }])(
  'rejects an unreadable empty recall list %j without trying an alternate',
  async (body) => {
    const fetch = vi.fn(async () => Response.json(body));
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(searchRecalls, vehicle);
    expect(result.isError).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

/** The typed spelling answers empty. The alternate spelling fails. */
function failAlternate(fail: (signal: AbortSignal) => Response) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    if (pathname === '/investigations') return investigationList('PE22002');
    if (pathname.includes('FLAT_INV'))
      return new Response(
        zipSync({ 'i.txt': new TextEncoder().encode('PE22002\tOTHER\tX\t2020\tBRAKES\tABC') }),
      );
    if (url.includes('Blue-Bird')) return fail(init.signal!);
    return Response.json({ results: [], Results: [] });
  });
}

it.each([
  ['recalls', () => runToolContract(searchRecalls, vehicle)],
  ['complaints', () => runToolContract(searchComplaints, vehicle)],
  ['ncap', () => runToolContract(getSafetyRatings, vehicle)],
  ['bulletins', () => runToolContract(searchBulletins, vehicle)],
  ['vpic', () => runToolContract(lookupVehicles, { operation: 'models', make: vehicle.make })],
  [
    'vpic',
    () => runToolContract(lookupVehicles, { operation: 'vehicle_types', make: vehicle.make }),
  ],
] as const)(
  'keeps an empty %s answer and names the alternate spelling that could not be read',
  async (source, call) => {
    failAlternate(() => new Response(null, { status: 404 }));
    const result = await call();
    expect(result.isError).toBeFalsy();
    const unchecked = `${source}.make=Blue-Bird`;
    expect(result.structuredContent).toMatchObject({
      effectiveQuery: expect.not.stringContaining(unchecked),
      notice: expect.stringContaining(unchecked),
    });
    expect(readerText(result.content)).toContain(unchecked);
  },
);

it('keeps profile sections available when only the alternate spelling fails', async () => {
  failAlternate(() => new Response(null, { status: 404 }));
  const result = await runToolContract(getVehicleSafety, vehicle);
  expect(result.structuredContent).toMatchObject({
    sectionStatus: {
      safetyRatings: 'available',
      recalls: 'available',
      complaints: 'available',
    },
    recalls: [],
    warnings: [],
  });
  for (const source of ['ncap', 'recalls', 'complaints'])
    expect(result.structuredContent).toMatchObject({
      notice: expect.stringContaining(`${source}.make=Blue-Bird`),
    });
});

it('bounds the alternate spelling separately from the answer it follows', async ({
  onTestFinished,
}) => {
  const bound = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms) => (ms === 10_000 ? bound.signal : timeout(ms)));
  onTestFinished(() => {
    spy.mockRestore();
  });
  failAlternate((signal) => {
    bound.abort(new DOMException('expired', 'TimeoutError'));
    signal.throwIfAborted();
    return Response.json({ results: [] });
  });
  const result = await runToolContract(searchRecalls, vehicle);
  expect(result.structuredContent).toMatchObject({
    totalCount: 0,
    notice: expect.stringContaining('recalls.make=Blue-Bird'),
  });
});

it('names NHTSA when the budget for the whole call lapses', async ({ onTestFinished }) => {
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const spy = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms) => (ms === 45_000 ? deadline.signal : timeout(ms)));
  onTestFinished(() => {
    spy.mockRestore();
  });
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
    init.signal!.throwIfAborted();
  });
  const result = await runToolContract(searchRecalls, vehicle);
  expect(result.isError).toBe(true);
  expect(readerText(result.content)).toContain('NHTSA did not respond in time');
});

it('lists model names filed under either spelling and names the one it could not read', async () => {
  const names = new Map([
    ['Mercedes Benz', ['M CLASS', 'AMG CLK63']],
    ['Mercedes-Benz', ['C-CLASS', 'M CLASS']],
  ]);
  let broken = false;
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.includes('FLAT_')) return new Response(null, { status: 503 });
    if (!pathname.includes('/products/')) return Response.json({ results: [], Results: [] });
    const make = searchParams.get('make')!;
    if (broken && make === 'Mercedes-Benz') return new Response(null, { status: 404 });
    return Response.json({ results: names.get(make)!.map((model) => ({ model })) });
  });
  const args = { operation: 'dataset_models', make: 'Mercedes Benz', modelYear: 2008 } as const;
  const both = await runToolContract(lookupVehicles, args);
  expect(both.structuredContent).toMatchObject({
    datasetModels: [
      { modelName: 'AMG CLK63', listedBy: ['products'] },
      { modelName: 'C-CLASS', listedBy: ['products'] },
      { modelName: 'M CLASS', listedBy: ['products'] },
    ],
  });
  echo(both, 'dataset_models make=Mercedes Benz year=2008 products.make=Mercedes-Benz');
  broken = true;
  const partial = await runToolContract(lookupVehicles, args);
  expect(partial.structuredContent).toMatchObject({
    totalCount: 2,
    notice: expect.stringContaining('products.make=Mercedes-Benz'),
  });
});

it('preserves the first nonempty spelling through local filtering and paging', async () => {
  const result = await runToolContract(searchRecalls, {
    ...vehicle,
    dateRange: { before: '2020-01-01' },
  });
  expect(result.structuredContent).toMatchObject({
    totalCount: 0,
    notice: expect.stringContaining('date range'),
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.searchParams.get('make')).toBe('Blue Bird');
  const models = await runToolContract(lookupVehicles, {
    operation: 'models',
    make: vehicle.make,
    offset: 1,
  });
  expect(models.structuredContent).toMatchObject({ totalCount: 1, returned: 0 });
  expect(requests).toHaveLength(2);
});

it('uses whole make keys in addition to literal substring matches before paging', async () => {
  const ic = await runToolContract(lookupVehicles, { operation: 'makes', make: 'IC' });
  expect(ic.structuredContent).toMatchObject({ makes: [{ makeName: 'IC' }] });
  const result = await runToolContract(lookupVehicles, {
    operation: 'makes',
    make: vehicle.make,
    limit: 1,
  });
  expect(result.structuredContent).toMatchObject({
    totalCount: 2,
    makes: [{ makeName: 'BLUEBIRD' }],
  });
  expect(readerText(result.content)).toContain('BLUEBIRD');
});

it('recovers missing tags independently when VPIC originally returned only an unrelated partial match', async () => {
  const result = await runToolContract(lookupVehicles, {
    operation: 'dataset_models',
    make: vehicle.make,
    modelYear: 2020,
  });
  expect(result.structuredContent).toMatchObject({
    datasetModels: [{ modelName: 'X-5', listedBy: ['products', 'ncap', 'vpic', 'recalls'] }],
  });
  echo(
    result,
    'dataset_models make=Blue Bird year=2020 products.make=Blue-Bird vpic.make=Blue-Bird',
  );
});

it('recovers vehicle types and preserves the model separator across vehicle requests', async () => {
  const types = await runToolContract(lookupVehicles, {
    operation: 'vehicle_types',
    make: vehicle.make,
  });
  echo(types, 'vehicle_types make=Blue Bird vpic.make=Blue-Bird');
  const recalls = await runToolContract(searchRecalls, { ...vehicle, make: 'Blue‑Bird' });
  echo(recalls, 'Blue-Bird X-5 2020 recalls.make=Blue Bird');
  expect(readerText(recalls.content)).toContain('25V001000');
  const bulletins = await runToolContract(searchBulletins, { ...vehicle, query: 'Repair' });
  echo(bulletins, 'Blue Bird X-5 2020 query=Repair bulletins.make=Blue-Bird');
  expect(readerText(bulletins.content)).toContain('12345');
  for (const url of requests.filter((u) => u.searchParams.has('model')))
    expect(url.searchParams.get('model')).toBe('X-5');
});

it('shares complaint downloads by spelling and uses the matched NCAP make for supplemental details', async () => {
  const profile = await runToolContract(getVehicleSafety, vehicle);
  echo(profile, 'Blue Bird X-5 2020 ncap.make=Blue-Bird complaints.make=Blue-Bird');
  expect(profile.structuredContent).toMatchObject({
    recalls: [{ campaignNumber: '25V001000' }],
    complaintSummary: { totalCount: 1 },
    safetyRatings: [{ vehicleId: 123, recommendedFeatures: [] }],
  });
  const ratings = await runToolContract(getSafetyRatings, vehicle);
  echo(ratings, 'Blue Bird X-5 2020 ncap.make=Blue-Bird');
  expect(ratings.structuredContent).toMatchObject({
    ratings: [{ vehicleId: 123, recommendedFeatures: [] }],
  });
  const complaints = await runToolContract(searchComplaints, { ...vehicle, offset: 2 });
  echo(complaints, 'Blue Bird X-5 2020 complaints.make=Blue-Bird');
  expect(complaints.structuredContent).toMatchObject({ totalCount: 1, returned: 0 });
  expect(
    requests
      .filter((url) => url.pathname.includes('/complaints/'))
      .map((url) => url.searchParams.get('make')),
  ).toEqual(['Blue Bird', 'Blue-Bird']);
});
