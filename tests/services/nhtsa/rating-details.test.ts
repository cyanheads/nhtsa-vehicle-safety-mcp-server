/**
 * @fileoverview NCAP variant joins through both MCP surfaces and the real HTTP client.
 * @module tests/services/nhtsa/rating-details
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSafetyRatings } from '@/mcp-server/tools/definitions/get-safety-ratings.tool.js';
import { getVehicleSafety } from '@/mcp-server/tools/definitions/get-vehicle-safety.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { supplementRatings } from '@/services/nhtsa/rating-details.js';
import { readerText } from '../../helpers/content.js';
import { investigationList } from '../../helpers/investigation-list.js';

const vehicle = { make: 'Chevrolet', model: 'Malibu', modelYear: 2005 };
const concern = 'Head impact *warning*\n- [seat](test)';
const feature = { label: 'Crash Imminent Braking', type: 'Standard', nhtsaEvaluation: ' ' };
const detail = {
  crashTestRatings: [
    {
      type: 'side',
      ratings: [
        {
          position: 'sideBarrier',
          notes: 'Barrier <note>',
          ratings: [{ position: 'sideDriver', safetyConcerns: concern, notes: 'Seat' }],
        },
      ],
    },
  ],
  recommendedFeatures: [feature, { label: 'Other', type: '', nhtsaEvaluation: 'Meets *criteria*' }],
};
const rows = [
  { ncapId: 1516, vehicleId: 1663, safetyRatings: detail },
  {
    ncapId: 1663,
    vehicleId: 1516,
    safetyRatings: { crashTestRatings: [], recommendedFeatures: [] },
  },
];
const supplemental = vi.fn<(url: URL, signal: AbortSignal) => Response | Promise<Response>>();
beforeEach(() => {
  initNhtsaService();
  supplemental.mockReset().mockImplementation(() => Response.json({ results: rows }));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const endpoint = new URL(url);
    const { pathname } = endpoint;
    if (pathname === '/investigations') return investigationList('PE12345');
    if (pathname === '/vehicles/byYmmt') return supplemental(endpoint, init.signal!);
    if (pathname.includes('FLAT_INV'))
      return new Response(
        zipSync({ 'i.txt': new TextEncoder().encode('PE12345\tA\tB\t2008\tBRAKES\tABC') }),
      );
    if (pathname.startsWith('/SafetyRatings/modelyear/'))
      return Response.json({ Results: [{ VehicleId: 1663 }, { VehicleId: 1516 }] });
    if (pathname.startsWith('/SafetyRatings/VehicleId/'))
      return Response.json({
        Results: [
          {
            VehicleId: Number(pathname.split('/').at(-1)),
            Make: 'CHEVROLET',
            Model: 'MALIBU',
            ModelYear: 2005,
            OverallRating: '5',
            RolloverRating: '5',
            RolloverPossibility: 0.092,
            RolloverRating2: '4',
            RolloverPossibility2: 0.105,
            dynamicTipResult: 'No Tip',
          },
        ],
      });
    return Response.json({ results: [] });
  });
});
afterEach(() => vi.unstubAllGlobals());

it('keeps the primary tip and stars in direct ID mode', async () => {
  const result = await runToolContract(getSafetyRatings, { vehicleId: 1516 });
  expect(result.structuredContent).toMatchObject({
    ratings: [
      {
        overallRating: '5',
        rollover: { rating: '5', probability: 0.092, dynamicTipResult: 'No Tip' },
      },
    ],
  });
  expect(readerText(result.content)).toContain('Tip test: No Tip');
});

/** NHTSA nests one row per drivetrain below the overall rollover row. */
const rollover = (fourWheel: object, twoWheel: object) => ({
  type: 'rollover',
  ratings: [
    {
      position: 'rolloverOverall',
      tip: 'No Tip',
      ratings: [
        { position: 'rollover', ...fourWheel },
        { position: 'rollover2', ...twoWheel },
      ],
    },
  ],
});
const withRollover = (group: ReturnType<typeof rollover>) =>
  Response.json({
    results: [
      { ncapId: 1516, safetyRatings: { crashTestRatings: [group], recommendedFeatures: [] } },
    ],
  });

