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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps stale sources available and discloses their age alongside empty-result guidance', async () => {
  vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  initNhtsaService();
  let broken = false;
  const bulk = vi.fn((url: string) => {
    if (broken) return new Response('not a zip');
    const row = url.includes('INV')
      ? 'PE25001\tTOYOTA\tCAMRY\t2020\tBRAKES\tTOYOTA\t20250115\t\t\tSubject\tSummary'
      : '1\t25V000001\tTOYOTA\tCAMRY\t2020\t\tBRAKES\tTOYOTA\t\t\t\t100\t\t\t\t20250115\t\t\t\tSummary\tFire\tRepair\t\t\t\t\t\tNo\tNo';
    return new Response(zipSync({ 'data.txt': new TextEncoder().encode(row) }));
  });
  vi.stubGlobal('fetch', async (url: string) =>
    String(url).includes('FLAT_')
      ? bulk(url)
      : Response.json({ Count: 0, Results: [], results: [] }),
  );
  const vehicle = { make: 'Toyota', model: 'Camry', modelYear: 2020 };
  const direct = () =>
    Promise.all([
      runToolContract(searchInvestigations, { make: 'Ford' }),
      runToolContract(searchRecalls, { make: 'Ford' }),
    ]);
  for (const result of await direct())
    expect(result.structuredContent).toMatchObject({ totalCount: 0 });
  expect(bulk).toHaveBeenCalledTimes(3);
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
  expect(apiOnly.structuredContent).toMatchObject({ notice: expect.not.stringMatching(/stale/i) });
  expect(readerText(apiOnly.content)).not.toMatch(/stale/i);
  expect(bulk).toHaveBeenCalledTimes(5);
  broken = false;
  await vi.advanceTimersByTimeAsync(60_000);
  for (const result of await direct())
    expect(result.structuredContent).toMatchObject({ notice: expect.stringMatching(/stale/i) });
  await vi.advanceTimersByTimeAsync(0);
  for (const result of await direct()) {
    expect(result.structuredContent).toMatchObject({ notice: expect.not.stringMatching(/stale/i) });
    expect(readerText(result.content)).not.toMatch(/stale/i);
  }
  expect(bulk).toHaveBeenCalledTimes(8);
});
