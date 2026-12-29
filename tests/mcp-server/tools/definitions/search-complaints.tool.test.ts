/**
 * @fileoverview Tests for nhtsa_search_complaints tool.
 * @module tests/mcp-server/tools/definitions/search-complaints.tool
 */

import { type AnyToolDefinition, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/nhtsa/nhtsa-service.js', () => ({
  getNhtsaService: vi.fn(),
  initNhtsaService: vi.fn(),
}));

/** The server's clamp mode, flipped per test; the environment parsing has its own suite. */
const serverConfig = vi.hoisted(() => ({ clampLimits: true }));
vi.mock('@/config/server-config.js', () => ({ getServerConfig: () => serverConfig }));

import { searchComplaints } from '@/mcp-server/tools/definitions/search-complaints.tool.js';
import { getNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { firstText, readerText } from '../../../helpers/content.js';
import { hostile } from '../../../helpers/hostile.js';

const mockService = { getComplaintsByVehicle: vi.fn() };

beforeEach(() => {
  vi.mocked(getNhtsaService).mockReturnValue(mockService as any);
  mockService.getComplaintsByVehicle.mockReset();
  serverConfig.clampLimits = true;
});

function complaint(overrides: Record<string, unknown> = {}) {
  return {
    odiNumber: 1,
    manufacturer: 'Toyota',
    crash: false,
    fire: false,
    numberOfInjuries: 0,
    numberOfDeaths: 0,
    dateOfIncident: '2021-01-01',
    dateComplaintFiled: '2021-02-01',
    vin: 'ABC123',
    components: 'ENGINE',
    summary: 'Issue.',
    ...overrides,
  };
}

describe('searchComplaints', () => {
  it.each([0, 1, 999])(
    'renders all severity aggregates independent of offset %s (#40) and one recovery (#39)',
    async (offset) => {
      mockService.getComplaintsByVehicle.mockResolvedValue([
        complaint({ components: 'ZERO' }),
        complaint({ components: 'MIXED', fire: true }),
        complaint({
          components: 'POSITIVE',
          crash: true,
          fire: true,
          numberOfInjuries: 2,
          numberOfDeaths: 1,
        }),
      ]);
      const result = await runToolContract(searchComplaints, {
        make: 'Toyota',
        model: 'Camry',
        modelYear: 2020,
        offset,
        limit: 1,
      });
      expect(result.isError).not.toBe(true);
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text).toContain('0 crashes, 0 fires, 0 injuries, 0 deaths');
      expect(text).toContain('0 crashes, 1 fire, 0 injuries, 0 deaths');
      expect(text).toContain('1 crash, 1 fire, 2 injuries, 1 death');
      expect(result.structuredContent).toMatchObject({
        totalCount: 3,
        componentBreakdown: expect.arrayContaining([
          {
            component: 'ZERO',
            count: 1,
            crashCount: 0,
            fireCount: 0,
            injuryCount: 0,
            deathCount: 0,
          },
        ]),
      });
      if (offset === 999) expect(text.split('try a smaller offset').length - 1).toBe(1);
    },
  );
  it('returns complaints with component breakdown and enrichment query', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue([
      complaint({ components: 'ENGINE', crash: true, numberOfInjuries: 1 }),
      complaint({ odiNumber: 2, components: 'ENGINE,BRAKES' }),
      complaint({ odiNumber: 3, components: 'BRAKES', fire: true }),
    ]);

    const ctx = createMockContext({ errors: searchComplaints.errors });
    const input = searchComplaints.input.parse({ make: 'Toyota', model: 'Camry', modelYear: 2020 });
    const result = await searchComplaints.handler(input, ctx);

    expect(result.totalCount).toBe(3);
    expect(result.componentBreakdown.length).toBeGreaterThanOrEqual(2);
    const engine = result.componentBreakdown.find((b) => b.component === 'ENGINE');
    expect(engine?.count).toBe(2);
    expect(engine?.crashCount).toBe(1);
    expect(getEnrichment(ctx).effectiveQuery).toBe('Toyota Camry 2020');
  });

  it('filters by component (substring match)', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue([
      complaint({ components: 'ENGINE AND ENGINE COOLING' }),
      complaint({ odiNumber: 2, components: 'ELECTRICAL SYSTEM' }),
      complaint({ odiNumber: 3, components: 'ENGINE AND ENGINE COOLING,FUEL SYSTEM' }),
    ]);

    const ctx = createMockContext({ errors: searchComplaints.errors });
    const input = searchComplaints.input.parse({
      make: 'Toyota',
      model: 'Camry',
      modelYear: 2020,
      component: 'ENGINE',
    });
    const result = await searchComplaints.handler(input, ctx);

    expect(result.totalCount).toBe(2);
  });

  it('returns empty when no complaints and populates enrichment notice', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue([]);

    const ctx = createMockContext({ errors: searchComplaints.errors });
    const input = searchComplaints.input.parse({ make: 'Fake', model: 'Car', modelYear: 2020 });
    const result = await searchComplaints.handler(input, ctx);

    expect(result.totalCount).toBe(0);
    expect(result.complaints).toEqual([]);
    expect(result.componentBreakdown).toEqual([]);
    expect(getEnrichment(ctx).notice).toMatch(/nhtsa_lookup_vehicles/i);
  });

  it('accepts sparse complaint fields without inventing values', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue([
      complaint({
        odiNumber: undefined,
        crash: undefined,
        fire: undefined,
        numberOfInjuries: undefined,
        numberOfDeaths: undefined,
        dateOfIncident: undefined,
        dateComplaintFiled: undefined,
        vin: undefined,
        components: undefined,
        summary: undefined,
      }),
    ]);

    const ctx = createMockContext({ errors: searchComplaints.errors });
    const input = searchComplaints.input.parse({ make: 'Toyota', model: 'Camry', modelYear: 2020 });
    const result = await searchComplaints.handler(input, ctx);
    const parsed = searchComplaints.output.parse(result);
    const text = firstText(searchComplaints.format!(parsed));

    expect(parsed.totalCount).toBe(1);
    expect(parsed.complaints[0]!.crash).toBeUndefined();
    expect(parsed.complaints[0]!.components).toBeUndefined();
    expect(text).toContain('#Unknown');
    expect(text).toContain('Not available');
    expect(text).not.toContain('CRASH');
    expect(text).not.toContain('FIRE');
    // Absent stays absent — no severity line is invented for fields NHTSA never sent.
    expect(text).not.toContain('Reported:');
  });

  it('format states present-false and zero severity fields instead of dropping them', () => {
    const output = {
      crashCount: 0,
      fireCount: 0,
      injuryCount: 0,
      deathCount: 0,
      totalCount: 1,
      returned: 1,
      offset: 0,
      limit: 20,
      componentBreakdown: [],
      complaints: [
        {
          odiNumber: 11223344,
          dateOfIncident: '2021-01-01',
          dateComplaintFiled: '2021-02-01',
          components: 'ENGINE',
          summary: 'Stalled.',
          crash: false,
          fire: false,
          numberOfInjuries: 0,
          numberOfDeaths: 0,
        },
      ],
    };
    const text = firstText(searchComplaints.format!(output));

    expect(text).toContain('Reported: Crash: no | Fire: no | Injuries: 0 | Deaths: 0');
    // The bracketed badge stays reserved for actual crash/fire/casualty reports.
    expect(text).not.toContain('[CRASH');
  });

  it('format lists only the severity fields NHTSA reported', () => {
    const output = {
      crashCount: 1,
      fireCount: 0,
      injuryCount: 0,
      deathCount: 0,
      totalCount: 1,
      returned: 1,
      offset: 0,
      limit: 20,
      componentBreakdown: [],
      complaints: [
        {
          odiNumber: 11223345,
          dateComplaintFiled: '2021-02-01',
          crash: true,
          numberOfDeaths: 0,
        },
      ],
    };
    const text = firstText(searchComplaints.format!(output));

    expect(text).toContain('Reported: Crash: yes | Deaths: 0');
    expect(text).not.toContain('Fire:');
    expect(text).not.toContain('Injuries:');
  });

  it('format discloses an incident date the record contradicts', () => {
    const output = searchComplaints.output.parse({
      crashCount: 0,
      fireCount: 0,
      injuryCount: 0,
      deathCount: 0,
      totalCount: 1,
      returned: 1,
      offset: 0,
      limit: 20,
      componentBreakdown: [],
      complaints: [
        {
          odiNumber: 10877133,
          unreliableIncidentDate: { reported: '1016-06-28', reason: 'predates_model_year' },
          dateComplaintFiled: '2016-06-28',
          components: 'ENGINE',
        },
      ],
    });
    const text = firstText(searchComplaints.format!(output));

    expect(text).toContain('1016-06-28');
    expect(text).toContain('predates the vehicle model year');
    // Not presented as the incident date, and not collapsed into "NHTSA had no date".
    expect(text).not.toContain('— 1016-06-28 (filed');
    expect(text).not.toContain('Not available (filed');
  });

  it('format names the filing date as what a future-dated incident contradicts', () => {
    const output = searchComplaints.output.parse({
      crashCount: 0,
      fireCount: 0,
      injuryCount: 0,
      deathCount: 0,
      totalCount: 1,
      returned: 1,
      offset: 0,
      limit: 20,
      componentBreakdown: [],
      complaints: [
        {
          odiNumber: 844272,
          unreliableIncidentDate: { reported: '2019-07-28', reason: 'postdates_filing' },
          dateComplaintFiled: '1999-08-04',
        },
      ],
    });
    const text = firstText(searchComplaints.format!(output));

    expect(text).toContain('2019-07-28');
    expect(text).toContain('falls after the complaint was filed');
  });

  it('paginates complaints with default limit of 20', async () => {
    const many = Array.from({ length: 80 }, (_, i) =>
      complaint({
        odiNumber: i,
        dateComplaintFiled: `2021-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      }),
    );
    mockService.getComplaintsByVehicle.mockResolvedValue(many);

    const ctx = createMockContext({ errors: searchComplaints.errors });
    const input = searchComplaints.input.parse({ make: 'Toyota', model: 'Camry', modelYear: 2020 });
    const result = await searchComplaints.handler(input, ctx);

    expect(result.totalCount).toBe(80);
    expect(result.returned).toBe(20);
    expect(result.offset).toBe(0);
    expect(result.limit).toBe(20);
    expect(result.complaints).toHaveLength(20);
  });

  it('honors explicit limit and offset', async () => {
    const many = Array.from({ length: 80 }, (_, i) =>
      complaint({
        odiNumber: i,
        dateComplaintFiled: `2021-${String(Math.floor(i / 28) + 1).padStart(2, '0')}-${String((i % 28) + 1).padStart(2, '0')}`,
      }),
    );
    mockService.getComplaintsByVehicle.mockResolvedValue(many);

    const ctx = createMockContext({ errors: searchComplaints.errors });
    const input = searchComplaints.input.parse({
      make: 'Toyota',
      model: 'Camry',
      modelYear: 2020,
      limit: 10,
      offset: 20,
    });
    const result = await searchComplaints.handler(input, ctx);

    expect(result.totalCount).toBe(80);
    expect(result.returned).toBe(10);
    expect(result.offset).toBe(20);
    expect(result.limit).toBe(10);
    expect(result.complaints).toHaveLength(10);
    expect(result.componentBreakdown.length).toBeGreaterThan(0);
  });

  it('notices an offset past the end of a non-empty result set', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(
      Array.from({ length: 3 }, (_, i) => complaint({ odiNumber: i })),
    );

    const ctx = createMockContext({ errors: searchComplaints.errors });
    const input = searchComplaints.input.parse({
      make: 'Toyota',
      model: 'Camry',
      modelYear: 2020,
      limit: 5,
      offset: 9000,
    });
    const result = await searchComplaints.handler(input, ctx);

    expect(result.totalCount).toBe(3);
    expect(result.returned).toBe(0);
    const notice = getEnrichment(ctx).notice as string;
    expect(notice).toContain('offset 9000');
    expect(notice).toContain('limit 5');
    expect(notice).toContain('3 total');
    expect(notice).toMatch(/try a smaller offset/i);
    // Not the no-matches notice — the filters did match.
    expect(notice).not.toMatch(/nhtsa_lookup_vehicles/i);
  });

  it('keeps the no-matches notice when nothing matched at all', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue([]);

    const ctx = createMockContext({ errors: searchComplaints.errors });
    const input = searchComplaints.input.parse({
      make: 'Toyota',
      model: 'Camry',
      modelYear: 2020,
      offset: 9000,
    });
    await searchComplaints.handler(input, ctx);

    expect(getEnrichment(ctx).notice).toMatch(/nhtsa_lookup_vehicles/i);
  });

  it('format retains out-of-range page facts and leaves recovery to enrichment', () => {
    const text = firstText(
      searchComplaints.format!({
        crashCount: 0,
        fireCount: 0,
        injuryCount: 0,
        deathCount: 0,
        totalCount: 264,
        returned: 0,
        offset: 9000,
        limit: 5,
        componentBreakdown: [
          {
            component: 'ENGINE',
            count: 264,
            crashCount: 0,
            fireCount: 0,
            injuryCount: 0,
            deathCount: 0,
          },
        ],
        complaints: [],
      }),
    );

    expect(text).toContain('returned 0 of 264, offset 9000, limit 5');
    expect(text).not.toContain('try a smaller offset');
    expect(text).not.toContain('to retrieve the next page');
  });

  it('format renders breakdown and complaints', () => {
    const output = {
      crashCount: 1,
      fireCount: 0,
      injuryCount: 1,
      deathCount: 0,
      totalCount: 2,
      returned: 1,
      offset: 0,
      limit: 20,
      componentBreakdown: [
        {
          component: 'ENGINE',
          count: 2,
          crashCount: 1,
          fireCount: 0,
          injuryCount: 1,
          deathCount: 0,
        },
      ],
      complaints: [
        {
          odiNumber: 1,
          dateOfIncident: '2021-01-01',
          dateComplaintFiled: '2021-02-01',
          components: 'ENGINE',
          summary: 'Stalled.',
          crash: true,
          fire: false,
          numberOfInjuries: 1,
          numberOfDeaths: 0,
          vin: 'ABC',
        },
      ],
    };
    const blocks = searchComplaints.format!(output);
    const text = firstText(blocks);
    expect(text).toContain('2 complaint(s)');
    expect(text).toContain('ENGINE');
    expect(text).toContain('CRASH');
    expect(text).toContain('Use offset=1');
  });

  it('rejects a fractional modelYear rather than sending it upstream', () => {
    expect(() =>
      searchComplaints.input.parse({ make: 'Toyota', model: 'Camry', modelYear: 2020.5 }),
    ).toThrow();
    expect(
      searchComplaints.input.parse({ make: 'Toyota', model: 'Camry', modelYear: 2020 }).modelYear,
    ).toBe(2020);
  });
});

const ACCORD = { make: 'Honda', model: 'Accord', modelYear: 2003 } as const;

/** NHTSA joins a complaint's components with a bare comma; four of these names contain ", ". */
const ACCORD_COMPLAINTS = [
  complaint({ odiNumber: 1, components: 'SERVICE BRAKES, HYDRAULIC' }),
  complaint({ odiNumber: 2, components: 'SERVICE BRAKES, HYDRAULIC,SERVICE BRAKES' }),
  complaint({ odiNumber: 3, components: 'SERVICE BRAKES, AIR,FUEL SYSTEM, GASOLINE' }),
  complaint({ odiNumber: 4, components: 'AIR BAGS,SEAT BELTS' }),
];

type BreakdownOut = {
  totalCount: number;
  componentBreakdown: { component: string; count: number }[];
};

const FILTERED_ZERO_NOTICE =
  'The vehicle has complaints, but none match the component filter. Omit component to see every component on file for this vehicle.';

const NO_COMPLAINTS_NOTICE =
  'No complaints found. This vehicle may have no complaints on file, or NHTSA may list them under another model name. List the names with nhtsa_lookup_vehicles operation="dataset_models" for this make and model year, then search complaints under each.';

describe('searchComplaints — component names containing ", " (#46)', () => {
  it('keeps every name whole in the breakdown, and no row exceeds totalCount', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(ACCORD_COMPLAINTS);

    const result = await runToolContract(searchComplaints, ACCORD);

    const out = result.structuredContent as BreakdownOut;
    expect(out.totalCount).toBe(4);
    expect(out.componentBreakdown.map((b) => [b.component, b.count])).toEqual([
      ['SERVICE BRAKES, HYDRAULIC', 2],
      ['SERVICE BRAKES', 1],
      ['SERVICE BRAKES, AIR', 1],
      ['FUEL SYSTEM, GASOLINE', 1],
      ['AIR BAGS', 1],
      ['SEAT BELTS', 1],
    ]);
    for (const row of out.componentBreakdown) expect(row.count).toBeLessThanOrEqual(4);
    const text = readerText(result.content);
    expect(text).toContain('SERVICE BRAKES, HYDRAULIC: 2 complaints');
    expect(text).not.toMatch(/^HYDRAULIC:/m);
  });

  it.each([
    ['SERVICE BRAKES, HYDRAULIC', [2, 1]],
    ['hydraulic', [2, 1]],
    ['SERVICE BRAKES', [3, 2, 1]],
    ['FUEL SYSTEM, GASOLINE', [3]],
  ] as const)('matches %j within each name, case-insensitively', async (component, odiNumbers) => {
    mockService.getComplaintsByVehicle.mockResolvedValue(ACCORD_COMPLAINTS);

    const result = await runToolContract(searchComplaints, { ...ACCORD, component });

    const out = result.structuredContent as BreakdownOut & { complaints: { odiNumber: number }[] };
    expect(out.complaints.map((c) => c.odiNumber).sort((a, b) => b - a)).toEqual([...odiNumbers]);
    expect(out.totalCount).toBe(odiNumbers.length);
    for (const row of out.componentBreakdown) {
      expect(row.count).toBeLessThanOrEqual(out.totalCount);
    }
    expect(result.structuredContent).not.toHaveProperty('notice');
  });

  it('matches within one name, never across the bare comma that joins two', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(ACCORD_COMPLAINTS);

    const result = await runToolContract(searchComplaints, {
      ...ACCORD,
      component: 'HYDRAULIC,SERVICE BRAKES',
    });

    expect(result.structuredContent).toMatchObject({ totalCount: 0, notice: FILTERED_ZERO_NOTICE });
  });

  it('gives a filter that excludes every complaint its own notice and a neutral empty line', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(ACCORD_COMPLAINTS);

    const result = await runToolContract(searchComplaints, { ...ACCORD, component: 'STEERING' });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      returned: 0,
      componentBreakdown: [],
      complaints: [],
      notice: FILTERED_ZERO_NOTICE,
    });
    const text = readerText(result.content);
    expect(text).toContain('No complaints found matching the search criteria.');
    expect(text).toContain(FILTERED_ZERO_NOTICE);
    expect(text).not.toContain('nhtsa_lookup_vehicles');
  });

  it('keeps the model-name notice for a vehicle with no complaints, filter or not', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue([]);

    const result = await runToolContract(searchComplaints, { ...ACCORD, component: 'STEERING' });

    expect(result.structuredContent).toMatchObject({ totalCount: 0, notice: NO_COMPLAINTS_NOTICE });
    const text = readerText(result.content);
    expect(text).toContain('No complaints found matching the search criteria.');
    expect(text).toContain(NO_COMPLAINTS_NOTICE);
    expect(text).not.toContain(FILTERED_ZERO_NOTICE);
  });

  it('composes the clamp ahead of the filtered-zero notice', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(ACCORD_COMPLAINTS);

    const result = await runToolContract(searchComplaints, {
      ...ACCORD,
      component: 'STEERING',
      limit: 51,
    });

    expect(result.structuredContent).toMatchObject({
      notice: `limit 51 exceeds the maximum of 50; returned 0. ${FILTERED_ZERO_NOTICE}`,
    });
  });
});

const CAMRY = { make: 'Toyota', model: 'Camry', modelYear: 2020 } as const;

describe('searchComplaints — narratives and outcomes', () => {
  const rows = [
    {
      odiNumber: 1,
      components: 'ENGINE,AIR BAGS',
      summary: 'Rod bearing worn',
      crash: true,
      fire: true,
      numberOfInjuries: 3,
      dateComplaintFiled: '2021-01-01',
    },
    {
      odiNumber: 2,
      components: 'ENGINE',
      summary: 'Bearing on a rod',
      numberOfDeaths: 2,
      dateComplaintFiled: '2021-02-01',
    },
    { odiNumber: 3, components: 'ENGINE', summary: 'rod bearing', crash: true },
    { odiNumber: 4, components: 'ENGINE', summary: 'bearing', fire: true },
    { odiNumber: 5, components: 'BRAKES', summary: 'rod bearing', fire: true },
    {
      odiNumber: 6,
      components: 'ENGINE',
      summary: 'rod bearing',
      fire: false,
      numberOfInjuries: 0,
    },
    { odiNumber: 7, components: 'ROD BEARING' },
  ];
  beforeEach(() => {
    mockService.getComplaintsByVehicle.mockResolvedValue(rows);
  });

  it.each([0, 1, 2])('counts all matching reports once at offset %i', async (offset) => {
    const result = await runToolContract(searchComplaints, {
      ...CAMRY,
      query: ' Bearing rod ',
      severity: ['death', 'fire', 'crash', 'fire'],
      component: 'eng',
      dateRange: { after: '2021-01-01' },
      limit: 1,
      offset,
    });
    const echo =
      'Toyota Camry 2020 component=eng query=Bearing rod severity=death,fire,crash dateRange(after=2021-01-01)';
    expect(result.structuredContent).toMatchObject({
      totalCount: 2,
      crashCount: 1,
      fireCount: 1,
      injuryCount: 3,
      deathCount: 2,
      componentBreakdown: [
        { component: 'ENGINE', count: 2 },
        { component: 'AIR BAGS', count: 1 },
      ],
      complaints: offset === 2 ? [] : [{ odiNumber: 2 - offset }],
      effectiveQuery: echo,
      notice: expect.stringContaining('Excluded 1 complaint'),
    });
    const text = readerText(result.content);
    expect(text).toContain('2 complaint(s) (1 crash, 1 fire, 3 injuries, 2 deaths)');
    expect(text).toContain(echo);
    expect(text).toContain('Excluded 1 complaint');
    if (offset === 2) expect(text).toContain('try a smaller offset');
  });

  it.each([
    [{ query: '“rod bearing”' }, 4],
    [{ query: 'rod "bearing' }, 5],
    [{ query: ' ', severity: [] }, 7],
    [{ severity: ['crash'] }, 2],
    [{ severity: ['fire'] }, 3],
    [{ severity: ['injury'] }, 1],
    [{ severity: ['death'] }, 1],
    [{ severity: ['injury', 'fire', 'injury'] }, 3],
  ] satisfies [Partial<z.input<typeof searchComplaints.input>>, number][])(
    'matches %j before paging',
    async (filter, count) => {
      const result = await runToolContract(searchComplaints, { ...CAMRY, ...filter });
      expect(result.structuredContent).toMatchObject({ totalCount: count });
      expect(readerText(result.content)).toContain(`${count} complaint(s)`);
    },
  );

  it('normalizes request and comparison typography without rewriting the source', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue([
      { components: 'AIR‑BAGS', summary: 'Owner’s manual', fire: true },
    ]);
    const result = await runToolContract(searchComplaints, {
      ...CAMRY,
      model: 'F‑150',
      component: 'AIR-BAGS',
      query: "owner's",
    });
    expect(result.structuredContent).toMatchObject({
      effectiveQuery: "Toyota F-150 2020 component=AIR-BAGS query=owner's",
      complaints: [{ components: 'AIR‑BAGS', summary: 'Owner’s manual' }],
    });
    expect(readerText(result.content)).toContain('Owner’s manual');
  });

  it.each([
    [{ query: '“”' }, 'Supply words'],
    [{ query: 'no match' }, 'fewer terms'],
    [{ severity: ['death'], component: 'BRAKES' }, 'severity'],
    [{ query: 'rod', severity: ['death'], component: 'BRAKES' }, 'component'],
  ] satisfies [Partial<z.input<typeof searchComplaints.input>>, string][])(
    'explains no matches for %j with zeros and clamp',
    async (filter, guidance) => {
      const result = await runToolContract(searchComplaints, { ...CAMRY, ...filter, limit: 51 });
      expect(result.structuredContent).toMatchObject({
        totalCount: 0,
        crashCount: 0,
        fireCount: 0,
        injuryCount: 0,
        deathCount: 0,
        notice: expect.stringContaining(guidance),
      });
      const text = readerText(result.content);
      expect(text).toContain('0 complaint(s) (0 crashes, 0 fires, 0 injuries, 0 deaths)');
      expect(text).toContain(guidance);
      expect(text).toContain('limit 51 exceeds');
      expect(text).not.toContain('dataset_models');
    },
  );

  it('keeps vehicle spelling guidance with both filters', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue([]);
    const result = await runToolContract(searchComplaints, {
      ...CAMRY,
      query: 'stall',
      severity: ['fire'],
    });
    expect(result.structuredContent).toMatchObject({ notice: NO_COMPLAINTS_NOTICE });
    expect(readerText(result.content)).toContain(NO_COMPLAINTS_NOTICE);
  });

  it('rejects invalid outcomes before fetching', async () => {
    const result = await runToolContract<AnyToolDefinition>(searchComplaints, {
      ...CAMRY,
      severity: ['fatal'],
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_arguments' } },
    });
    expect(readerText(result.content)).toContain('severity');
    expect(mockService.getComplaintsByVehicle).not.toHaveBeenCalled();
  });
});

describe('searchComplaints — filing dates (#69)', () => {
  const rows = [
    complaint({
      odiNumber: 1,
      dateComplaintFiled: '2021-02-01',
      components: 'ENGINE,SERVICE BRAKES, HYDRAULIC',
    }),
    complaint({ odiNumber: 2, dateComplaintFiled: '2021-02-02' }),
    complaint({ odiNumber: 3, dateComplaintFiled: '2021-02-03', fire: true }),
    complaint({ odiNumber: 4, dateComplaintFiled: undefined }),
    complaint({ odiNumber: 5, dateComplaintFiled: '2021-02-29' }),
    complaint({ odiNumber: 6, dateComplaintFiled: undefined, components: 'AIR BAGS' }),
  ];
  const query = { ...CAMRY, component: 'engine' };

  it('keeps undated reports without a filing window', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(rows);
    const result = await runToolContract(searchComplaints, query);
    expect(result.structuredContent).toMatchObject({
      totalCount: 5,
      effectiveQuery: 'Toyota Camry 2020 component=engine',
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(readerText(result.content)).toContain('ENGINE: 5 complaints');
  });

  it('ignores blank bounds', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(rows);
    const result = await runToolContract(searchComplaints, {
      ...query,
      dateRange: { after: ' ', before: '' },
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 5,
      effectiveQuery: 'Toyota Camry 2020 component=engine',
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(readerText(result.content)).not.toContain('dateRange');
  });

  it.each([0, 1, 2])(
    'filters filings before aggregation and paging at offset %i',
    async (offset) => {
      mockService.getComplaintsByVehicle.mockResolvedValue(rows);
      const result = await runToolContract(searchComplaints, {
        ...query,
        dateRange: { after: ' 2021-02-01 ', before: '2021-02-02' },
        offset,
        limit: 1,
      });
      const effectiveQuery =
        'Toyota Camry 2020 component=engine dateRange(after=2021-02-01, before=2021-02-02)';
      const unknown = 'Excluded 2 complaints with unknown filing dates.';
      expect(result.structuredContent).toMatchObject({
        effectiveQuery,
        totalCount: 2,
        returned: offset === 2 ? 0 : 1,
        complaints: offset === 2 ? [] : [{ odiNumber: 2 - offset }],
        componentBreakdown: [
          { component: 'ENGINE', count: 2, fireCount: 0 },
          { component: 'SERVICE BRAKES, HYDRAULIC', count: 1 },
        ],
        notice: expect.stringContaining(unknown),
      });
      const text = readerText(result.content);
      expect(text).toContain(effectiveQuery);
      expect(text).toContain(unknown);
      expect(text).toContain('ENGINE: 2 complaints (0 crashes, 0 fires');
      expect(text).toContain('SERVICE BRAKES, HYDRAULIC: 1 complaint');
      if (offset === 2) {
        expect(result.structuredContent).toMatchObject({
          notice: expect.stringContaining('try a smaller offset'),
        });
        expect(text).toContain('try a smaller offset');
      } else expect(text).toContain(`#${2 - offset} —`);
    },
  );

  it.each([
    [[], NO_COMPLAINTS_NOTICE],
    [[rows[5]], 'none match the component filter'],
    [[rows[1]], 'filing date range'],
    [[rows[3]], 'Excluded 1 complaint with an unknown filing date. Omit dateRange'],
  ] as const)('explains a filtered zero for %j', async (records, message) => {
    mockService.getComplaintsByVehicle.mockResolvedValue(records);
    const result = await runToolContract(searchComplaints, {
      ...query,
      dateRange: { before: '2021-02-01' },
    });
    const effectiveQuery = 'Toyota Camry 2020 component=engine dateRange(before=2021-02-01)';
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      effectiveQuery,
      notice: expect.stringContaining(message),
    });
    const text = readerText(result.content);
    expect(text).toContain(message);
    expect(text).toContain(effectiveQuery);
    if (!message.includes('unknown')) expect(text).not.toContain('unknown');
    else expect(text).not.toContain('Broaden');
  });

  it('fills a capped page from a lower bound alone', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(filedDaily(60));
    const result = await runToolContract(searchComplaints, {
      ...CAMRY,
      dateRange: { after: '2020-01-10', before: ' ' },
      limit: 51,
    });
    const effectiveQuery = 'Toyota Camry 2020 dateRange(after=2020-01-10)';
    expect(result.structuredContent).toMatchObject({
      totalCount: 51,
      returned: 50,
      effectiveQuery,
      notice: 'limit 51 exceeds the maximum of 50; returned 50 — continue at offset=50.',
    });
    expect(readerText(result.content)).toContain(effectiveQuery);
    expect(readerText(result.content)).toContain('returned 50 of 51');
  });

  it.each([
    [{ after: '2021-02-29' }, 'invalid_date', 'YYYY-MM-DD'],
    [{ after: '2021-02-02', before: '2021-02-01' }, 'inverted_date_range', 'omit a bound'],
  ] as const)('rejects %j before fetching', async (dateRange, reason, hint) => {
    const result = await runToolContract(searchComplaints, { ...CAMRY, dateRange });
    expect(mockService.getComplaintsByVehicle).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason, recovery: { hint: expect.stringContaining(hint) } },
      },
    });
    const text = readerText(result.content);
    expect(text).toContain(reason);
    expect(text).toContain(hint);
  });
});