it.each(['ratings', 'safetyRatings'])(
  'reports the tip test of each drivetrain in %s',
  async (field) => {
    supplemental.mockImplementation(() =>
      withRollover(rollover({ rating: '5', tip: 'No Tip' }, { rating: '4', tip: 'Tip' })),
    );
    const result =
      field === 'ratings'
        ? await runToolContract(getSafetyRatings, { vehicleId: 1516 })
        : await runToolContract(getVehicleSafety, vehicle);
    const index = field === 'ratings' ? 0 : 1;
    expect(result.structuredContent).toHaveProperty(`${field}.${index}.rollover`, {
      rating: '5',
      probability: 0.092,
      dynamicTipResult: 'No Tip',
      twoWheelDrive: { rating: '4', probability: 0.105, dynamicTipResult: 'Tip' },
    });
    const text = readerText(result.content);
    expect(text).toMatch(/4x4: .*9\.2% \| Tip test: No Tip$/m);
    expect(text).toMatch(/4x2: .*10\.5% \| Tip test: Tip$/m);
  },
);

it('fills the tip test of a vehicle rated only as 4x2', async () => {
  vi.stubGlobal('fetch', async (url: string) =>
    url.includes('byYmmt')
      ? withRollover(rollover({ rating: null }, { rating: '4', tip: 'No Tip' }))
      : Response.json({
          Results: [
            {
              VehicleId: 1516,
              Make: 'CHEVROLET',
              Model: 'MALIBU',
              ModelYear: 2005,
              RolloverRating: 'Not Rated',
              RolloverRating2: '4',
              RolloverPossibility2: 0.105,
              dynamicTipResult: '',
            },
          ],
        }),
  );
  const result = await runToolContract(getSafetyRatings, { vehicleId: 1516 });
  expect(result.structuredContent).toHaveProperty('ratings.0.rollover', {
    rating: '4',
    probability: 0.105,
    dynamicTipResult: 'No Tip',
  });
  expect(readerText(result.content)).toContain('Tip test: No Tip');
});

it('returns the stars when the supplemental request hangs past its own bound', async ({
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
  supplemental.mockImplementation((_url, signal) => {
    bound.abort(new DOMException('expired', 'TimeoutError'));
    signal.throwIfAborted();
    return Response.json({ results: rows });
  });
  const result = await runToolContract(getSafetyRatings, { vehicleId: 1516 });
  expect(result.structuredContent).toMatchObject({
    ratings: [{ overallRating: '5', rollover: { dynamicTipResult: 'No Tip' } }],
    notice: expect.stringContaining('vehicleId 1516'),
  });
  expect(result.structuredContent).not.toHaveProperty(
    'ratings.0.rollover.twoWheelDrive.dynamicTipResult',
  );
  expect(readerText(result.content)).toMatch(/4x2: .* \| Tip test: Not available$/m);
  expect(supplemental).toHaveBeenCalledTimes(1);
});

it('uses the vehicle identity on the direct record and preserves notes at every depth', async () => {
  const result = await runToolContract(getSafetyRatings, { vehicleId: 1516 });
  expect(result.structuredContent).toMatchObject({
    ratings: [
      {
        safetyConcerns: [{ test: 'side', position: 'sideDriver', text: concern }],
        testNotes: [
          { test: 'side', position: 'sideBarrier', text: 'Barrier <note>' },
          { test: 'side', position: 'sideDriver', text: 'Seat' },
        ],
        recommendedFeatures: [
          { feature: 'Crash Imminent Braking', availability: 'Standard' },
          { feature: 'Other', nhtsaEvaluation: 'Meets *criteria*' },
        ],
      },
    ],
  });
  expect(result.structuredContent).not.toHaveProperty(
    'ratings.0.recommendedFeatures.0.nhtsaEvaluation',
  );
  expect(result.structuredContent).not.toHaveProperty(
    'ratings.0.recommendedFeatures.1.availability',
  );
  expect(result.structuredContent).not.toHaveProperty('ratings.0.lookup');
  expect(supplemental).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(supplemental.mock.calls[0]![0].searchParams)).toMatchObject({
    make: 'CHEVROLET',
    model: 'MALIBU',
    modelYear: '2005',
    data: 'crashtestratings,recommendedfeatures',
    productDetail: 'all',
  });
  for (const value of [
    concern,
    'Barrier <note>',
    'Seat',
    'sideDriver',
    'sideBarrier',
    'Crash Imminent Braking',
    'Standard',
    'Meets *criteria*',
  ])
    expect(readerText(result.content)).toContain(value);
});

