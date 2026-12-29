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
const fetch = vi.fn<() => Promise<Response>>();
const reply = (body: unknown) => fetch.mockResolvedValueOnce(Response.json(body));
const list = (rows: unknown[]) =>
  reply({ results: [{ safetyIssues: { manufacturerCommunications: rows } }] });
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
  expect(fetch).toHaveBeenCalledWith(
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
      safetyIssues: { manufacturerCommunications: items },
    })),
  });
  const result = await runToolContract(searchBulletins, {
    ...vehicle,
    query: '"head gasket"',
    offset: 1,
    limit: 1,
  });
  expect(result.structuredContent).toMatchObject({ totalCount: 3, bulletins: [{ nhtsaId: 2 }] });
  expect(readerText(result.content)).toContain('1 of 3');
});

it.each([false, true])(
  'reads beyond full pages despite misleading totals, stalled=%s',
  async (stalled) => {
    const page = (start: number, count: number) => ({
      meta: { pagination: { total: count, nextUrl: null } },
      results: Array.from({ length: count }, (_, i) => ({
        vehicleId: start + i,
        safetyIssues: { manufacturerCommunications: [{ nhtsaIdNumber: start + i }] },
      })),
    });
    reply(page(1, 50));
    reply(page(stalled ? 1 : 51, 50));
    if (!stalled) reply(page(101, 1));
    const result = await runToolContract(searchBulletins, { ...vehicle, offset: 100 });
    if (stalled) {
      expect(result.isError).toBe(true);
      expect(result.structuredContent).not.toHaveProperty('totalCount');
    } else {
      expect(result.structuredContent).toMatchObject({
        totalCount: 101,
        bulletins: [{ nhtsaId: 101 }],
      });
      expect(readerText(result.content)).toContain('NHTSA 101');
      expect(fetch).toHaveBeenLastCalledWith(
        expect.stringContaining('offset=100'),
        expect.anything(),
      );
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
  { count: 1, rows: [], failed: true },
  { count: 2, rows: [row], failed: true },
  { count: 0, rows: [row], failed: true },
  { count: 0, rows: [], failed: false },
  { count: 1, rows: [row], failed: false },
  { count: null, rows: [row], failed: false },
])(
  'checks the source count before filtering and paging ($count, $failed)',
  async ({ count, rows, failed }) => {
    reply({
      results: [
        {
          manufacturerCommunicationsCount: count,
          safetyIssues: { manufacturerCommunications: rows },
        },
      ],
    });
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