describe('searchComplaints — incident dates (#104)', () => {
  const rows = [
    complaint({ odiNumber: 1, dateOfIncident: '2021-01-03', numberOfInjuries: 2 }),
    complaint({
      odiNumber: 2,
      dateOfIncident: '2021-01-02',
      dateComplaintFiled: '2021-02-03',
      fire: true,
    }),
    complaint({ odiNumber: 3, dateOfIncident: '2021-01-01' }),
    complaint({ odiNumber: 4, dateOfIncident: undefined }),
    complaint({ odiNumber: 5, dateOfIncident: '2021-02-29' }),
    complaint({
      odiNumber: 6,
      dateOfIncident: undefined,
      unreliableIncidentDate: { reported: '1016-01-01', reason: 'predates_model_year' },
    }),
    complaint({ odiNumber: 7, dateOfIncident: undefined, dateComplaintFiled: undefined }),
    complaint({ odiNumber: 8, dateOfIncident: undefined, components: 'AIR BAGS' }),
  ];
  const filters = { ...CAMRY, component: 'engine', dateRange: { after: '2021-02-01' } };
  beforeEach(() => {
    mockService.getComplaintsByVehicle.mockResolvedValue(rows);
  });

  it('keeps undated and contradicted reports without incident bounds', async () => {
    const result = await runToolContract(searchComplaints, filters);
    expect(result.structuredContent).toMatchObject({
      totalCount: 6,
      notice: 'Excluded 1 complaint with an unknown filing date.',
    });
    expect(readerText(result.content)).toContain('Unreliable (predates_model_year)');
  });

  it.each([0, 1, 2])(
    'filters filings then incidents before aggregation at offset %i',
    async (offset) => {
      const result = await runToolContract(searchComplaints, {
        ...filters,
        query: 'Issue',
        incidentDateRange: { after: ' 2021-01-02 ', before: '2021-01-03' },
        limit: 1,
        offset,
      });
      const echo =
        'Toyota Camry 2020 component=engine query=Issue dateRange(after=2021-02-01) incidentDateRange(after=2021-01-02, before=2021-01-03)';
      const excluded =
        'Excluded 1 complaint with an unknown filing date. Excluded 2 complaints with unknown incident dates. Excluded 1 complaint with an unreliable incident date.';
      expect(result.structuredContent).toMatchObject({
        totalCount: 2,
        injuryCount: 2,
        fireCount: 1,
        effectiveQuery: echo,
        notice: expect.stringContaining(excluded),
        componentBreakdown: [{ component: 'ENGINE', count: 2, fireCount: 1, injuryCount: 2 }],
        complaints: offset === 2 ? [] : [{ odiNumber: 2 - offset }],
      });
      const text = readerText(result.content);
      expect(text).toContain(echo);
      expect(text).toContain(excluded);
      expect(text).toContain('ENGINE: 2 complaints (0 crashes, 1 fire, 2 injuries');
      expect(text).toContain(offset === 2 ? 'try a smaller offset' : `#${2 - offset} —`);
    },
  );

  it.each([
    [{ after: ' ', before: '' }, 6],
    [{ before: '2021-01-02' }, 2],
    [{ after: '2021-01-03' }, 1],
    [{ after: '2021-01-02', before: '2021-01-02' }, 1],
  ] as const)('applies inclusive bounds %j', async (incidentDateRange, count) => {
    const result = await runToolContract(searchComplaints, { ...filters, incidentDateRange });
    expect(result.structuredContent).toMatchObject({ totalCount: count });
    const text = readerText(result.content);
    expect(text).toContain(`${count} complaint(s)`);
    if (count === 6) expect(text).not.toContain('incidentDateRange');
  });

  it.each([
    [{ component: 'WHEELS' }, 'none match the component filter'],
    [{ dateRange: { after: '2021-02-04' } }, 'filing date range'],
    [{ severity: ['fire'] }, 'incident date range'],
    [{ component: 'AIR BAGS' }, 'Omit incidentDateRange'],
  ] satisfies [Partial<z.input<typeof searchComplaints.input>>, string][])(
    'explains which filter ran out for %j',
    async (extra, guidance) => {
      const result = await runToolContract(searchComplaints, {
        ...filters,
        ...extra,
        incidentDateRange: { before: '2020-12-31' },
      });
      expect(result.structuredContent).toMatchObject({
        totalCount: 0,
        notice: expect.stringContaining(guidance),
      });
      expect(readerText(result.content)).toContain(guidance);
    },
  );

  it.each([
    [{ before: '2021-02-29' }, 'invalid_date'],
    [{ after: '2021-01-03', before: '2021-01-02' }, 'inverted_date_range'],
  ] as const)('rejects incident bounds %j before fetching', async (incidentDateRange, reason) => {
    const result = await runToolContract(searchComplaints, { ...filters, incidentDateRange });
    expect(mockService.getComplaintsByVehicle).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason, recovery: { hint: expect.any(String) } } },
    });
    expect(readerText(result.content)).toContain(reason);
    expect(readerText(result.content)).toContain('incidentDateRange');
  });
});

