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
      drivetrain: '4x4',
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
    drivetrain: '4x2',
    rating: '4',
    probability: 0.105,
    dynamicTipResult: 'No Tip',
  });
  expect(readerText(result.content)).toMatch(/^4x2: .*10\.5% \| Tip test: No Tip$/m);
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

it('leaves unsplit 2011+ records (2020 Camry 14720) and unrated records (3440) without a drivetrain label', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname === '/vehicles/byYmmt') {
      return Response.json({
        results: [
          {
            ncapId: 14720,
            safetyRatings: {
              crashTestRatings: [
                {
                  type: 'rollover',
                  display: 'Rollover',
                  ratings: [
                    {
                      position: 'rolloverOverall',
                      display: 'Rollover Resistance Star Rating',
                      rating: '5',
                      notes: null,
                      safetyConcerns: null,
                      tip: 'No Tip',
                      possibility: '0.099',
                    },
                  ],
                },
              ],
              recommendedFeatures: [],
            },
          },
          {
            ncapId: 3440,
            safetyRatings: {
              crashTestRatings: [
                {
                  type: 'rollover',
                  display: 'Rollover',
                  ratings: [
                    {
                      position: 'rolloverOverall',
                      rating: null,
                      notes: null,
                      safetyConcerns: null,
                      ratings: [
                        { position: 'rollover', rating: null, notes: null, safetyConcerns: null },
                        { position: 'rollover2', rating: null, notes: null, safetyConcerns: null },
                      ],
                    },
                  ],
                },
              ],
              recommendedFeatures: [],
            },
          },
        ],
      });
    }
    if (pathname.endsWith('/14720')) {
      return Response.json({
        Results: [
          {
            VehicleId: 14720,
            Make: 'TOYOTA',
            Model: 'CAMRY',
            ModelYear: 2020,
            VehicleDescription: '2020 Toyota CAMRY 4 DR FWD',
            OverallRating: '5',
            RolloverRating: '5',
            RolloverRating2: 'Not Rated',
            RolloverPossibility: 0.099,
            RolloverPossibility2: 0,
            dynamicTipResult: 'No Tip',
          },
        ],
      });
    }
    return Response.json({
      Results: [
        {
          VehicleId: 3440,
          Make: 'GEO',
          Model: 'METRO',
          ModelYear: 1995,
          VehicleDescription: '1995 Geo Metro 4-DR.',
          RolloverRating: 'Not Rated',
          RolloverRating2: 'Not Rated',
          RolloverPossibility: 0,
          RolloverPossibility2: 0,
        },
      ],
    });
  });

  const camry = await runToolContract(getSafetyRatings, { vehicleId: 14720 });
  expect(camry.structuredContent).toHaveProperty('ratings.0.rollover', {
    rating: '5',
    probability: 0.099,
    dynamicTipResult: 'No Tip',
  });
  expect(readerText(camry.content)).toContain(
    'Rollover\nRating: ★★★★★ (5/5)\nProbability: 9.9% | Tip test: No Tip',
  );
  expect(readerText(camry.content)).not.toMatch(/4x2:|4x4:/);

  const metro = await runToolContract(getSafetyRatings, { vehicleId: 3440 });
  expect(metro.structuredContent).toHaveProperty('ratings.0.rollover', {
    rating: 'Not Rated',
  });
  expect(readerText(metro.content)).toContain(
    'Rollover\nRating: Not Rated\nProbability: Not available | Tip test: Not available',
  );
  expect(readerText(metro.content)).not.toMatch(/4x2:|4x4:/);
});

