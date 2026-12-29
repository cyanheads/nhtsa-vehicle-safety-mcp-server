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
import { investigationList } from './helpers/investigation-list.js';

beforeEach(() => initNhtsaService());
afterEach(() => vi.unstubAllGlobals());

it.each(['MX‑5/ MIATA', 'MX-5/ MIATA'])('reaches NCAP through both tools for %s', async (model) => {
  const paths: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname === '/investigations') return investigationList('PE12345');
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

const yearRejection = 'ERROR: Invalid Year Submitted – Pre-1981 Year Decode Attempt';

it.each([
  { vin: '1Z37L4S*', modelYear: 1974 },
  { vin: '1Z37L4S*,1974', modelYear: 2003 },
])('reports an explicit VPIC refusal for %j', async (args) => {
  vi.stubGlobal('fetch', async (url: string) => {
    expect(new URL(url).searchParams.get('modelyear')).toBe('1974');
    return Response.json({ Message: yearRejection, Results: [] });
  });
  const result = await runToolContract(decodeVin, args);
  expect(result.structuredContent).toMatchObject({
    vehicles: [{ vin: '1Z37L4S*', modelYear: '1974', errorText: yearRejection }],
    notice: expect.stringMatching(/1 VIN.*VPIC warnings/),
  });
  expect(result.structuredContent).not.toHaveProperty('vehicles.0.errorCode');
  const text = readerText(result.content);
  for (const field of ['1Z37L4S*', '1974', yearRejection, 'VPIC warnings'])
    expect(text).toContain(field);
  expect(text).not.toContain('decoded with');
});

it('keeps batch year refusals separate from valid decodes and code 12', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      Results: [
        { VIN: '1Z37L4S*', ModelYear: '1980', ErrorCode: yearRejection, ErrorText: '' },
        {
          VIN: '1HGCM82633A004352',
          ModelYear: '2003',
          ErrorCode: '0',
          ErrorText: '0 - VIN decoded clean.',
        },
        {
          VIN: '1Z37L4S*',
          ModelYear: '1981',
          ErrorCode: '6,8,12',
          ErrorText: '12 - Model Year Warning',
        },
      ],
    }),
  );
  const result = await runToolContract(decodeVin, {
    vin: ['1Z37L4S*', '1HGCM82633A004352,2003', '1Z37L4S*,1981'],
    modelYear: 1980,
  });
  expect(result.structuredContent).toMatchObject({
    vehicles: [
      { vin: '1Z37L4S*', modelYear: '1980', errorText: yearRejection },
      { errorCode: '0', modelYear: '2003' },
      { errorCode: '6,8,12', modelYear: '1981' },
    ],
    notice: expect.stringMatching(/2 VINs.*VPIC warnings/),
  });
  expect(result.structuredContent).not.toHaveProperty('vehicles.0.errorCode');
  const text = readerText(result.content);
  for (const field of [yearRejection, '1980', 'VIN decoded clean.', '6,8,12', '2 VINs'])
    expect(text).toContain(field);
});

it('keeps empty successful responses empty and omits a zero year', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    expect(new URL(url).searchParams.has('modelyear')).toBe(false);
    return Response.json({ Message: 'Results returned successfully.', Results: [] });
  });
  const result = await runToolContract(decodeVin, { vin: '1Z37L4S*', modelYear: 0 });
  expect(result.structuredContent).toMatchObject({ vehicles: [] });
  expect(result.structuredContent).not.toHaveProperty('notice');
  expect(readerText(result.content)).toContain('No VIN decode results.');
});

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