/** `count` complaints filed a day apart, so the date-descending page runs odiNumber count-1 → 0. */
function filedDaily(count: number) {
  return Array.from({ length: count }, (_, i) =>
    complaint({
      odiNumber: i,
      dateComplaintFiled: new Date(Date.UTC(2020, 0, 1 + i)).toISOString().slice(0, 10),
    }),
  );
}

describe('searchComplaints — over-cap limit (#53)', () => {
  it('advertises a whole-number limit with no maximum', () => {
    expect(z.toJSONSchema(searchComplaints.input, { io: 'input' }).properties?.limit).toEqual({
      type: 'number',
      minimum: 1,
      multipleOf: 1,
      description: expect.stringContaining('at most 50'),
    });
  });

  it('clamps limit 51 to a 50-row page and names the next offset', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(filedDaily(60));

    const result = await runToolContract(searchComplaints, { ...CAMRY, limit: 51 });

    expect(result.isError).not.toBe(true);
    const out = result.structuredContent as { complaints: { odiNumber: number }[] };
    expect(out).toMatchObject({
      totalCount: 60,
      returned: 50,
      offset: 0,
      limit: 50,
      notice: 'limit 51 exceeds the maximum of 50; returned 50 — continue at offset=50.',
    });
    expect(out.complaints.map((c) => c.odiNumber)).toEqual(
      Array.from({ length: 50 }, (_, i) => 59 - i),
    );
    expect(readerText(result.content)).toContain(
      'limit 51 exceeds the maximum of 50; returned 50 — continue at offset=50.',
    );
  });

  it('names no next offset when the clamped page reaches the end', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(filedDaily(30));

    const result = await runToolContract(searchComplaints, { ...CAMRY, limit: 51 });

    expect(result.structuredContent).toMatchObject({
      totalCount: 30,
      returned: 30,
      limit: 50,
      notice: 'limit 51 exceeds the maximum of 50; returned 30.',
    });
    expect(readerText(result.content)).not.toContain('offset=');
  });

  it('composes the clamp and an out-of-range offset into one notice', async () => {
    mockService.getComplaintsByVehicle.mockResolvedValue(filedDaily(3));

    const result = await runToolContract(searchComplaints, { ...CAMRY, limit: 51, offset: 9000 });

    expect(result.structuredContent).toMatchObject({
      returned: 0,
      limit: 50,
      notice: expect.stringMatching(
        /^limit 51 exceeds the maximum of 50; returned 0\. .*offset 9000, limit 50.*try a smaller offset/,
      ),
    });
    const text = readerText(result.content);
    expect(text.split('exceeds the maximum of 50').length - 1).toBe(1);
    expect(text.split('try a smaller offset').length - 1).toBe(1);
  });

  it('rejects limit 51 with limit_too_large naming the cap when clamping is off', async () => {
    serverConfig.clampLimits = false;

    const result = await runToolContract(searchComplaints, { ...CAMRY, limit: 51 });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: 'limit 51 exceeds the maximum of 50.',
        data: { reason: 'limit_too_large', recovery: { hint: expect.stringContaining('50') } },
      },
    });
    expect(readerText(result.content)).toContain('limit 51 exceeds the maximum of 50.');
    expect(mockService.getComplaintsByVehicle).not.toHaveBeenCalled();
  });

  it('serves a limit at the cap unchanged when clamping is off', async () => {
    serverConfig.clampLimits = false;
    mockService.getComplaintsByVehicle.mockResolvedValue(filedDaily(60));

    const result = await runToolContract(searchComplaints, { ...CAMRY, limit: 50 });

    expect(result.structuredContent).toMatchObject({ returned: 50, limit: 50 });
    expect(result.structuredContent).not.toHaveProperty('notice');
  });
});

