/**
 * @fileoverview Exercise manufacturer communication queries through both response surfaces.
 * @module tests/mcp-server/tools/definitions/search-bulletins.tool
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as config from '@/config/server-config.js';
import { searchBulletins } from '@/mcp-server/tools/definitions/search-bulletins.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { firstText, readerText } from '../../../helpers/content.js';
import { hostile } from '../../../helpers/hostile.js';

const vehicle = { make: 'Honda', model: 'CR‑V', modelYear: 2019 };
const nhtsaId = 11037702;
const summary = hostile('# ', 'head gasket');
const row = {
  nhtsaIdNumber: nhtsaId,
  summary,
  manufacturerCommunicationNumber: 'A26-016',
  communicationDate: '2026-09-25T22:19:36Z',
  components: [{ name: 'ENGINE' }],
};
const fetch = vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();
const reply = (body: unknown) => fetch.mockResolvedValueOnce(Response.json(body));
const list = (rows: unknown[]) => {
  reply({ results: [{ vehicleId: 1, manufacturerCommunicationsCount: rows.length }] });
  reply({
    results: [
      {
        vehicleId: 1,
        manufacturerCommunicationsCount: rows.length,
        safetyIssues: { manufacturerCommunications: rows },
      },
    ],
  });
};
const single = (rows: unknown[]) => reply({ results: [{ manufacturerCommunications: rows }] });
beforeEach(() => {
  initNhtsaService();
  vi.stubGlobal('fetch', fetch.mockReset());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('filters by terms, component and inclusive dates before counting and paging', async () => {
  list([
    row,
    { ...row, nhtsaIdNumber: 2, communicationDate: null },
    { ...row, nhtsaIdNumber: 3, components: [] },
    { ...row, nhtsaIdNumber: 4, summary: null },
    { ...row, nhtsaIdNumber: 5, communicationDate: '2026-09-24' },
    { ...row, nhtsaIdNumber: 6 },
  ]);
  const result = await runToolContract(searchBulletins, {
    ...vehicle,
    component: 'gin',
    query: 'A26–016 “head gasket”',
    dateRange: { after: '2026-09-25', before: '2026-09-25' },
    offset: 1,
    limit: 1,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenNthCalledWith(
    1,
    expect.stringContaining(
      'model=CR-V&modelYear=2019&data=none&productDetail=all&max=50&offset=0',
    ),
    expect.anything(),
  );
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining(
      'model=CR-V&modelYear=2019&data=manufacturercommunications&productDetail=all&max=50&offset=0',
    ),
    expect.anything(),
  );
  expect(result.structuredContent).toMatchObject({
    bulletins: [{ nhtsaId: 6, date: '2026-09-25', components: ['ENGINE'], summary }],
    totalCount: 2,
    returned: 1,
    notice: expect.stringContaining('Excluded 1'),
  });
  const text = readerText(result.content);
  for (const s of [
    summary,
    'ENGINE',
    '2026-09-25',
    'A26-016',
    'Excluded 1',
    'coverage can lag',
    '1 of 2',
  ])
    expect(text).toContain(s);
});

it('unions equal-sized variant lists in first-seen order before filtering and paging', async () => {
  const variants = [[row], [row], [{ ...row, nhtsaIdNumber: 2 }], [{ ...row, nhtsaIdNumber: 3 }]];
  reply({
    results: variants.map((items, vehicleId) => ({
      vehicleId,
      manufacturerCommunicationsCount: items.length,
    })),
  });
  reply({
    results: variants.map((items, vehicleId) => ({
      vehicleId,
      manufacturerCommunicationsCount: items.length,
      safetyIssues: { manufacturerCommunications: items },
    })),
  });
  const result = await runToolContract(searchBulletins, {
    ...vehicle,
    query: '"head gasket"',
    offset: 1,
    limit: 1,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(result.structuredContent).toMatchObject({ totalCount: 3, bulletins: [{ nhtsaId: 2 }] });
  expect(readerText(result.content)).toContain('1 of 3');
});

it.each([false, true])(
  'reads beyond full pages despite misleading totals, stalled=%s',
  async (stalled) => {
    const discoveryPage = (start: number, count: number) => ({
      meta: { pagination: { total: count, nextUrl: null } },
      results: Array.from({ length: count }, (_, i) => ({
        vehicleId: start + i,
        manufacturerCommunicationsCount: 1,
      })),
    });
    let inFlight = 0;
    let maxInFlight = 0;
    let bulletinCalls = 0;
    const discoveryOffsets: number[] = [];
    fetch.mockImplementation(async (input: string) => {
      const { searchParams } = new URL(input);
      const data = searchParams.get('data');
      const offset = Number(searchParams.get('offset'));
      if (data === 'none') {
        discoveryOffsets.push(offset);
        if (offset === 0) return Response.json(discoveryPage(1, 50));
        if (offset === 50) return Response.json(discoveryPage(stalled ? 1 : 51, 50));
        return Response.json(discoveryPage(101, 1));
      }
      bulletinCalls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
      return Response.json({
        meta: { pagination: { total: 1, nextUrl: null } },
        results: [
          {
            vehicleId: offset + 1,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [{ nhtsaIdNumber: offset + 1 }] },
          },
        ],
      });
    });
    const result = await runToolContract(searchBulletins, { ...vehicle, offset: 100 });
    if (stalled) {
      expect(result.isError).toBe(true);
      expect(result.structuredContent).not.toHaveProperty('totalCount');
      expect(bulletinCalls).toBe(0);
    } else {
      expect(result.structuredContent).toMatchObject({
        totalCount: 101,
        bulletins: [{ nhtsaId: 101 }],
      });
      expect(readerText(result.content)).toContain('NHTSA 101');
      expect(discoveryOffsets).toEqual([0, 50, 100]);
      expect(bulletinCalls).toBe(101);
      expect(maxInFlight).toBeLessThanOrEqual(3);
    }
  },
);

it('preserves comma-bearing component names in both modes', async () => {
  const components = ['ENGINE AND ENGINE COOLING', 'FUEL SYSTEM, GASOLINE'];
  const record = { ...row, components: components.map((name) => ({ name })) };
  list([record]);
  single([record]);
  list([record]);
  for (const args of [vehicle, { nhtsaId }]) {
    const result = await runToolContract(searchBulletins, args);
    expect(result.structuredContent).toMatchObject({ bulletins: [{ components }] });
    expect(readerText(result.content)).toContain(
      'ENGINE AND ENGINE COOLING; FUEL SYSTEM, GASOLINE',
    );
  }
  const miss = await runToolContract(searchBulletins, {
    ...vehicle,
    component: 'COOLING, FUEL SYSTEM',
  });
  expect(miss.structuredContent).toMatchObject({ totalCount: 0 });
});

it('separates product types and manufacturers and keeps yearless products', async () => {
  const base = {
    productMake: 'Honda',
    productModel: 'Civic',
    type: 'Vehicle',
    manufacturer: 'Honda',
  };
  const products = [
    { ...base, productYear: '2023' },
    { ...base, productYear: '2022' },
    { ...base, productYear: '2022' },
    { ...base, manufacturer: 'Other', productYear: '9999' },
    { ...base, type: 'Part', productYear: 'ALL' },
    { productMake: 'Acura', productModel: 'Integra', productYear: '2024' },
  ];
  single([{ ...row, associatedProducts: products, associatedProductsCount: 6 }]);
  const result = await runToolContract(searchBulletins, { nhtsaId });
  expect(result.structuredContent).toMatchObject({
    bulletins: [
      {
        vehicles: [
          { make: 'Acura', model: 'Integra', years: ['2024'] },
          {
            make: 'Honda',
            model: 'Civic',
            manufacturer: 'Honda',
            type: 'Vehicle',
            years: ['2022', '2023'],
          },
          { manufacturer: 'Other', years: [] },
          { type: 'Part', years: ['ALL'] },
        ],
      },
    ],
  });
  expect(readerText(result.content)).toContain('2022, 2023');
  expect(readerText(result.content)).not.toContain('9999');
  single([{ ...row, associatedProducts: products, associatedProductsCount: 7 }]);
  const incomplete = await runToolContract(searchBulletins, { nhtsaId });
  expect(incomplete.structuredContent).not.toHaveProperty('bulletins.0.vehicles');
  expect(readerText(incomplete.content)).toContain('covered products is unavailable');
});

it('keeps coverage and clamp guidance and distinguishes an overshoot', async () => {
  const rows = Array.from({ length: 52 }, (_, i) => ({ nhtsaIdNumber: i + 1 }));
  list(rows);
  const page = await runToolContract(searchBulletins, { ...vehicle, limit: 51 });
  expect(page.structuredContent).toMatchObject({ totalCount: 52, returned: 50, limit: 50 });
  expect(readerText(page.content)).toContain('continue at offset=50');
  list(rows);
  const end = await runToolContract(searchBulletins, { ...vehicle, offset: 52 });
  expect(end.structuredContent).toMatchObject({ totalCount: 52, returned: 0, limit: 20 });
  expect(readerText(end.content)).toContain('smaller offset');
});

it.each([
  { discoveryCount: 1, count: 1, rows: [], failed: true },
  { discoveryCount: 2, count: 2, rows: [row], failed: true },
  { discoveryCount: 1, count: 0, rows: [row], failed: true },
  { discoveryCount: 0, count: 0, rows: [], failed: false },
  { discoveryCount: 1, count: 1, rows: [row], failed: false },
  { discoveryCount: null, count: null, rows: [row], failed: false },
])(
  'checks the source count before filtering and paging ($discoveryCount -> $count, $failed)',
  async ({ discoveryCount, count, rows, failed }) => {
    reply({
      results: [{ vehicleId: 1, manufacturerCommunicationsCount: discoveryCount }],
    });
    if (discoveryCount !== 0) {
      reply({
        results: [
          {
            vehicleId: 1,
            manufacturerCommunicationsCount: count,
            safetyIssues: { manufacturerCommunications: rows },
          },
        ],
      });
    }
    const result = await runToolContract(searchBulletins, { ...vehicle, query: 'zzznomatch' });
    if (failed) {
      expect(result.isError).toBe(true);
      expect(readerText(result.content)).toMatch(/incomplete|unreadable/i);
      expect(result.structuredContent).not.toHaveProperty('totalCount');
    } else {
      expect(result.structuredContent).toMatchObject({ totalCount: 0, bulletins: [] });
      expect(readerText(result.content)).toContain(
        rows.length ? 'match these filters' : 'No bulletins found',
      );
      if (discoveryCount === 0) expect(fetch).toHaveBeenCalledTimes(1);
    }
  },
);
it('distinguishes no vehicles, no matching words and absent detail', async () => {
  reply({ results: [] });
  expect(readerText((await runToolContract(searchBulletins, vehicle)).content)).toContain(
    'dataset_models',
  );
  list([row]);
  expect(
    readerText((await runToolContract(searchBulletins, { ...vehicle, query: '""' })).content),
  ).toContain('Supply words');
  single([]);
  expect(readerText((await runToolContract(searchBulletins, { nhtsaId })).content)).toContain(
    'Check the NHTSA ID',
  );
});
it('returns every product and the linked document, preserving different posting and communication dates', async () => {
  const url = 'https://static.nhtsa.gov/a.pdf';
  const products = Array.from({ length: 246 }, (_, i) => ({
    productModel: 'CR-V',
    productYear: String(i + 1900),
  }));
  single([
    {
      ...row,
      associatedProducts: products,
      associatedDocuments: [{ summary: 'Bulletin', url, loadDate: '2026-10-02T11:00:00Z' }],
    },
  ]);
  const result = await runToolContract(searchBulletins, { nhtsaId });
  expect(result.structuredContent).toMatchObject({
    bulletins: [
      { date: '2026-09-25', documents: [{ title: 'Bulletin', url, postedDate: '2026-10-02' }] },
    ],
  });
  expect(result.structuredContent).toHaveProperty('bulletins.0.vehicles', [
    { model: 'CR-V', years: products.map((product) => product.productYear) },
  ]);
  expect(firstText(result.content)).toContain(url);
  expect(readerText(result.content)).toContain('2145 · CR-V');
});
it('distinguishes confirmed empty product and document lists from unavailable lists', async () => {
  single([
    {
      ...row,
      associatedProducts: [],
      associatedProductsCount: 0,
      associatedDocuments: [],
      associatedDocumentsCount: 0,
    },
  ]);
  const result = await runToolContract(searchBulletins, { nhtsaId });
  expect(result.structuredContent).toMatchObject({ bulletins: [{ vehicles: [], documents: [] }] });
  expect(readerText(result.content)).toContain('Covered products: None listed.');
  expect(readerText(result.content)).toContain('Documents: None listed.');
  expect(readerText(result.content)).not.toContain('unavailable');
});
it('keeps an unnamed product distinct from a confirmed empty list', async () => {
  single([{ ...row, associatedProducts: [{}], associatedProductsCount: 1 }]);
  const result = await runToolContract(searchBulletins, { nhtsaId });
  expect(result.structuredContent).toHaveProperty('bulletins.0.vehicles.length', 1);
  expect(readerText(result.content)).toContain('Covered products:\nNot available');
});
it('discloses unknown detail lists and rejects an unusable envelope', async () => {
  single([row]);
  const result = await runToolContract(searchBulletins, { nhtsaId });
  expect(result.structuredContent).not.toHaveProperty('bulletins.0.vehicles');
  expect(readerText(result.content)).not.toContain('Covered products: None listed.');
  expect(readerText(result.content)).toContain('document list is unavailable');
  reply({ results: [{}] });
  expect((await runToolContract(searchBulletins, vehicle)).isError).toBe(true);
  reply({ results: [{ vehicleId: 1, manufacturerCommunicationsCount: 1 }] });
  reply({ results: [{}] });
  expect((await runToolContract(searchBulletins, vehicle)).isError).toBe(true);
});
it.each([
  [{ nhtsaId, offset: 0 }, 'mode_conflict', 'Send nhtsaId alone'],
  [{ make: 'Honda' }, 'missing_vehicle', 'Supply make'],
  [{ ...vehicle, dateRange: { after: 'bad' } }, 'invalid_date', 'calendar-valid'],
  [
    { ...vehicle, dateRange: { after: '2024-01-02', before: '2024-01-01' } },
    'inverted_date_range',
    'Set after',
  ],
  [{ ...vehicle, limit: 51 }, 'limit_too_large', 'limit of 50'],
] as const)('rejects %j with recovery before fetching', async (args, reason, hint) => {
  vi.spyOn(config, 'getServerConfig').mockReturnValue({
    ...config.getServerConfig(),
    clampLimits: false,
  });
  const result = await runToolContract(searchBulletins, args);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.stringContaining(hint) } } },
  });
  expect(readerText(result.content)).toContain(hint);
  expect(fetch).not.toHaveBeenCalled();
});

it('discovers high-volume variants with data=none and fetches via max=1 at concurrency <= 3 in offset order', async () => {
  const truck = { make: 'GMC', model: 'Sierra 1500', modelYear: 2014 };
  const variantIds = [8541, 8542, 8543, 8544, 8545, 8546];
  const perVariantCount = 400; // 6 * 400 = 2,400 > 2,000 single-batch ceiling
  const makeRecords = (offset: number) =>
    Array.from({ length: perVariantCount }, (_, i) => ({
      nhtsaIdNumber: i === 0 ? 900_000 + offset : 100_000 + i,
      manufacturerCommunicationNumber: `PIT${offset}-${i}`,
      communicationDate: '2026-09-25T23:00:21Z',
      components: [{ name: 'UNKNOWN OR OTHER' }],
      summary: `Bulletin ${offset}-${i}`,
    }));

  let inFlight = 0;
  let maxInFlight = 0;
  const pending = new Map<number, PromiseWithResolvers<Response>>();

  fetch.mockImplementation(async (input: string) => {
    const { searchParams } = new URL(input);
    const data = searchParams.get('data');
    const max = Number(searchParams.get('max'));
    const offset = Number(searchParams.get('offset'));
    if (data === 'none') {
      return Response.json({
        meta: { status: 200 },
        results: variantIds.map((vehicleId) => ({
          vehicleId,
          manufacturerCommunicationsCount: perVariantCount,
        })),
      });
    }
    if (max > 1) {
      return Response.json({ message: 'Endpoint request timed out' }, { status: 504 });
    }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const deferred = Promise.withResolvers<Response>();
    pending.set(offset, deferred);
    // Resolve waves out of order (highest offset in each wave of 3 finishes first).
    if (pending.size === 3 || offset === variantIds.length - 1) {
      for (const idx of [...pending.keys()].sort((a, b) => b - a)) {
        const resolver = pending.get(idx)!;
        pending.delete(idx);
        queueMicrotask(() => {
          inFlight--;
          resolver.resolve(
            Response.json({
              meta: { status: 200 },
              results: [
                {
                  vehicleId: variantIds[idx],
                  manufacturerCommunicationsCount: perVariantCount,
                  safetyIssues: { manufacturerCommunications: makeRecords(idx) },
                },
              ],
            }),
          );
        });
      }
    }
    return deferred.promise;
  });

  const result = await runToolContract(searchBulletins, { ...truck, limit: 10 });
  expect(result.isError).not.toBe(true);
  expect(maxInFlight).toBe(3);
  expect(fetch).toHaveBeenCalledTimes(1 + variantIds.length);
  // Offset 0 unique (900000), then shared 100001..100399, then offset 1..5 uniques (900001..900005).
  expect(result.structuredContent).toMatchObject({
    totalCount: perVariantCount + variantIds.length - 1,
    returned: 10,
  });
  expect(
    (result.structuredContent as { bulletins: Array<{ nhtsaId: number }> }).bulletins
      .slice(0, 2)
      .map((b) => b.nhtsaId),
  ).toEqual([900_000, 100_001]);
  expect(readerText(result.content)).toContain('NHTSA 900000');

  // Verify tail order preserves offset order 1..5 despite reversed resolution.
  const tail = await runToolContract(searchBulletins, {
    ...truck,
    offset: perVariantCount,
    limit: 5,
  });
  expect(
    (tail.structuredContent as { bulletins: Array<{ nhtsaId: number }> }).bulletins.map(
      (b) => b.nhtsaId,
    ),
  ).toEqual([900_001, 900_002, 900_003, 900_004, 900_005]);
  expect(readerText(tail.content)).toContain('NHTSA 900005');
});

it('fetches typical multi-variant vehicles like 2021 Kia Sorento in two requests and preserves warranty extension matches', async () => {
  const sorento = { make: 'Kia', model: 'Sorento', modelYear: 2021 };
  const compressorBulletin = {
    nhtsaIdNumber: 11036628,
    manufacturerCommunicationNumber: 'TSB_CLI049_R2',
    communicationDate: '2026-08-28T04:09:34Z',
    components: [
      { id: 374, name: 'ELECTRICAL SYSTEM' },
      { id: 551, name: 'VISIBILITY/WIPER' },
    ],
    summary: 'TECHNICAL SERVICE BULLETIN: PARTIAL REPAIR – ELECTRICAL A/C COMPRESSOR',
  };
  const warrantyExtension = {
    nhtsaIdNumber: 11030386,
    manufacturerCommunicationNumber: 'WTY042_OWNR',
    communicationDate: '2026-03-26T08:36:28Z',
    components: [{ id: 374, name: 'ELECTRICAL SYSTEM' }],
    summary:
      'WARRANTY EXTENSION CAMPAIGN: OWNER NOTIFICATION (WTY042) - This warranty extension is to address a horn sound malfunction condition.',
  };
  const extraBulletins = Array.from({ length: 103 }, (_, i) => ({
    nhtsaIdNumber: 11030000 + i,
    manufacturerCommunicationNumber: `TSB-${i}`,
    communicationDate: '2025-05-01T00:00:00Z',
    components: [{ name: 'ELECTRICAL SYSTEM' }],
    summary: i < 5 ? `Warranty extension notice ${i}` : `General service bulletin ${i}`,
  }));
  const full105 = [compressorBulletin, warrantyExtension, ...extraBulletins];
  const discovery = {
    meta: { status: 200 },
    results: [
      { vehicleId: 12749, manufacturerCommunicationsCount: 1 },
      { vehicleId: 12752, manufacturerCommunicationsCount: 1 },
      { vehicleId: 13300, manufacturerCommunicationsCount: 105 },
      { vehicleId: 13348, manufacturerCommunicationsCount: 105 },
    ],
  };
  const max50 = {
    meta: { status: 200 },
    results: [
      {
        vehicleId: 12749,
        manufacturerCommunicationsCount: 1,
        safetyIssues: { manufacturerCommunications: [compressorBulletin] },
      },
      {
        vehicleId: 12752,
        manufacturerCommunicationsCount: 1,
        safetyIssues: { manufacturerCommunications: [compressorBulletin] },
      },
      {
        vehicleId: 13300,
        manufacturerCommunicationsCount: 105,
        safetyIssues: { manufacturerCommunications: full105 },
      },
      {
        vehicleId: 13348,
        manufacturerCommunicationsCount: 105,
        safetyIssues: { manufacturerCommunications: full105 },
      },
    ],
  };

  reply(discovery);
  reply(max50);
  const all = await runToolContract(searchBulletins, { ...sorento, limit: 2 });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(all.structuredContent).toMatchObject({
    totalCount: 105,
    returned: 2,
    bulletins: [{ nhtsaId: 11036628 }, { nhtsaId: 11030386 }],
  });
  expect(readerText(all.content)).toContain('2 of 105');

  reply(discovery);
  reply(max50);
  const filtered = await runToolContract(searchBulletins, {
    ...sorento,
    query: '"warranty extension"',
  });
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(filtered.structuredContent).toMatchObject({
    totalCount: 6,
    returned: 6,
    bulletins: expect.arrayContaining([
      expect.objectContaining({ nhtsaId: 11030386, bulletinNumber: 'WTY042_OWNR' }),
    ]),
  });
  expect(readerText(filtered.content)).toContain('NHTSA 11030386');
  expect(readerText(filtered.content)).toContain('6 of 6');
});

it('returns empty in one data=none request when every discovered variant has zero bulletins', async () => {
  reply({
    results: [
      { vehicleId: 101, manufacturerCommunicationsCount: 0 },
      { vehicleId: 102, manufacturerCommunicationsCount: 0 },
      { vehicleId: 103, manufacturerCommunicationsCount: 0 },
    ],
  });

  const result = await runToolContract(searchBulletins, vehicle);
  expect(result.isError).not.toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('data=none'), expect.anything());
  expect(result.structuredContent).toMatchObject({
    bulletins: [],
    totalCount: 0,
    returned: 0,
    notice: expect.stringContaining('No bulletins found'),
  });
  expect(readerText(result.content)).toContain('No bulletins found');
});

it('fails immediately when a full data=none discovery page omits every vehicleId', async () => {
  reply({
    results: Array.from({ length: 50 }, () => ({
      vehicleId: null,
      manufacturerCommunicationsCount: 1,
    })),
  });

  const result = await runToolContract(searchBulletins, vehicle);
  expect(result.isError).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(readerText(result.content)).toContain('omitted the variant IDs');
});

it('switches from single max=50 batch at 2,000 bulletins to max=1 at 2,001 and skips confirmed zero-count variants', async () => {
  const makeItems = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ nhtsaIdNumber: start + i }));

  // Boundary: sum === 2,000 uses single max=50 request (2 total requests).
  const atCap = [500, 500, 500, 500];
  reply({
    results: atCap.map((count, i) => ({
      vehicleId: 200 + i,
      manufacturerCommunicationsCount: count,
    })),
  });
  reply({
    results: atCap.map((count, i) => ({
      vehicleId: 200 + i,
      manufacturerCommunicationsCount: count,
      safetyIssues: { manufacturerCommunications: makeItems(1 + i * 1000, count) },
    })),
  });
  const capResult = await runToolContract(searchBulletins, { ...vehicle, limit: 1 });
  expect(capResult.structuredContent).toMatchObject({ totalCount: 2000, returned: 1 });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenNthCalledWith(
    2,
    expect.stringContaining('data=manufacturercommunications&productDetail=all&max=50&offset=0'),
    expect.anything(),
  );

  // Boundary: sum === 2,001 switches to per-variant max=1 fetches (5 total requests).
  fetch.mockReset();
  const overCap = [500, 500, 500, 501];
  const requestedOffsets: number[] = [];
  fetch.mockImplementation(async (input: string) => {
    const { searchParams } = new URL(input);
    const offset = Number(searchParams.get('offset'));
    if (searchParams.get('data') === 'none') {
      return Response.json({
        results: overCap.map((count, i) => ({
          vehicleId: 300 + i,
          manufacturerCommunicationsCount: count,
        })),
      });
    }
    expect(searchParams.get('max')).toBe('1');
    requestedOffsets.push(offset);
    return Response.json({
      results: [
        {
          vehicleId: 300 + offset,
          manufacturerCommunicationsCount: overCap[offset],
          safetyIssues: {
            manufacturerCommunications: makeItems(1 + offset * 1000, overCap[offset]!),
          },
        },
      ],
    });
  });
  const overCapResult = await runToolContract(searchBulletins, { ...vehicle, limit: 1 });
  expect(overCapResult.structuredContent).toMatchObject({ totalCount: 2001, returned: 1 });
  expect(requestedOffsets.sort((a, b) => a - b)).toEqual([0, 1, 2, 3]);

  // Confirmed 0-count variants are skipped in both >2,000 and null-count per-variant fetches.
  fetch.mockReset();
  const sparseCounts: Array<number | null> = [0, 700, 0, 700, 700];
  const fetchedSparse: number[] = [];
  fetch.mockImplementation(async (input: string) => {
    const { searchParams } = new URL(input);
    const offset = Number(searchParams.get('offset'));
    if (searchParams.get('data') === 'none') {
      return Response.json({
        results: sparseCounts.map((count, i) => ({
          vehicleId: 400 + i,
          manufacturerCommunicationsCount: count,
        })),
      });
    }
    fetchedSparse.push(offset);
    return Response.json({
      results: [
        {
          vehicleId: 400 + offset,
          manufacturerCommunicationsCount: 700,
          safetyIssues: { manufacturerCommunications: makeItems(1 + offset * 1000, 700) },
        },
      ],
    });
  });
  const skippedZero = await runToolContract(searchBulletins, { ...vehicle, limit: 1 });
  expect(skippedZero.structuredContent).toMatchObject({ totalCount: 2100, returned: 1 });
  expect(fetchedSparse.sort((a, b) => a - b)).toEqual([1, 3, 4]);

  // Null count alongside 0-count variants fetches only the unknown-count offset via max=1.
  fetch.mockReset();
  const nullCounts: Array<number | null> = [0, null, 0];
  const fetchedNull: number[] = [];
  fetch.mockImplementation(async (input: string) => {
    const { searchParams } = new URL(input);
    const offset = Number(searchParams.get('offset'));
    if (searchParams.get('data') === 'none') {
      return Response.json({
        results: nullCounts.map((count, i) => ({
          vehicleId: 500 + i,
          manufacturerCommunicationsCount: count,
        })),
      });
    }
    expect(searchParams.get('max')).toBe('1');
    fetchedNull.push(offset);
    return Response.json({
      results: [
        {
          vehicleId: 500 + offset,
          manufacturerCommunicationsCount: null,
          safetyIssues: { manufacturerCommunications: [row] },
        },
      ],
    });
  });
  const nullResult = await runToolContract(searchBulletins, { ...vehicle, limit: 5 });
  expect(nullResult.structuredContent).toMatchObject({
    totalCount: 1,
    bulletins: [{ nhtsaId }],
  });
  expect(fetchedNull).toEqual([1]);
});

it.each([
  {
    name: 'single-batch missing variant row',
    discovery: [
      { vehicleId: 10, manufacturerCommunicationsCount: 1 },
      { vehicleId: 11, manufacturerCommunicationsCount: 1 },
    ],
    responses: [
      {
        results: [
          {
            vehicleId: 10,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
    ],
    pattern: /incomplete/i,
  },
  {
    name: 'single-batch vehicleId drift',
    discovery: [{ vehicleId: 10, manufacturerCommunicationsCount: 1 }],
    responses: [
      {
        results: [
          {
            vehicleId: 99,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
    ],
    pattern: /changed/i,
  },
  {
    name: 'single-batch count dropped when response omits count',
    discovery: [{ vehicleId: 10, manufacturerCommunicationsCount: 2 }],
    responses: [
      {
        results: [
          {
            vehicleId: 10,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
    ],
    pattern: /incomplete/i,
  },
  {
    name: 'per-variant empty response row',
    discovery: [
      { vehicleId: 10, manufacturerCommunicationsCount: null },
      { vehicleId: 11, manufacturerCommunicationsCount: 1 },
    ],
    responses: [
      { results: [] },
      {
        results: [
          {
            vehicleId: 11,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
    ],
    pattern: /incomplete/i,
  },
  {
    name: 'per-variant extra rows in max=1 response',
    discovery: [{ vehicleId: 10, manufacturerCommunicationsCount: null }],
    responses: [
      {
        results: [
          {
            vehicleId: 10,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [row] },
          },
          {
            vehicleId: 11,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
    ],
    pattern: /incomplete/i,
  },
  {
    name: 'per-variant vehicleId drift',
    discovery: [{ vehicleId: 10, manufacturerCommunicationsCount: null }],
    responses: [
      {
        results: [
          {
            vehicleId: 99,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
    ],
    pattern: /changed/i,
  },
  {
    name: 'per-variant omitted vehicleId when discovery supplied one',
    discovery: [{ vehicleId: 10, manufacturerCommunicationsCount: null }],
    responses: [
      {
        results: [
          {
            vehicleId: null,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
    ],
    pattern: /changed/i,
  },
  {
    name: 'per-variant duplicate vehicleId across offsets when discovery omitted IDs',
    discovery: [
      { vehicleId: null, manufacturerCommunicationsCount: null },
      { vehicleId: null, manufacturerCommunicationsCount: null },
    ],
    responses: [
      {
        results: [
          {
            vehicleId: 77,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
      {
        results: [
          {
            vehicleId: 77,
            manufacturerCommunicationsCount: 1,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
    ],
    pattern: /repeated/i,
  },
  {
    name: 'per-variant manufacturerCommunicationsCount mismatch',
    discovery: [{ vehicleId: 10, manufacturerCommunicationsCount: null }],
    responses: [
      {
        results: [
          {
            vehicleId: 10,
            manufacturerCommunicationsCount: 2,
            safetyIssues: { manufacturerCommunications: [row] },
          },
        ],
      },
    ],
    pattern: /incomplete/i,
  },
])('rejects $name', async ({ discovery, responses, pattern }) => {
  fetch.mockImplementation(async (input: string) => {
    const { searchParams } = new URL(input);
    if (searchParams.get('data') === 'none') return Response.json({ results: discovery });
    const offset = Number(searchParams.get('offset'));
    return Response.json(responses[offset] ?? responses[0]);
  });

  const result = await runToolContract(searchBulletins, vehicle);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).not.toHaveProperty('totalCount');
  expect(readerText(result.content)).toMatch(pattern);
});

it('aborts in-flight and queued variant requests on variant error, caller cancel, and deadline timeout', async ({
  onTestFinished,
}) => {
  const discovery = Array.from({ length: 6 }, (_, i) => ({
    vehicleId: 8541 + i,
    manufacturerCommunicationsCount: 400,
  }));

  // 1. Variant failure on offset 1 aborts sibling in-flight fetches (0, 2) and never starts 3..5.
  const startedOnError: number[] = [];
  const signalsOnError: AbortSignal[] = [];
  fetch.mockImplementation(async (input: string, init?: RequestInit) => {
    const { searchParams } = new URL(input);
    if (searchParams.get('data') === 'none') return Response.json({ results: discovery });
    const offset = Number(searchParams.get('offset'));
    startedOnError.push(offset);
    if (offset === 1) {
      // Wait a tick so offsets 0 and 2 are both in flight, then fail with drift.
      await Promise.resolve();
      return Response.json({
        results: [
          {
            vehicleId: 9999,
            manufacturerCommunicationsCount: 400,
            safetyIssues: { manufacturerCommunications: [] },
          },
        ],
      });
    }
    signalsOnError.push(init!.signal!);
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    });
  });

  const errResult = await runToolContract(searchBulletins, vehicle);
  expect(errResult.isError).toBe(true);
  expect(readerText(errResult.content)).toContain('changed');
  expect(startedOnError.sort((a, b) => a - b)).toEqual([0, 1, 2]);
  expect(signalsOnError).toHaveLength(2);
  expect(signalsOnError.every((sig) => sig.aborted)).toBe(true);

  // 2. Caller cancellation aborts all 3 in-flight fetches and never starts offsets 3..5.
  fetch.mockReset();
  const caller = new AbortController();
  const startedOnCancel: number[] = [];
  const signalsOnCancel: AbortSignal[] = [];
  fetch.mockImplementation(async (input: string, init?: RequestInit) => {
    const { searchParams } = new URL(input);
    if (searchParams.get('data') === 'none') return Response.json({ results: discovery });
    const offset = Number(searchParams.get('offset'));
    startedOnCancel.push(offset);
    signalsOnCancel.push(init!.signal!);
    if (signalsOnCancel.length === 3) queueMicrotask(() => caller.abort());
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    });
  });

  const cancelResult = await runToolContract(searchBulletins, vehicle, {
    context: { signal: caller.signal },
  });
  expect(cancelResult.isError).toBe(true);
  expect(startedOnCancel.sort((a, b) => a - b)).toEqual([0, 1, 2]);
  expect(signalsOnCancel).toHaveLength(3);
  expect(signalsOnCancel.every((sig) => sig.aborted)).toBe(true);

  // 3. 45-second deadline aborts all 3 in-flight fetches and returns a timeout error.
  fetch.mockReset();
  const deadline = new AbortController();
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeoutSpy = vi
    .spyOn(AbortSignal, 'timeout')
    .mockImplementation((ms) => (ms === 45_000 ? deadline.signal : realTimeout(ms)));
  onTestFinished(() => {
    timeoutSpy.mockRestore();
  });

  const startedOnTimeout: number[] = [];
  const signalsOnTimeout: AbortSignal[] = [];
  fetch.mockImplementation(async (input: string, init?: RequestInit) => {
    const { searchParams } = new URL(input);
    if (searchParams.get('data') === 'none') return Response.json({ results: discovery });
    const offset = Number(searchParams.get('offset'));
    startedOnTimeout.push(offset);
    signalsOnTimeout.push(init!.signal!);
    if (signalsOnTimeout.length === 3) {
      queueMicrotask(() => deadline.abort(new DOMException('timed out', 'TimeoutError')));
    }
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    });
  });

  const timeoutResult = await runToolContract(searchBulletins, vehicle);
  expect(timeoutResult.isError).toBe(true);
  expect(readerText(timeoutResult.content)).toMatch(/timed out/i);
  expect(startedOnTimeout.sort((a, b) => a - b)).toEqual([0, 1, 2]);
  expect(signalsOnTimeout).toHaveLength(3);
  expect(signalsOnTimeout.every((sig) => sig.aborted)).toBe(true);
});

it('preserves sparse bulletin records with omitted optional fields across both surfaces', async () => {
  list([{ nhtsaIdNumber: 5550001 }]);
  const result = await runToolContract(searchBulletins, vehicle);
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    totalCount: 1,
    returned: 1,
    bulletins: [{ nhtsaId: 5550001 }],
  });
  const bulletin = (
    result.structuredContent as {
      bulletins: Array<{
        bulletinNumber?: unknown;
        components?: unknown;
        date?: unknown;
        summary?: unknown;
      }>;
    }
  ).bulletins[0];
  expect(bulletin?.bulletinNumber).toBeUndefined();
  expect(bulletin?.date).toBeUndefined();
  expect(bulletin?.summary).toBeUndefined();
  expect(bulletin?.components).toBeUndefined();
  const text = readerText(result.content);
  expect(text).toContain('NHTSA 5550001');
  expect(text).toContain('Not available');
});
