/**
 * @fileoverview Exercise NCAP path encoding and VPIC advisory fields through both MCP surfaces.
 * @module tests/vehicle-identifiers
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { decodeVin } from '@/mcp-server/tools/definitions/decode-vin.tool.js';
import { getSafetyRatings } from '@/mcp-server/tools/definitions/get-safety-ratings.tool.js';
import { getVehicleSafety } from '@/mcp-server/tools/definitions/get-vehicle-safety.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { readerText } from './helpers/content.js';

beforeEach(() => initNhtsaService());
afterEach(() => vi.unstubAllGlobals());

it.each(['MX‑5/ MIATA', 'MX-5/ MIATA'])('reaches NCAP through both tools for %s', async (model) => {
  const paths: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname.includes('FLAT_INV'))
      return new Response(
        zipSync({ 'i.txt': new TextEncoder().encode('PE12345\tA\tB\t2008\tBRAKES\tABC') }),
      );
    if (pathname.startsWith('/SafetyRatings/')) {
      paths.push(pathname);
      if (pathname.endsWith('/model/MX-5/%20MIATA') || pathname.endsWith('/VehicleId/2471')) {
        return Response.json({
          Results: [
            {
              VehicleId: 2471,
              VehicleDescription: '2008 Mazda MX-5/Miata Convertible w/SAB',
              OverallRating: 'Not Rated',
            },
          ],
        });
      }
      return new Response(null, { status: 400 });
    }
    return Response.json({ results: [] });
  });
  const args = { model, make: 'Mazda', modelYear: 2008 };
  for (const result of [
    await runToolContract(getSafetyRatings, args),
    await runToolContract(getVehicleSafety, args),
  ]) {
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.structuredContent)).toContain('"vehicleId":2471');
    expect(readerText(result.content)).toContain('2471');
  }
  expect(paths.filter((p) => p.endsWith('/model/MX-5/%20MIATA'))).toHaveLength(2);
});

it.each(['.', '..', '../MX-5', 'MX-5/./Miata', 'MX-5/..'])(
  'never resolves NCAP dot segment %s',
  async (model) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(getSafetyRatings, {
      model,
      make: 'Mazda',
      modelYear: 2008,
    });
    expect(result.isError).toBe(true);
    expect(readerText(result.content)).toMatch(/segment/iu);
    expect(fetch).not.toHaveBeenCalled();
  },
);

const truck = {
  VIN: '3GCUKRECXEG100001',
  Model: 'Silverado',
  Series: '1500',
  Series2: 'Fleet *special*',
  BodyCabType: 'Crew/Super Crew/Crew Max',
  GVWR: 'Class 2F: 7,001 - 8,000 lb',
  ErrorCode: '0',
  AdditionalErrorText: 'Check **model year** again.',
  SuggestedVIN: ' ',
};

it('includes VPIC advice with a zero status and omits blanks', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ Results: [truck] }));
  const result = await runToolContract(decodeVin, { vin: truck.VIN });
  expect(result.structuredContent).toMatchObject({
    vehicles: [
      {
        series: '1500',
        series2: 'Fleet *special*',
        bodyCabType: 'Crew/Super Crew/Crew Max',
        gvwr: 'Class 2F: 7,001 - 8,000 lb',
        errorCode: '0',
        additionalErrorText: 'Check **model year** again.',
      },
    ],
    notice: expect.stringContaining('1 VIN'),
  });
  const text = readerText(result.content);
  for (const value of [
    '1500',
    'Fleet *special*',
    'Crew/Super Crew/Crew Max',
    'Class 2F: 7,001 - 8,000 lb',
    'Check **model year** again.',
    'errorCode: 0',
  ])
    expect(text).toContain(value);
  expect(result.structuredContent).not.toHaveProperty('vehicles.0.suggestedVin');
});

it('counts one warning per VIN, retains deferral and never sends suggestions', async () => {
  const rows = [
    truck,
    {
      VIN: '1GCUDDED*N*',
      ErrorCode: '4,6,14',
      AdditionalErrorText: 'Check position.',
      SuggestedVIN: '1GCUDDED*N!',
      PossibleValues: '(11:1FNZ)',
    },
    ...Array.from({ length: 48 }, () => ({ VIN: truck.VIN, ErrorCode: '0' })),
  ];
  const fetch = vi.fn(async () => Response.json({ Results: rows }));
  vi.stubGlobal('fetch', fetch);
  const result = await runToolContract(decodeVin, {
    vin: [...rows.map((r) => r.VIN), '1HGCM82633A004352'],
  });
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringMatching(/deferredVins.*2 VINs/u),
    deferredVins: ['1HGCM82633A004352'],
  });
  expect(result.structuredContent).toHaveProperty('vehicles.1.suggestedVin', '1GCUDDED*N!');
  expect(result.structuredContent).toHaveProperty('vehicles.1.possibleValues', '(11:1FNZ)');
  expect(result.structuredContent).toHaveProperty('vehicles.0.series', '1500');
  for (const value of ['1GCUDDED*N!', '(11:1FNZ)', 'Check position.', 'deferredVins', '2 VINs'])
    expect(readerText(result.content)).toContain(value);
  expect(fetch).toHaveBeenCalledTimes(1);
});