/** ODI 10722035's `*DUH*`, plus the line-leading `1. ` and the entity NHTSA narratives carry. */
const NARRATIVE = [
  'TWO ALERTS APPEARED (SERVICE POWER STEERING *DUH*, AND SOMETHING ABOUT THE TERRAIN MANAGEMENT',
  '1. THE WHEEL LOCKED &#8805; TWICE',
  '- `CODE` <tag> [x](y) &amp; _u_',
  '# HEADING ###',
].join('\n');

describe('searchComplaints — upstream text renders as itself (#59)', () => {
  it('reads back every upstream string in content[] as structuredContent carries it', async () => {
    const componentA = hostile('- ', 'componentA');
    const componentB = hostile('# ', 'componentB');
    const reported = {
      odiNumber: 10722035,
      dateOfIncident: hostile('1. ', 'incident'),
      dateComplaintFiled: hostile('# ', 'filed'),
      vin: hostile('- ', 'vin'),
      components: `${componentA},${componentB}`,
      summary: NARRATIVE,
      crash: false,
      fire: false,
      numberOfInjuries: 0,
      numberOfDeaths: 0,
    };
    const contradicted = {
      odiNumber: 10877133,
      unreliableIncidentDate: {
        reported: hostile('- ', 'reported'),
        reason: 'predates_model_year' as const,
      },
      dateComplaintFiled: '2016-06-28',
      components: componentB,
    };
    mockService.getComplaintsByVehicle.mockResolvedValue([reported, contradicted]);

    const result = await runToolContract(searchComplaints, CAMRY);

    expect(result.structuredContent).toMatchObject({
      componentBreakdown: [
        { component: componentB, count: 2 },
        { component: componentA, count: 1 },
      ],
      complaints: [reported, contradicted],
    });
    expect(readerText([result.content[0]!])).toBe(
      [
        '2 complaint(s) (0 crashes, 0 fires, 0 injuries, 0 deaths)',
        'Component Breakdown',
        `${componentB}: 2 complaints (0 crashes, 0 fires, 0 injuries, 0 deaths)`,
        `${componentA}: 1 complaint (0 crashes, 0 fires, 0 injuries, 0 deaths)`,
        'Recent Complaints (returned 2 of 2, offset 0, limit 20, date-descending)',
        `#10722035 — ${reported.dateOfIncident} (filed ${reported.dateComplaintFiled})`,
        'Reported: Crash: no | Fire: no | Injuries: 0 | Deaths: 0',
        `VIN: ${reported.vin}`,
        `Components: ${reported.components}`,
        NARRATIVE,
        `#10877133 — Unreliable (predates_model_year) — NHTSA reported ${contradicted.unreliableIncidentDate.reported}, which predates the vehicle model year (filed 2016-06-28)`,
        `Components: ${componentB}`,
        'Not available',
      ].join('\n'),
    );
  });
});