it.each(['ratings', 'safetyRatings'])(
  'labels 4x2-only rollover scores and attaches the 4x2 tip test in %s (2006 Chrysler 300 1705)',
  async (field) => {
    vi.stubGlobal('fetch', async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname === '/investigations') return investigationList('PE12345');
      if (pathname.includes('FLAT_INV'))
        return new Response(
          zipSync({ 'i.txt': new TextEncoder().encode('PE12345\tA\tB\t2008\tBRAKES\tABC') }),
        );
      if (pathname.startsWith('/SafetyRatings/modelyear/'))
        return Response.json({ Results: [{ VehicleId: 1705 }] });
      if (pathname.startsWith('/SafetyRatings/VehicleId/1705'))
        return Response.json({
          Results: [
            {
              VehicleId: 1705,
              Make: 'CHRYSLER',
              Model: '300',
              ModelYear: 2006,
              VehicleDescription: '2006 Chrysler 300 4-DR',
              OverallRating: 'Not Rated',
              RolloverRating: 'Not Rated',
              RolloverRating2: '4',
              RolloverPossibility: 0.0,
              RolloverPossibility2: 0.109,
              dynamicTipResult: ' ',
            },
          ],
        });
      if (pathname === '/vehicles/byYmmt')
        return Response.json({
          results: [
            {
              ncapId: 1705,
              vehicleId: 5107,
              safetyRatings: {
                crashTestRatings: [
                  {
                    type: 'rollover',
                    display: 'Rollover',
                    ratings: [
                      {
                        position: 'rolloverOverall',
                        display: 'Rollover Resistance Star Rating',
                        rating: null,
                        notes: null,
                        safetyConcerns: null,
                        possibility: '0.0',
                        ratings: [
                          {
                            position: 'rollover',
                            display: 'Rollover Star Rating 4x4',
                            rating: null,
                            notes: null,
                            safetyConcerns: null,
                            possibility: '0.0',
                          },
                          {
                            position: 'rollover2',
                            display: 'Rollover Star Rating 4x2',
                            rating: '4',
                            notes: null,
                            safetyConcerns: null,
                            tip: 'No Tip',
                            possibility: '0.109',
                          },
                        ],
                      },
                    ],
                  },
                ],
                recommendedFeatures: [],
              },
            },
          ],
        });
      return Response.json({ results: [] });
    });

    const result =
      field === 'ratings'
        ? await runToolContract(getSafetyRatings, { vehicleId: 1705 })
        : await runToolContract(getVehicleSafety, {
            make: 'Chrysler',
            model: '300',
            modelYear: 2006,
          });

    expect(result.structuredContent).toHaveProperty(`${field}.0.rollover`, {
      drivetrain: '4x2',
      rating: '4',
      probability: 0.109,
      dynamicTipResult: 'No Tip',
    });
    expect(result.structuredContent).not.toHaveProperty(`${field}.0.fourWheelDriveRated`);
    expect(result.structuredContent).not.toHaveProperty(`${field}.0.twoWheelDriveTip`);
    expect(readerText(result.content)).toMatch(
      /^4x2: ★★★★☆ \(4\/5\) \| Probability: 10\.9% \| Tip test: No Tip$/m,
    );
  },
);

it.each(['ratings', 'safetyRatings'])(
  'labels 4x4-only pre-2011 rollover scores from nested byYmmt rollover node in %s (2006 Jeep Wrangler 1744)',
  async (field) => {
    vi.stubGlobal('fetch', async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname === '/investigations') return investigationList('PE12345');
      if (pathname.includes('FLAT_INV'))
        return new Response(
          zipSync({ 'i.txt': new TextEncoder().encode('PE12345\tA\tB\t2008\tBRAKES\tABC') }),
        );
      if (pathname.startsWith('/SafetyRatings/modelyear/'))
        return Response.json({ Results: [{ VehicleId: 1744 }] });
      if (pathname.startsWith('/SafetyRatings/VehicleId/1744'))
        return Response.json({
          Results: [
            {
              VehicleId: 1744,
              Make: 'JEEP',
              Model: 'WRANGLER',
              ModelYear: 2006,
              VehicleDescription: '2006 Jeep Wrangler 2-DR.',
              OverallRating: 'Not Rated',
              RolloverRating: '4',
              RolloverRating2: 'Not Rated',
              RolloverPossibility: 0.198,
              RolloverPossibility2: 0.0,
              dynamicTipResult: 'No Tip',
            },
          ],
        });
      if (pathname === '/vehicles/byYmmt')
        return Response.json({
          results: [
            {
              ncapId: 1744,
              vehicleId: 5132,
              safetyRatings: {
                crashTestRatings: [
                  {
                    type: 'rollover',
                    display: 'Rollover',
                    ratings: [
                      {
                        position: 'rolloverOverall',
                        display: 'Rollover Resistance Star Rating',
                        rating: '4',
                        notes: null,
                        safetyConcerns: null,
                        tip: 'No Tip',
                        possibility: '0.198',
                        ratings: [
                          {
                            position: 'rollover',
                            display: 'Rollover Star Rating 4x4',
                            rating: '4',
                            notes: null,
                            safetyConcerns: null,
                            tip: 'No Tip',
                            possibility: '0.198',
                          },
                          {
                            position: 'rollover2',
                            display: 'Rollover Star Rating 4x2',
                            rating: null,
                            notes: null,
                            safetyConcerns: null,
                            possibility: '0.0',
                          },
                        ],
                      },
                    ],
                  },
                ],
                recommendedFeatures: [],
              },
            },
          ],
        });
      return Response.json({ results: [] });
    });

    const result =
      field === 'ratings'
        ? await runToolContract(getSafetyRatings, { vehicleId: 1744 })
        : await runToolContract(getVehicleSafety, {
            make: 'Jeep',
            model: 'Wrangler',
            modelYear: 2006,
          });

    expect(result.structuredContent).toHaveProperty(`${field}.0.rollover`, {
      drivetrain: '4x4',
      rating: '4',
      probability: 0.198,
      dynamicTipResult: 'No Tip',
    });
    expect(result.structuredContent).not.toHaveProperty(`${field}.0.fourWheelDriveRated`);
    expect(readerText(result.content)).toMatch(
      /^4x4: ★★★★☆ \(4\/5\) \| Probability: 19\.8% \| Tip test: No Tip$/m,
    );
    expect(readerText(result.content)).not.toMatch(/^4x2:/m);
  },
);

