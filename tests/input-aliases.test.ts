/**
 * @fileoverview Exercise alternate argument names through the same validation as tools/call.
 * @module tests/input-aliases
 */

import type { AnyToolDefinition } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeVin } from '@/mcp-server/tools/definitions/decode-vin.tool.js';
import { getSafetyRatings } from '@/mcp-server/tools/definitions/get-safety-ratings.tool.js';
import { getVehicleSafety } from '@/mcp-server/tools/definitions/get-vehicle-safety.tool.js';
import { lookupVehicles } from '@/mcp-server/tools/definitions/lookup-vehicles.tool.js';
import { searchBulletins } from '@/mcp-server/tools/definitions/search-bulletins.tool.js';
import { searchComplaints } from '@/mcp-server/tools/definitions/search-complaints.tool.js';
import { searchCrashReports } from '@/mcp-server/tools/definitions/search-crash-reports.tool.js';
import { searchInvestigations } from '@/mcp-server/tools/definitions/search-investigations.tool.js';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from './helpers/content.js';
import { crashCsv } from './helpers/crash-csv.js';
import { investigationList } from './helpers/investigation-list.js';

// Aliases are wire inputs, absent from the canonical schema type.
const callWithAliases = runToolContract<AnyToolDefinition>;
const vin = '1HGCM82633A004352';
const model = { make: 'Honda', model: 'Accord' };
const vehicleQuery = { effectiveQuery: 'Honda Accord 2003' };
const cases = [
  { tool: decodeVin, args: { vin }, expected: { vehicles: [{ vin, modelYear: '2003' }] } },
  {
    tool: getSafetyRatings,
    args: model,
    expected: { ratings: [], notice: expect.stringContaining('Honda Accord 2003') },
  },
  { tool: getVehicleSafety, args: model, expected: vehicleQuery },
  {
    tool: lookupVehicles,
    args: { operation: 'models', make: 'Honda' },
    expected: { effectiveQuery: 'models make=Honda year=2003' },
  },
  { tool: searchComplaints, args: model, expected: vehicleQuery },
  { tool: searchCrashReports, args: model, expected: { reportCount: 1 } },
  { tool: searchBulletins, args: model, expected: { totalCount: 0 } },
  {
    tool: searchInvestigations,
    args: model,
    expected: { totalCount: 1, effectiveQuery: 'make="Honda", model="Accord", modelYear=2003' },
  },
  { tool: searchRecalls, args: model, expected: vehicleQuery },
] as const;

const upstream = vi.fn(async (url: string) => {
  const { pathname } = new URL(url);
  if (pathname === '/investigations') return investigationList('RQ03001');
  if (pathname === '/vehicles/byYmmt') return Response.json({ results: [] });
  if (pathname.endsWith('.csv')) return new Response(crashCsv());
  if (pathname.endsWith('/FLAT_INV.zip')) {
    const row = 'RQ03001\tHONDA\tACCORD\t2003\tENGINE\tHonda\t20031201\t\t\tTest\tSummary';
    return new Response(zipSync({ 'FLAT_INV.txt': new TextEncoder().encode(row) }));
  }
  if (pathname.includes('/DecodeVinValues/')) {
    return Response.json({
      Count: 1,
      Message: 'Success',
      SearchCriteria: '',
      Results: [{ VIN: vin, ModelYear: '2003' }],
    });
  }
  if (pathname.startsWith('/complaints/'))
    return Response.json({ count: 0, message: '', results: [] });
  if (pathname.startsWith('/recalls/'))
    return Response.json({ Count: 0, Message: '', results: [] });
  return Response.json({ Count: 0, Message: '', SearchCriteria: '', Results: [] });
});

beforeAll(() => {
  initNhtsaService();
});
beforeEach(() => {
  upstream.mockClear();
  vi.stubGlobal('fetch', upstream);
});
afterEach(() => vi.unstubAllGlobals());

describe.each(cases)('$tool.name year argument', ({ tool: definition, args, expected }) => {
  const call = (fields: Record<string, unknown>) =>
    callWithAliases(definition, { ...args, ...fields });

  it('advertises the canonical fields and accepts a model year', async () => {
    expect(definition.input.shape).toHaveProperty('modelYear');
    expect(definition.input.shape).not.toHaveProperty('year');
    expect(definition.input.shape).not.toHaveProperty('vins');
    const result = await call({ modelYear: 2003 });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject(expected);
    expect(readerText(result.content)).toContain('2003');
  });

  it('accepts year with the same data and rendered result', async () => {
    const canonical = await call({ modelYear: 2003 });
    const alias = await call({ year: 2003 });
    expect(alias.isError).not.toBe(true);
    expect(alias.structuredContent).toStrictEqual(canonical.structuredContent);
    expect(alias.content).toStrictEqual(canonical.content);
  });

  it('names both conflicting spellings before any fetch', async () => {
    const result = await call({ modelYear: 2003, year: 2004 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_arguments',
          recovery: { hint: expect.stringContaining('year is an alias of modelYear') },
        },
      },
    });
    expect(readerText(result.content)).toContain('year is an alias of modelYear');
    expect(upstream).not.toHaveBeenCalled();
  });
});

it('accepts both aliases together and respects a VIN-specific year', async () => {
  const result = await callWithAliases(decodeVin, { vins: [`${vin},2003`], year: 2004 });
  expect(result.structuredContent).toMatchObject({ vehicles: [{ vin, modelYear: '2003' }] });
  expect(readerText(result.content)).toContain(vin);
  expect(new URL(upstream.mock.calls[0]![0]).searchParams.get('modelyear')).toBe('2003');
});

it('rejects vin with vins before any fetch', async () => {
  const result = await callWithAliases(decodeVin, { vin, vins: [vin] });
  expect(result.isError).toBe(true);
  expect(readerText(result.content)).toContain('vins is an alias of vin');
  expect(result.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'invalid_arguments',
        recovery: { hint: expect.stringContaining('vins is an alias of vin') },
      },
    },
  });
  expect(upstream).not.toHaveBeenCalled();
});

it.each([
  [decodeVin, { vins: ['1HGCM-82633A004352'] }, 'invalid_vin'],
  [decodeVin, { vins: [vin], year: 2003.5 }, 'invalid_arguments'],
  [getSafetyRatings, { vehicleId: 14855, year: 2003 }, 'mode_conflict'],
] as const)('keeps validation and recovery for %s %j', async (definition, args, reason) => {
  const result = await callWithAliases(definition, args);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  const recovery =
    reason === 'mode_conflict' ? 'Use vehicleId alone, or make + model + modelYear.' : 'Recovery:';
  expect(readerText(result.content)).toContain(recovery);
  expect(upstream).not.toHaveBeenCalled();
});