it.each(['ratings', 'safetyRatings'])('joins %s by ncapId once across variants', async (field) => {
  const result =
    field === 'ratings'
      ? await runToolContract(getSafetyRatings, vehicle)
      : await runToolContract(getVehicleSafety, vehicle);
  expect(result.structuredContent).toMatchObject({
    [field]: [
      { vehicleId: 1663, safetyConcerns: [], testNotes: [], recommendedFeatures: [] },
      {
        vehicleId: 1516,
        safetyConcerns: [{ text: concern }],
        rollover: {
          rating: '5',
          probability: 0.092,
          twoWheelDrive: { rating: '4', probability: 0.105 },
        },
      },
    ],
  });
  expect(supplemental).toHaveBeenCalledTimes(1);
  const text = readerText(result.content);
  expect(text.indexOf(concern)).toBeGreaterThan(text.indexOf('Vehicle 1516'));
  for (const value of [
    '4x4',
    '9.2%',
    '4x2',
    '10.5%',
    'Tip test: No Tip',
    'Barrier <note>',
    'Meets *criteria*',
  ])
    expect(text).toContain(value);
});

it.each([
  ['unreachable', () => new Response(null, { status: 404 })],
  ['malformed', () => Response.json({ results: {} })],
  ['unsuccessful', () => Response.json({ meta: { status: 500 }, results: rows })],
  ['absent', () => Response.json({ results: [] })],
  ['ambiguous', () => Response.json({ results: [rows[0], rows[0]] })],
  ['missing ID', () => Response.json({ results: [{ vehicleId: 1516, safetyRatings: detail }] })],
] as const)(
  'retains primary ratings and identifies unchecked sections when details are %s',
  async (_, reply) => {
    supplemental.mockImplementation(reply);
    const result = await runToolContract(getSafetyRatings, { vehicleId: 1516 });
    const missing =
      'vehicleId 1516 (safety concerns and test notes, 4x2 tip test, recommended features)';
    expect(result.structuredContent).toMatchObject({
      ratings: [{ overallRating: '5' }],
      notice: expect.stringContaining(missing),
    });
    for (const key of ['safetyConcerns', 'testNotes', 'recommendedFeatures'])
      expect(result.structuredContent).not.toHaveProperty(`ratings.0.${key}`);
    const text = readerText(result.content);
    expect(text).toContain(missing);
    expect(text).not.toContain('None listed');
    expect(text).toContain('Overall: ★★★★★');
  },
);

it('separates unavailable sections by variant alongside profile lookup guidance', async () => {
  supplemental.mockImplementation(() =>
    Response.json({
      results: [
        { ncapId: 1516, safetyRatings: { ...detail, recommendedFeatures: [{ label: ' ' }] } },
        {
          ncapId: 1663,
          safetyRatings: {
            ...detail,
            crashTestRatings: [{ type: 'test', ratings: [{ position: 'front', ratings: [null] }] }],
          },
        },
      ],
    }),
  );
  const result = await runToolContract(getVehicleSafety, vehicle);
  expect(result.structuredContent).toMatchObject({
    sectionStatus: { safetyRatings: 'available' },
    safetyRatings: [
      {
        vehicleId: 1663,
        recommendedFeatures: [{ feature: 'Crash Imminent Braking' }, { feature: 'Other' }],
      },
      { vehicleId: 1516, safetyConcerns: [{ text: concern }] },
    ],
  });
  expect(result.structuredContent).not.toHaveProperty('safetyRatings.0.safetyConcerns');
  expect(result.structuredContent).not.toHaveProperty('safetyRatings.1.recommendedFeatures');
  for (const part of [
    'vehicleId 1663 (safety concerns and test notes, 4x2 tip test)',
    'vehicleId 1516 (recommended features)',
    'dataset_models',
  ]) {
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(part) });
    expect(readerText(result.content)).toContain(part);
  }
});