it('reports 4x2 tip test as unchecked when byYmmt fails on a 4x2-only record (1705) and omits it on primary-only (1744)', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname === '/vehicles/byYmmt') return new Response(null, { status: 404 });
    if (pathname.endsWith('/1705'))
      return Response.json({
        Results: [
          {
            VehicleId: 1705,
            Make: 'CHRYSLER',
            Model: '300',
            ModelYear: 2006,
            RolloverRating: 'Not Rated',
            RolloverRating2: '4',
            RolloverPossibility: 0.0,
            RolloverPossibility2: 0.109,
            dynamicTipResult: ' ',
          },
        ],
      });
    return Response.json({
      Results: [
        {
          VehicleId: 1744,
          Make: 'JEEP',
          Model: 'WRANGLER',
          ModelYear: 2006,
          RolloverRating: '4',
          RolloverRating2: 'Not Rated',
          RolloverPossibility: 0.198,
          RolloverPossibility2: 0.0,
          dynamicTipResult: 'No Tip',
        },
      ],
    });
  });

  const chrysler = await runToolContract(getSafetyRatings, { vehicleId: 1705 });
  expect(chrysler.structuredContent).toHaveProperty('ratings.0.rollover', {
    drivetrain: '4x2',
    rating: '4',
    probability: 0.109,
  });
  const expectedMissing =
    'vehicleId 1705 (safety concerns and test notes, 4x2 tip test, recommended features)';
  expect(chrysler.structuredContent).toMatchObject({
    notice: expect.stringContaining(expectedMissing),
  });
  expect(readerText(chrysler.content)).toContain(expectedMissing);
  expect(readerText(chrysler.content)).toMatch(
    /^4x2: ★★★★☆ \(4\/5\) \| Probability: 10\.9% \| Tip test: Not available$/m,
  );

  // Without byYmmt, a 4x4-only record cannot be distinguished from an unsplit record.
  const wrangler = await runToolContract(getSafetyRatings, { vehicleId: 1744 });
  expect(wrangler.structuredContent).toHaveProperty('ratings.0.rollover', {
    rating: '4',
    probability: 0.198,
    dynamicTipResult: 'No Tip',
  });
  expect(wrangler.structuredContent).toMatchObject({
    notice: expect.stringContaining(
      'vehicleId 1744 (safety concerns and test notes, recommended features)',
    ),
  });
  expect(readerText(wrangler.content)).not.toContain('4x2 tip test');
  expect(readerText(wrangler.content)).not.toMatch(/4x4:|4x2:/);
});

