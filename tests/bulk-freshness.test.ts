/**
 * @fileoverview Exercise both bulk indexes through their direct and bounded tool contracts.
 * @module tests/bulk-freshness
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, expect, it, vi } from 'vitest';
import { getVehicleSafety } from '@/mcp-server/tools/definitions/get-vehicle-safety.tool.js';
import { lookupVehicles } from '@/mcp-server/tools/definitions/lookup-vehicles.tool.js';
import { searchInvestigations } from '@/mcp-server/tools/definitions/search-investigations.tool.js';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from './helpers/content.js';
import { investigationList } from './helpers/investigation-list.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps stale sources available and discloses their age alongside empty-result guidance', async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  initNhtsaService();
  let broken = false;
  let year = 2025;
  const bulk = vi.fn((url: string) => {
    if (broken) return new Response('not a zip');
    const row = url.includes('INV')
      ? 'PE25001\tTOYOTA\tCAMRY\t2020\tBRAKES\tTOYOTA\t20250115\t\t\tSubject\tSummary'
      : '1\t25V000001\tTOYOTA\tCAMRY\t2020\t\tBRAKES\tTOYOTA\t\t\t\t100\t\t\t\t20250115\t\t\t\tSummary\tFire\tRepair\t\t\t\t\t\tNo\tNo';
    const day = url.includes('INV') ? '02' : url.includes('PRE') ? '03' : '04';
    return new Response(zipSync({ 'data.txt': new TextEncoder().encode(row) }), {
      headers: { 'Last-Modified': new Date(`${year}-01-${day}T00:00:00Z`).toUTCString() },
    });
  });
  vi.stubGlobal('fetch', async (url: string) => {
    if (new URL(url).pathname === '/investigations') return investigationList('PE25001');
    if (url.includes('FLAT_')) return bulk(url);
    return Response.json({ Count: 0, Results: [], results: [] });
  });
  const vehicle = { make: 'Toyota', model: 'Camry', modelYear: 2020 };
  const direct = () =>
    Promise.all([
      runToolContract(searchInvestigations, { make: 'Ford' }),
      runToolContract(searchRecalls, { make: 'Ford' }),
    ]);
  for (const result of await direct())
    expect(result.structuredContent).toMatchObject({ totalCount: 0 });
  expect(bulk).toHaveBeenCalledTimes(3);
  const id = await runToolContract(searchInvestigations, { nhtsaId: 'PE25001' });
  expect(id.structuredContent).toMatchObject({
    totalCount: 1,
    investigationsFileModifiedAt: '2025-01-02T00:00:00.000Z',
  });
  expect(readerText(id.content)).toContain('2025-01-02T00:00:00.000Z');
  await vi.advanceTimersByTimeAsync(86_400_000);
  broken = true;
  const [investigations, recalls] = await direct();
  const profile = await runToolContract(getVehicleSafety, vehicle);
  const models = await runToolContract(lookupVehicles, {
    operation: 'dataset_models',
    make: 'Toyota',
    modelYear: 2020,
  });
  for (const [result, source] of [
    [investigations, 'investigations'],
    [recalls, 'recall'],
    [profile, 'investigations'],
    [models, 'recall'],
  ] as const) {
    if (source === 'recall') {
      expect(result.structuredContent).toMatchObject({
        recallFilesModifiedAt: {
          pre2010: '2025-01-03T00:00:00.000Z',
          post2010: '2025-01-04T00:00:00.000Z',
        },
      });
      expect(readerText(result.content)).toContain('2025-01-03T00:00:00.000Z');
      expect(readerText(result.content)).toContain('2025-01-04T00:00:00.000Z');
    } else {
      expect(result.structuredContent).toMatchObject({
        investigationsFileModifiedAt: '2025-01-02T00:00:00.000Z',
      });
      expect(readerText(result.content)).toContain('2025-01-02T00:00:00.000Z');
    }
    const checks = [
      expect.stringContaining(source),
      expect.stringMatching(/stale/i),
      expect.stringContaining('2026-01-01T00:00:00.000Z'),
    ];
    if (result === investigations || result === recalls)
      checks.push(expect.stringMatching(/no .*match|no .*found/i));
    for (const notice of checks) {
      expect(result.structuredContent).toMatchObject({ notice });
      expect(readerText(result.content)).toEqual(notice);
    }
  }
  expect(profile.structuredContent).toMatchObject({
    sectionStatus: { investigations: 'available' },
    investigations: [{ nhtsaId: 'PE25001' }],
  });
  expect(models.structuredContent).not.toHaveProperty('unavailableLists');
  expect(models.structuredContent).toMatchObject({
    datasetModels: [{ modelName: 'CAMRY', listedBy: ['recalls'] }],
  });
  const emptyProfile = await runToolContract(getVehicleSafety, { ...vehicle, make: 'Ford' });
  const emptyModels = await runToolContract(lookupVehicles, {
    operation: 'dataset_models',
    make: 'Ford',
    modelYear: 2020,
  });
  for (const [result, guidance] of [
    [emptyProfile, 'dataset_models'],
    [emptyModels, 'No model names found'],
  ] as const) {
    for (const message of ['stale', guidance]) {
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(message) });
      expect(readerText(result.content)).toContain(message);
    }
  }
  const apiOnly = await runToolContract(searchRecalls, vehicle);
  expect(apiOnly.structuredContent).not.toHaveProperty('recallFilesModifiedAt');
  expect(apiOnly.structuredContent).toMatchObject({ notice: expect.not.stringMatching(/stale/i) });
  expect(readerText(apiOnly.content)).not.toMatch(/stale/i);
  expect(bulk).toHaveBeenCalledTimes(5);
  broken = false;
  year = 2026;
  await vi.advanceTimersByTimeAsync(60_000);
  for (const result of await direct())
    expect(result.structuredContent).toMatchObject({ notice: expect.stringMatching(/stale/i) });
  await vi.advanceTimersByTimeAsync(0);
  for (const result of await direct()) {
    expect(result.structuredContent).toMatchObject({ notice: expect.not.stringMatching(/stale/i) });
    expect(readerText(result.content)).not.toMatch(/stale/i);
    expect(readerText(result.content)).toMatch(/2026-01-0[234]T/);
    expect(readerText(result.content)).not.toMatch(/2025-01-0[234]T/);
  }
  expect(bulk).toHaveBeenCalledTimes(8);
});

it.each(['POST', 'PRE', undefined])('reports only valid headers, on %s', async (valid) => {
  initNhtsaService();
  vi.stubGlobal('fetch', async (url: string) => {
    const headers = new Headers();
    if (valid && url.includes(valid)) headers.set('Last-Modified', 'Sun, 27 Dec 2026 08:04:14 GMT');
    else if (url.includes('PRE')) headers.set('Last-Modified', 'Fri, 31 Feb 2023 00:00:00 GMT');
    const row = '1\t25V000001\tTOYOTA\tCAMRY\t2020\t\tBRAKES\tTOYOTA\t\t\t\t100\t\t\t\t20250115';
    return new Response(zipSync({ 'data.txt': new TextEncoder().encode(row) }), { headers });
  });
  const result = await runToolContract(searchRecalls, { make: 'Toyota', offset: 1 });
  expect(result.structuredContent).toMatchObject({ returned: 0, totalCount: 1 });
  if (valid) {
    expect(result.structuredContent).toHaveProperty('recallFilesModifiedAt', {
      [valid === 'PRE' ? 'pre2010' : 'post2010']: '2026-12-27T08:04:14.000Z',
    });
    expect(readerText(result.content)).toContain('2026-12-27T08:04:14.000Z');
  } else {
    expect(result.structuredContent).not.toHaveProperty('recallFilesModifiedAt');
    expect(readerText(result.content)).not.toMatch(/file modified/i);
  }
});

it('omits timestamps when a section or a second archive fails', async () => {
  initNhtsaService();
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.includes('FLAT_')) return Response.json({ Count: 0, Results: [], results: [] });
    const headers = { 'Last-Modified': 'Sun, 27 Dec 2026 08:04:14 GMT' };
    return new Response(
      url.includes('POST') ? zipSync({ 'data.txt': new TextEncoder().encode('ok') }) : 'bad zip',
      { headers },
    );
  });
  const profile = await runToolContract(getVehicleSafety, {
    make: 'Toyota',
    model: 'Camry',
    modelYear: 2020,
  });
  const lookup = await runToolContract(lookupVehicles, {
    operation: 'dataset_models',
    make: 'Toyota',
    modelYear: 2020,
  });
  expect(profile.structuredContent).toHaveProperty('sectionStatus.investigations', 'unavailable');
  expect(lookup.structuredContent).toHaveProperty('unavailableLists', ['recalls']);
  for (const result of [profile, lookup]) {
    expect(result.structuredContent).not.toHaveProperty('investigationsFileModifiedAt');
    expect(result.structuredContent).not.toHaveProperty('recallFilesModifiedAt');
    expect(readerText(result.content)).not.toContain('2026-12-27T08:04:14.000Z');
  }
});