it('keeps a matched variant when another is unmatched', async () => {
  supplemental.mockImplementation(() => Response.json({ results: [rows[0], null] }));
  const result = await runToolContract(getSafetyRatings, vehicle);
  expect(result.structuredContent).toMatchObject({
    notice: expect.stringContaining('vehicleId 1663'),
    ratings: [{ vehicleId: 1663 }, { vehicleId: 1516, safetyConcerns: [{ text: concern }] }],
  });
  expect(result.structuredContent).not.toHaveProperty('ratings.0.testNotes');
  expect(readerText(result.content)).toContain('vehicleId 1663');
});

it.each(['ratings', 'safetyRatings'])(
  'propagates cancellation during %s supplementation',
  async (field) => {
    const caller = new AbortController();
    supplemental.mockImplementation((_url, signal) => {
      caller.abort(new DOMException('Caller cancelled the request.', 'AbortError'));
      signal.throwIfAborted();
      return Response.json({ results: rows });
    });
    const options = { context: { signal: caller.signal } };
    const result =
      field === 'ratings'
        ? await runToolContract(getSafetyRatings, vehicle, options)
        : await runToolContract(getVehicleSafety, vehicle, options);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(readerText(result.content)).toMatch(/cancel/iu);
    expect(supplemental).toHaveBeenCalledTimes(1);
    expect(supplemental.mock.calls[0]![1].aborted).toBe(true);
  },
);

it('keeps the original deadline through retries and optional data', async () => {
  const deadline = new AbortController();
  supplemental.mockImplementation((_url, signal) => {
    deadline.abort();
    signal.throwIfAborted();
    return Response.json({ results: rows });
  });
  const primary = {
    vehicleId: 1516,
    frontalCrash: {},
    sideCrash: {},
    adasFeatures: {},
    rollover: { rating: '5' },
  };
  const signal = new AbortController().signal;
  const result = await supplementRatings([primary], vehicle, signal, deadline.signal);
  expect(result.ratings).toEqual([primary]);
  expect(result.notice).toContain('vehicleId 1516');
  expect(supplemental).toHaveBeenCalledTimes(1);
  const noIdentity = await supplementRatings([primary], undefined, signal, signal);
  expect(noIdentity.notice).toContain('vehicleId 1516');
  expect(supplemental).toHaveBeenCalledTimes(1);
});

it('reads the model year 2026 recommendation list without treating other technologies as recommendations', async () => {
  const feature = {
    label: 'Automatic Emergency Braking',
    type: 'Standard',
    nhtsaEvaluation: 'Test Results Not Available',
  };
  supplemental.mockImplementation(() =>
    Response.json({
      results: [
        {
          ncapId: 21674,
          safetyRatings: {
            crashTestRatings: [],
            recommendedFeaturesFor2026AndAbove: [feature],
            otherFeatures: [{ label: 'Pedestrian Protection' }],
          },
        },
      ],
    }),
  );
  const result = await runToolContract(getSafetyRatings, { vehicleId: 21674 });
  expect(result.structuredContent).toHaveProperty('ratings.0.recommendedFeatures', [
    {
      feature: 'Automatic Emergency Braking',
      availability: 'Standard',
      nhtsaEvaluation: 'Test Results Not Available',
    },
  ]);
  expect(readerText(result.content)).toContain('Test Results Not Available');
});