it('labels 4x4-only pre-2011 Subaru Outback (1787) from nested byYmmt rollover node', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname === '/vehicles/byYmmt') {
      return Response.json({
        results: [
          {
            ncapId: 1787,
            vehicleId: 5279,
            safetyRatings: {
              crashTestRatings: [rollover({ rating: '4', tip: 'No Tip' }, { rating: null })],
              recommendedFeatures: [],
            },
          },
        ],
      });
    }
    return Response.json({
      Results: [
        {
          VehicleId: 1787,
          Make: 'SUBARU',
          Model: 'OUTBACK',
          ModelYear: 2006,
          VehicleDescription: '2006 Subaru Outback 4-DR Wagon w/SAB',
          RolloverRating: '4',
          RolloverRating2: 'Not Rated',
          RolloverPossibility: 0.159,
          RolloverPossibility2: 0.0,
          dynamicTipResult: 'No Tip',
        },
      ],
    });
  });

  const outback = await runToolContract(getSafetyRatings, { vehicleId: 1787 });
  expect(outback.structuredContent).toHaveProperty('ratings.0.rollover', {
    drivetrain: '4x4',
    rating: '4',
    probability: 0.159,
    dynamicTipResult: 'No Tip',
  });
  expect(readerText(outback.content)).toMatch(
    /^4x4: ★★★★☆ \(4\/5\) \| Probability: 15\.9% \| Tip test: No Tip$/m,
  );
});

it('attaches rollover2 tip only to 4x2 or twoWheelDrive, and requires a rated nested rollover child for 4x4', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({
      results: [
        // Unsplit record lacking primary tip must not inherit a stray rollover2 tip
        {
          ncapId: 14720,
          safetyRatings: {
            crashTestRatings: [
              {
                type: 'rollover',
                rating: '5', // stray rating on group root must not be read as nested 4x4 child
                ratings: [
                  {
                    position: 'rolloverOverall',
                    rating: '5',
                    ratings: [{ position: 'rollover2', rating: null, tip: 'Tip' }],
                  },
                ],
              },
            ],
            recommendedFeatures: [],
          },
        },
        // 4x4-only record lacking primary tip must get drivetrain 4x4 without inheriting rollover2 tip
        {
          ncapId: 1744,
          safetyRatings: {
            crashTestRatings: [rollover({ rating: '4' }, { rating: null, tip: 'Tip' })],
            recommendedFeatures: [],
          },
        },
        // Non-rollover group carrying position 'rollover' and unrated rollover child must not trigger 4x4
        {
          ncapId: 1787,
          safetyRatings: {
            crashTestRatings: [
              {
                type: 'side',
                ratings: [{ position: 'rollover', rating: '5' }],
              },
              rollover({ rating: 'Not Rated' }, { rating: null }),
            ],
            recommendedFeatures: [],
          },
        },
        // Unrated primary record must not receive drivetrain even if byYmmt carries a rated rollover child
        {
          ncapId: 3440,
          safetyRatings: {
            crashTestRatings: [rollover({ rating: '4' }, { rating: null })],
            recommendedFeatures: [],
          },
        },
      ],
    }),
  );

  const signal = new AbortController().signal;
  const base = { frontalCrash: {}, sideCrash: {}, adasFeatures: {} };
  const result = await supplementRatings(
    [
      { ...base, vehicleId: 14720, rollover: { rating: '5', probability: 0.099 } },
      { ...base, vehicleId: 1744, rollover: { rating: '4', probability: 0.198 } },
      { ...base, vehicleId: 1787, rollover: { rating: '4', probability: 0.159 } },
      { ...base, vehicleId: 3440, rollover: { rating: 'Not Rated' } },
    ],
    vehicle,
    signal,
    signal,
  );

  expect(result.ratings[0]!.rollover).toStrictEqual({ rating: '5', probability: 0.099 });
  expect(result.ratings[1]!.rollover).toStrictEqual({
    drivetrain: '4x4',
    rating: '4',
    probability: 0.198,
  });
  expect(result.ratings[2]!.rollover).toStrictEqual({ rating: '4', probability: 0.159 });
  expect(result.ratings[3]!.rollover).toStrictEqual({ rating: 'Not Rated' });
});

