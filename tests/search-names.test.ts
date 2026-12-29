/**
 * @fileoverview Exercise the real bulk parsers, query matching and model-name joins.
 * @module tests/search-names
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lookupVehicles } from '@/mcp-server/tools/definitions/lookup-vehicles.tool.js';
import { searchInvestigations } from '@/mcp-server/tools/definitions/search-investigations.tool.js';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from './helpers/content.js';
import { investigationList } from './helpers/investigation-list.js';

const archive = (data: string) =>
  new Response(zipSync({ 'records.txt': new TextEncoder().encode(data) }));
const api = vi.fn(async (url: string) => {
  const path = new URL(url).pathname;
  if (path === '/investigations') return investigationList('EA22002', 'PE23001');
  if (path.includes('FLAT_INV'))
    return archive(
      [
        'EA22002\tMERCEDES BENZ\tA‑CLASS\t2021\tAIR\u00a0BAGS\tAuto\t20220401\t\t\tDriver’s seat\tRear air bag failed',
        'EA22002\tMERCEDES BENZ\tA‑CLASS\t2018\tAIR BAGS\tAuto',
        'EA22002\tMERCEDES BENZ\tA‑CLASS\t2018\tSEAT\tAuto',
        'EA22002\tMERCEDES BENZ\tB\t9999\tSEAT\tAuto',
        'EA22002\tABC\tB\t2011\tSEAT\tAuto',
        'EA22002\tABC\t\t2014\tSEAT\tAuto',
        'EA22002\t\tY\t9999\tSEAT\tAuto',
        'PE23001\tOTHER\tY\t2022\tBRAKES\tAuto\t20230101\t\t\tAir pump\tbag',
      ].join('\n'),
    );
  if (path.includes('FLAT_RCL'))
    return archive(
      [
        '1\t25V001000\tBLUE BIRD\tX‑5\t2020\t\tBRAKES\tBus\t\t\t\t1\t\t\t\t20251101\t\t\t\tBrake noise',
        '2\t25V002000\tBLUEBIRD\tX-5\t2020\t\tBRAKES\tBus\t\t\t\t1\t\t\t\t20251002\t\t\t\tPedal',
        '3\t25V003000\tBLUE-BIRD\tX5\t2021\t\tBRAKES\tBus\t\t\t\t1\t\t\t\t20251003\t\t\t\tBrake light',
      ].join('\n'),
    );
  if (path.includes('products/')) return Response.json({ results: [{ model: 'X-5' }] });
  if (path.includes('SafetyRatings/')) return Response.json({ Results: [{ Model: 'X–5' }] });
  if (path.includes('GetAllMakes'))
    return Response.json({ Results: [{ Make_ID: 12, Make_Name: 'Hug’s Marine' }] });
  return Response.json({ Results: [] });
});

beforeEach(() => {
  initNhtsaService();
  api.mockClear();
  vi.stubGlobal('fetch', api);
});
afterEach(() => vi.unstubAllGlobals());

it('matches bulk makes as whole names, preserving significant model delimiters and years', async () => {
  const args = { make: 'blue‑bird', model: 'x-5' };
  const result = await runToolContract(searchRecalls, args);
  expect(result.structuredContent).toMatchObject({
    totalCount: 2,
    recalls: [{ campaignNumber: '25V001000' }, { campaignNumber: '25V002000' }],
  });
  expect(readerText(result.content)).toContain('25V001000');
  const names = await runToolContract(lookupVehicles, {
    operation: 'dataset_models',
    make: 'blue bird',
    modelYear: 2020,
  });
  expect(names.structuredContent).toMatchObject({
    totalCount: 1,
    datasetModels: [{ modelName: 'X-5', listedBy: ['products', 'ncap', 'recalls'] }],
  });
  expect(readerText(names.content)).toContain('X-5');
});

it('folds quotes in local comparisons only and retains source names', async () => {
  const result = await runToolContract(lookupVehicles, { operation: 'makes', make: "hug's" });
  expect(result.structuredContent).toMatchObject({ makes: [{ makeName: 'Hug’s Marine' }] });
  expect(readerText(result.content)).toContain('Hug’s Marine');
  await runToolContract(lookupVehicles, { operation: 'models', make: 'Hug’s\u00a0Marine' });
  expect(decodeURIComponent(api.mock.calls[1]![0])).toContain('Hug’s Marine');
  expect(decodeURIComponent(api.mock.calls[2]![0])).toContain('Hug’s-Marine');
  expect(api).toHaveBeenCalledTimes(3);
});

it('combines phrases, fields, associations and component filters even without summary output', async () => {
  const result = await runToolContract(searchInvestigations, {
    query: '“air\u00a0bag” driver’s EA22',
    make: 'MERCEDES-BENZ',
    model: 'A-Class',
    component: 'air bags',
    modelYear: 2018,
  });
  expect(result.structuredContent).toMatchObject({
    totalCount: 1,
    investigations: [{ nhtsaId: 'EA22002' }],
  });
  expect(result.structuredContent).not.toHaveProperty('investigations.0.vehicles');
  expect(result.structuredContent).not.toHaveProperty('investigations.0.summary');
  expect(readerText(result.content)).toContain('EA22002');
  expect(readerText(result.content)).toContain('"air bag"');
  const anyOrder = await runToolContract(searchInvestigations, {
    query: 'bag air',
    includeSummary: true,
  });
  expect(anyOrder.structuredContent).toMatchObject({ totalCount: 2 });
  expect(anyOrder.structuredContent).not.toHaveProperty('investigations.0.vehicles');
  const phrase = await runToolContract(searchInvestigations, { query: '"air bag"' });
  expect(phrase.structuredContent).toMatchObject({ totalCount: 1 });
});

it.each([
  ['“”', /supply.*word/i],
  ['no matches', /fewer terms/i],
] as const)('guides an empty query %s', async (query, hint) => {
  const result = await runToolContract(searchInvestigations, { query });
  expect(result.structuredContent).toMatchObject({
    totalCount: 0,
    notice: expect.stringMatching(hint),
  });
  expect(readerText(result.content)).toMatch(hint);
});

it('groups exact-ID associations with deduplicated years, keeping sparse names and year lists', async () => {
  const result = await runToolContract(searchInvestigations, {
    nhtsaId: 'ea22002',
    includeSummary: false,
  });
  expect(result.structuredContent).toMatchObject({
    investigations: [
      {
        summary: 'Rear air bag failed',
        vehicles: [
          { model: 'Y', years: [] },
          { make: 'ABC', years: [2014] },
          { make: 'ABC', model: 'B', years: [2011] },
          { make: 'MERCEDES BENZ', model: 'A‑CLASS', years: [2018, 2021] },
          { make: 'MERCEDES BENZ', model: 'B', years: [] },
        ],
      },
    ],
  });
  const text = readerText(result.content);
  expect(text).toContain('MERCEDES BENZ A‑CLASS — 2018, 2021');
  expect(text).toContain('MERCEDES BENZ B — year unknown');
});