it('handles multi-variant 4x2-only records (2010 Honda Accord 5831/5832) and dual-rated Explorer (1108)', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    const { pathname } = new URL(url);
    if (pathname.startsWith('/SafetyRatings/modelyear/2010/'))
      return Response.json({ Results: [{ VehicleId: 5831 }, { VehicleId: 5832 }] });
    if (pathname.endsWith('/5831'))
      return Response.json({
        Results: [
          {
            VehicleId: 5831,
            Make: 'HONDA',
            Model: 'ACCORD',
            ModelYear: 2010,
            VehicleDescription: '2010 Honda Accord 4-DR. w/SAB',
            RolloverRating: 'Not Rated',
            RolloverRating2: '5',
            RolloverPossibility: 0.0,
            RolloverPossibility2: 0.095,
            dynamicTipResult: ' ',
          },
        ],
      });
    if (pathname.endsWith('/5832'))
      return Response.json({
        Results: [
          {
            VehicleId: 5832,
            Make: 'HONDA',
            Model: 'ACCORD',
            ModelYear: 2010,
            VehicleDescription: '2010 Honda Accord 2-DR. w/SAB',
            RolloverRating: 'Not Rated',
            RolloverRating2: '5',
            RolloverPossibility: 0.0,
            RolloverPossibility2: 0.097,
            dynamicTipResult: ' ',
          },
        ],
      });
    if (pathname.endsWith('/1108'))
      return Response.json({
        Results: [
          {
            VehicleId: 1108,
            Make: 'FORD',
            Model: 'EXPLORER',
            ModelYear: 2004,
            VehicleDescription: '2004 Ford Explorer 4-DR.',
            RolloverRating: '3',
            RolloverRating2: '3',
            RolloverPossibility: 0.228,
            RolloverPossibility2: 0.283,
            dynamicTipResult: 'No Tip',
          },
        ],
      });
    if (pathname === '/vehicles/byYmmt') {
      const model = new URL(url).searchParams.get('model');
      if (model === 'Accord' || model === 'ACCORD') {
        return Response.json({
          results: [
            {
              ncapId: 5831,
              safetyRatings: {
                crashTestRatings: [rollover({ rating: null }, { rating: '5', tip: 'No Tip' })],
                recommendedFeatures: [],
              },
            },
            {
              ncapId: 5832,
              safetyRatings: {
                crashTestRatings: [rollover({ rating: null }, { rating: '5', tip: 'No Tip' })],
                recommendedFeatures: [],
              },
            },
          ],
        });
      }
      return Response.json({
        results: [
          {
            ncapId: 1108,
            safetyRatings: {
              crashTestRatings: [
                rollover({ rating: '3', tip: 'No Tip' }, { rating: '3', tip: 'Tip' }),
              ],
              recommendedFeatures: [],
            },
          },
        ],
      });
    }
    return Response.json({ results: [] });
  });

  const accord = await runToolContract(getSafetyRatings, {
    make: 'Honda',
    model: 'Accord',
    modelYear: 2010,
  });
  expect(accord.structuredContent).toMatchObject({
    ratings: [
      {
        vehicleId: 5831,
        rollover: {
          drivetrain: '4x2',
          rating: '5',
          probability: 0.095,
          dynamicTipResult: 'No Tip',
        },
      },
      {
        vehicleId: 5832,
        rollover: {
          drivetrain: '4x2',
          rating: '5',
          probability: 0.097,
          dynamicTipResult: 'No Tip',
        },
      },
    ],
  });
  expect(readerText(accord.content)).toMatch(
    /^4x2: ★★★★★ \(5\/5\) \| Probability: 9\.5% \| Tip test: No Tip$/m,
  );
  expect(readerText(accord.content)).toMatch(
    /^4x2: ★★★★★ \(5\/5\) \| Probability: 9\.7% \| Tip test: No Tip$/m,
  );

  const explorer = await runToolContract(getSafetyRatings, { vehicleId: 1108 });
  expect(explorer.structuredContent).toHaveProperty('ratings.0.rollover', {
    drivetrain: '4x4',
    rating: '3',
    probability: 0.228,
    dynamicTipResult: 'No Tip',
    twoWheelDrive: { rating: '3', probability: 0.283, dynamicTipResult: 'Tip' },
  });
  expect(readerText(explorer.content)).toMatch(
    /^4x4: ★★★☆☆ \(3\/5\) \| Probability: 22\.8% \| Tip test: No Tip$/m,
  );
  expect(readerText(explorer.content)).toMatch(
    /^4x2: ★★★☆☆ \(3\/5\) \| Probability: 28\.3% \| Tip test: Tip$/m,
  );
});
