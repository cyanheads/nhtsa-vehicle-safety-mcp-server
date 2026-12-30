/**
 * @fileoverview Document lookups through the tool contract and the NHTSA fetch boundary.
 * @module tests/mcp-server/tools/definitions/safety-documents
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as config from '@/config/server-config.js';
import { searchBulletins } from '@/mcp-server/tools/definitions/search-bulletins.tool.js';
import { searchInvestigations } from '@/mcp-server/tools/definitions/search-investigations.tool.js';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { documentIndex } from '@/services/nhtsa/safety-documents.js';
import { readerText } from '../../../helpers/content.js';
import { investigationList } from '../../../helpers/investigation-list.js';

const nhtsaId = 'PE22011';
const url = 'https://static.nhtsa.gov/odi/1.pdf';
const title = 'Recall *report*\n# Details';
const docs = [
  { summary: title, url, loadDate: '2025-10-01' },
  { fileName: 'other', url },
  { summary: title, url, loadDate: '2026-02-05T13:00:27Z' },
];
let detail: unknown;
const row = 'PE22011\tHONDA\tCR-V\t2018\tENGINE\tHonda\t20221201\t\t\tTest\tSummary';
const recallRow = (campaignNumber: string, receivedDate: string) => {
  const fields = Array.from({ length: 29 }, () => '');
  fields[1] = campaignNumber;
  fields[2] = 'FORD';
  fields[3] = 'F-150';
  fields[4] = '2020';
  fields[6] = 'ENGINE';
  fields[7] = 'Ford Motor Company';
  fields[15] = receivedDate;
  return fields.join('\t');
};
const upstream = vi.fn(async (url: string) => {
  if (new URL(url).pathname === '/investigations') return investigationList(nhtsaId);
  if (url.endsWith('FLAT_INV.zip')) {
    return new Response(zipSync({ 'FLAT_INV.txt': new TextEncoder().encode(row) }));
  }
  if (url.endsWith('FLAT_RCL_POST_2010.zip')) {
    return new Response(
      zipSync({ 'FLAT_RCL.txt': new TextEncoder().encode(recallRow('24V744000', '20241004')) }),
    );
  }
  if (url.endsWith('FLAT_RCL_PRE_2010.zip')) {
    return new Response(
      zipSync({ 'FLAT_RCL.txt': new TextEncoder().encode(recallRow('00V419001', '20001215')) }),
    );
  }
  if (url.includes('/safetyIssues/'))
    return detail instanceof Response ? detail : Response.json(detail);
  if (url.includes('/recalls/campaignNumber'))
    return Response.json({
      results: ['00V419001', '00V419002'].map((id, i) => ({
        NHTSACampaignNumber: id,
        Manufacturer: 'Ford',
        ReportReceivedDate: i ? '01/02/2001' : '12/15/2000',
      })),
    });
  if (url.includes('_Rpts.zip')) return new Response(null, { status: 404 });
  if (url.includes('/recalls/recallsByVehicle')) return Response.json({ results: [] });
  throw new Error('Unexpected request');
});

beforeEach(() => {
  initNhtsaService();
  vi.stubGlobal('fetch', upstream.mockClear());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const lookup = { nhtsaId, includeDocuments: true };
function investigationDocuments(associatedDocuments: unknown[]) {
  detail = { results: [{ investigations: [{ nhtsaActionNumber: nhtsaId, associatedDocuments }] }] };
}

it('folds separators for the exact ID and its document request', async () => {
  investigationDocuments([]);
  const r = await runToolContract(searchInvestigations, {
    ...lookup,
    nhtsaId: ' PE\t22‐‑‒–—―−- 011',
  });
  expect(r.structuredContent).toMatchObject({
    effectiveQuery: 'nhtsaId="PE22011"',
    investigations: [{ documents: [], documentTotal: 0, documentCount: 0 }],
  });
  expect(readerText(r.content)).toContain('None listed');
  expect(upstream.mock.calls.at(-1)?.[0]).toContain('nhtsaId=PE22011');
});

it('normalizes both requests and pages each matching full campaign independently', async () => {
  detail = {
    results: [
      {
        recalls: [
          { nhtsaCampaignNumber: '00V419001', associatedDocuments: docs },
          { nhtsaCampaignNumber: '00V419002', associatedDocuments: docs.slice(0, 2) },
        ],
      },
    ],
  };
  const r = await runToolContract(searchRecalls, {
    campaignNumber: '00V–\u00a0419',
    includeDocuments: true,
    documentLimit: 1,
    documentOffset: 1,
  });
  expect(r.structuredContent).toMatchObject({
    effectiveQuery: '00V419',
    recalls: [
      { documentTotal: 3, documentCount: 3, documents: [{ postedDate: '2025-10-01' }] },
      { documentTotal: 2, documentCount: 2, documents: [{ title: 'other' }] },
    ],
    notice: expect.stringMatching(/00V419001.*documentOffset=2/),
  });
  const text = readerText(r.content);
  expect(text).toContain('reports are unavailable');
  expect(text).toContain('documentOffset=2');
  expect(text).toContain('other');
  expect(text).not.toContain('2026-02-05');
  expect(upstream.mock.calls.map(([u]) => new URL(u).search)).toEqual(
    expect.arrayContaining(['?campaignNumber=00V419', '?nhtsaId=00V419']),
  );
});

it('filters across title and file name before paging, leaving repeated titles in date order', async () => {
  investigationDocuments(docs.map((d) => ({ ...d, fileName: 'INRD-11.pdf' })));
  const r = await runToolContract(searchInvestigations, {
    ...lookup,
    documentQuery: 'inrd “Recall *report*”',
    documentLimit: 1,
  });
  expect(r.structuredContent).toMatchObject({
    investigations: [
      { documentTotal: 3, documentCount: 2, documents: [{ title, postedDate: '2026-02-05' }] },
    ],
    notice: expect.stringContaining('documentOffset=1'),
  });
  const text = readerText(r.content);
  expect(text).toContain('2 matched of 3 listed');
  expect(text).toContain('documentOffset=1');
  expect(text).toContain(title);
  expect(text).not.toContain('2025-10-01');
});

it.each([
  [{ documentQuery: '"report Recall"' }, 0, 'No documents matched'],
  [{ documentQuery: '""' }, 0, 'No documents matched'],
  [{ documentQuery: '  ', documentOffset: 3 }, 3, 'past the end'],
] as const)(
  'distinguishes an empty page %j from an empty list',
  async (args, documentCount, message) => {
    investigationDocuments(docs);
    const r = await runToolContract(searchInvestigations, { ...lookup, ...args });
    expect(r.structuredContent).toMatchObject({
      investigations: [{ documentTotal: 3, documentCount, documents: [] }],
      notice: expect.stringContaining(message),
    });
    expect(readerText(r.content)).toContain(message);
    expect(readerText(r.content)).not.toContain('None listed');
  },
);

it('pages at 100 by default and clamps once with a continuation at 5000', async () => {
  investigationDocuments(Array.from({ length: 5001 }, () => ({ summary: 'Report', url })));
  for (const [documentLimit, length] of [
    [undefined, 100],
    [5001, 5000],
  ] as const) {
    const r = await runToolContract(searchInvestigations, { ...lookup, documentLimit });
    expect(r.structuredContent).toMatchObject({
      investigations: [
        {
          documentTotal: 5001,
          documentCount: 5001,
          documents: expect.objectContaining({ length }),
        },
      ],
      notice: expect.stringContaining(`documentOffset=${length}`),
    });
    const text = readerText(r.content);
    expect(text.split('Report')).toHaveLength(length + 1);
    expect(text.includes('documentLimit 5001')).toBe(Boolean(documentLimit));
  }
});

it('rejects strict over-cap pages with document recovery before either base request', async () => {
  vi.spyOn(config, 'getServerConfig').mockReturnValue({
    ...config.getServerConfig(),
    clampLimits: false,
  });
  for (const r of [
    await runToolContract(searchInvestigations, { ...lookup, documentLimit: 5001 }),
    await runToolContract(searchRecalls, {
      campaignNumber: '00V419',
      includeDocuments: true,
      documentLimit: 5001,
    }),
  ]) {
    expect(r.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'limit_too_large',
          recovery: { hint: expect.stringContaining('documentOffset') },
        },
      },
    });
    expect(readerText(r.content)).toContain('documentLimit of 5000');
  }
  expect(upstream).not.toHaveBeenCalled();
});

it.each([
  [undefined, 'missing'],
  [[{ url: 'invalid' }], 'unreadable'],
] as const)(
  'distinguishes unavailable list %j from zero links',
  async (associatedDocuments, reason) => {
    detail = {
      results: [{ investigations: [{ nhtsaActionNumber: nhtsaId, associatedDocuments }] }],
    };
    const r = await runToolContract(searchInvestigations, lookup);
    expect(r.structuredContent).toMatchObject({
      totalCount: 1,
      notice: expect.stringContaining(reason),
    });
    expect(r.structuredContent).not.toHaveProperty('investigations.0.documents');
    expect(readerText(r.content)).toContain(reason);
  },
);

it('keeps the other campaign available when one list is incomplete before filtering', async () => {
  detail = {
    results: [
      {
        recalls: [
          {
            nhtsaCampaignNumber: '00V419001',
            associatedDocuments: docs,
            associatedDocumentsCount: 4,
          },
          {
            nhtsaCampaignNumber: '00V419002',
            associatedDocuments: docs,
            associatedDocumentsCount: 3,
          },
        ],
      },
    ],
  };
  const r = await runToolContract(searchRecalls, {
    campaignNumber: '00V419',
    includeDocuments: true,
    documentQuery: 'other',
    documentLimit: 5000,
  });
  expect(r.structuredContent).toMatchObject({
    recalls: [
      { campaignNumber: '00V419001' },
      { documentCount: 1, documentTotal: 3, documents: [{ title: 'other' }] },
    ],
    notice: expect.stringMatching(/00V419001.*incomplete/),
  });
  expect(r.structuredContent).not.toHaveProperty('recalls.0.documentCount');
  expect(readerText(r.content)).toContain('incomplete');
  expect(readerText(r.content)).toContain('1 matched of 3 listed');
  expect(readerText(r.content)).not.toContain('lowered');
});

it('discloses inactive inputs and never requests documents for them', async () => {
  const args = { documentQuery: 'resume', documentOffset: 0, documentLimit: 7000 };
  for (const r of [
    await runToolContract(searchInvestigations, { nhtsaId, ...args }),
    await runToolContract(searchRecalls, {
      campaignNumber: '00V419',
      includeDocuments: false,
      ...args,
    }),
  ]) {
    expect(r.structuredContent).toMatchObject({ notice: expect.stringContaining('no effect') });
    expect(readerText(r.content)).toContain('includeDocuments');
  }
  expect(upstream.mock.calls.some(([u]) => u.includes('safetyIssues'))).toBe(false);
});

it.each([
  { documentQuery: 'resume' },
  { documentQuery: '""' },
  { documentOffset: 1 },
  { documentLimit: 50 },
] as const)(
  'discloses each active document input %j individually without includeDocuments: true',
  async (docArgs) => {
    for (const includeDocuments of [undefined, false] as const) {
      const flag = includeDocuments === undefined ? {} : { includeDocuments };
      for (const r of [
        await runToolContract(searchRecalls, { campaignNumber: '00V419', ...flag, ...docArgs }),
        await runToolContract(searchRecalls, {
          make: 'Honda',
          model: 'CR-V',
          modelYear: 2019,
          ...flag,
          ...docArgs,
        }),
        await runToolContract(searchRecalls, { make: 'Ford', ...flag, ...docArgs }),
        await runToolContract(searchInvestigations, { nhtsaId, ...flag, ...docArgs }),
        await runToolContract(searchInvestigations, { make: 'Honda', ...flag, ...docArgs }),
      ]) {
        expect(r.structuredContent).toMatchObject({
          notice: expect.stringContaining(
            'documentQuery, documentOffset and documentLimit have no effect without includeDocuments: true.',
          ),
        });
        expect(readerText(r.content)).toContain(
          'documentQuery, documentOffset and documentLimit have no effect without includeDocuments: true.',
        );
      }
    }
    expect(upstream.mock.calls.some(([u]) => u.includes('safetyIssues'))).toBe(false);
  },
);

it.each([
  { documentQuery: '' },
  { documentQuery: '   ' },
  { documentQuery: '\u00a0' },
  { documentOffset: 0 },
  { documentQuery: ' \t\u00a0 ', documentOffset: 0 },
] as const)(
  'stays silent for blank documentQuery or zero documentOffset %j when documents are off across all modes',
  async (docArgs) => {
    for (const includeDocuments of [undefined, false] as const) {
      const flag = includeDocuments === undefined ? {} : { includeDocuments };
      for (const r of [
        await runToolContract(searchRecalls, { campaignNumber: '00V419', ...flag, ...docArgs }),
        await runToolContract(searchRecalls, {
          make: 'Honda',
          model: 'CR-V',
          modelYear: 2019,
          ...flag,
          ...docArgs,
        }),
        await runToolContract(searchRecalls, { make: 'Ford', ...flag, ...docArgs }),
        await runToolContract(searchInvestigations, { nhtsaId, ...flag, ...docArgs }),
        await runToolContract(searchInvestigations, { make: 'Honda', ...flag, ...docArgs }),
      ]) {
        const notice = (r.structuredContent as { notice?: string }).notice;
        if (notice !== undefined) expect(notice).not.toContain('no effect');
        expect(readerText(r.content)).not.toContain('no effect');
      }
    }
    expect(upstream.mock.calls.some(([u]) => u.includes('safetyIssues'))).toBe(false);
  },
);

it('keeps includeDocuments: true behavior unchanged for blank query, zero offset and non-ID modes', async () => {
  detail = {
    results: [
      {
        recalls: [
          { nhtsaCampaignNumber: '00V419001', associatedDocuments: docs },
          { nhtsaCampaignNumber: '00V419002', associatedDocuments: [] },
        ],
        investigations: [{ nhtsaActionNumber: nhtsaId, associatedDocuments: docs }],
      },
    ],
  };
  const recallId = await runToolContract(searchRecalls, {
    campaignNumber: '00V419',
    includeDocuments: true,
    documentQuery: '  ',
    documentOffset: 0,
  });
  expect(recallId.structuredContent).toMatchObject({
    recalls: [
      { campaignNumber: '00V419001', documentTotal: 3, documentCount: 3 },
      { campaignNumber: '00V419002', documentTotal: 0, documentCount: 0 },
    ],
  });
  expect(readerText(recallId.content)).not.toContain('no effect');

  const invId = await runToolContract(searchInvestigations, {
    nhtsaId,
    includeDocuments: true,
    documentQuery: '',
    documentOffset: 0,
  });
  expect(invId.structuredContent).toMatchObject({
    investigations: [{ nhtsaId, documentTotal: 3, documentCount: 3 }],
  });
  expect(readerText(invId.content)).not.toContain('no effect');

  const broad = await runToolContract(searchRecalls, {
    make: 'Ford',
    includeDocuments: true,
    documentQuery: 'resume',
    documentOffset: 1,
    documentLimit: 50,
  });
  expect(broad.structuredContent).toMatchObject({
    notice: expect.stringContaining('Use includeDocuments with campaignNumber to list documents.'),
  });
  expect((broad.structuredContent as { notice?: string }).notice).not.toContain('no effect');
  expect(readerText(broad.content)).toContain(
    'Use includeDocuments with campaignNumber to list documents.',
  );
  expect(readerText(broad.content)).not.toContain('no effect');
});

it.each([
  { documentLimit: 0 },
  { documentLimit: 1.2 },
  { documentOffset: -1 },
  { documentOffset: 0.5 },
])('rejects invalid document paging %j', (args) => {
  expect(searchInvestigations.input.safeParse(args).success).toBe(false);
});

it('keeps free text literal, separator-only IDs scoped, and same-day documents in source order', async () => {
  for (const filter of [
    { query: 'PE22-011' },
    { nhtsaId: ' – - ' },
    { nhtsaId: 'PE22011,EA23003' },
  ]) {
    const result = await runToolContract(searchInvestigations, filter);
    expect(result.structuredContent).toMatchObject({ totalCount: 0 });
  }
  detail = {
    results: [
      {
        investigations: [
          {
            nhtsaActionNumber: nhtsaId,
            associatedDocuments: [
              { summary: 'B', url, loadDate: '2025-10-01' },
              { summary: 'A', url, loadDate: '2025-10-01' },
            ],
          },
        ],
      },
    ],
  };
  const result = await runToolContract(searchInvestigations, { nhtsaId, includeDocuments: true });
  expect(result.structuredContent).toMatchObject({
    investigations: [{ documents: [{ title: 'B' }, { title: 'A' }] }],
  });
});

it('returns the investigation summary by default without requesting documents', async () => {
  const result = await runToolContract(searchInvestigations, { nhtsaId });
  expect(result.structuredContent).toMatchObject({
    investigations: [{ nhtsaId, summary: 'Summary' }],
  });
  expect(readerText(result.content)).toContain('Summary');
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(upstream.mock.calls.some(([u]) => u.includes('safetyIssues'))).toBe(false);
});

it('orders dated links first and retains repeated, multiline titles', async () => {
  detail = {
    results: [{ investigations: [{ nhtsaActionNumber: nhtsaId, associatedDocuments: docs }] }],
  };
  const r = await runToolContract(searchInvestigations, {
    nhtsaId: 'pe22011',
    includeDocuments: true,
  });
  expect(r.structuredContent).toMatchObject({
    investigations: [
      {
        documents: [
          { title, url, postedDate: '2026-02-05' },
          { title, url, postedDate: '2025-10-01' },
          { title: 'other', url },
        ],
      },
    ],
  });
  expect(readerText(r.content).split(title)).toHaveLength(3);
  expect(readerText(r.content)).toContain('2026-02-05');
  expect(JSON.stringify(r.content)).toContain(url);
});
it.each([
  { results: [{ investigations: [] }] },
  {
    results: [
      {
        investigations: [
          { nhtsaActionNumber: nhtsaId, associatedDocuments: [], associatedDocumentsCount: 1 },
        ],
      },
    ],
  },
  new Response(null, { status: 404 }),
])('keeps the base record when documents are unavailable', async (body) => {
  detail = body;
  const r = await runToolContract(searchInvestigations, {
    nhtsaId,
    includeDocuments: true,
    limit: 51,
  });
  expect(r.structuredContent).not.toHaveProperty('investigations.0.documents');
  expect(r.structuredContent).not.toHaveProperty('investigations.0.documentTotal');
  expect(r.structuredContent).not.toHaveProperty('investigations.0.documentCount');
  expect(r.structuredContent).toMatchObject({
    totalCount: 1,
    notice: expect.stringContaining('could not be loaded'),
  });
  expect(readerText(r.content)).toContain('exceeds the maximum');
});
it('joins only the surviving full ID and keeps concurrent report warnings', async () => {
  detail = {
    results: [
      {
        recalls: [
          { nhtsaCampaignNumber: '00V419001', associatedDocuments: docs },
          { nhtsaCampaignNumber: '00V419002', associatedDocuments: [] },
        ],
      },
    ],
  };
  const r = await runToolContract(searchRecalls, {
    campaignNumber: '00V419',
    includeDocuments: true,
    dateRange: { after: '2001-01-01' },
  });
  expect(r.structuredContent).toMatchObject({
    totalCount: 1,
    recalls: [{ campaignNumber: '00V419002', documents: [] }],
  });
  expect(readerText(r.content)).toContain('None listed');
  expect(readerText(r.content)).toContain('reports are unavailable');
  expect(upstream.mock.calls.filter(([u]) => u.includes('safetyIssues'))).toHaveLength(1);
});
it('never loads documents for skipped or out-of-mode records', async () => {
  const r = await runToolContract(searchInvestigations, { includeDocuments: true });
  expect(readerText(r.content)).toContain('with nhtsaId');
  await runToolContract(searchInvestigations, { nhtsaId, includeDocuments: true, offset: 1 });
  await runToolContract(searchRecalls, {
    campaignNumber: '00V419',
    includeDocuments: true,
    dateRange: { after: '2005-01-01' },
  });
  const v = await runToolContract(searchRecalls, {
    make: 'Honda',
    model: 'CR-V',
    modelYear: 2019,
    includeDocuments: true,
  });
  expect(readerText(v.content)).toContain('with campaignNumber');
  expect(readerText(v.content)).toContain('dataset_models');
  expect(upstream.mock.calls.some(([u]) => u.includes('safetyIssues'))).toBe(false);
});
it('degrades on deadline but never on caller cancellation', async () => {
  const active = new AbortController().signal;
  const aborted = AbortSignal.abort();
  await expect(documentIndex('recalls', '00V419', active, aborted)).resolves.toEqual(new Map());
  await expect(documentIndex('recalls', '00V419', aborted, active)).rejects.toBe(aborted.reason);
  expect(upstream).not.toHaveBeenCalled();
});

it.each([
  [new TypeError('private transport detail'), JsonRpcErrorCode.ServiceUnavailable],
  [new DOMException('private transport detail', 'TimeoutError'), JsonRpcErrorCode.Timeout],
] as const)(
  'keeps the primary record when reading documents fails with %s',
  async (error, code) => {
    vi.useFakeTimers();
    try {
      let requests = 0;
      vi.stubGlobal('fetch', async (url: string) => {
        if (!url.includes('/safetyIssues/')) return upstream(url);
        requests++;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(error);
            },
          }),
        );
      });
      const results = Promise.all([
        runToolContract(searchInvestigations, { nhtsaId, includeDocuments: true }),
        runToolContract(searchRecalls, { campaignNumber: '00V419', includeDocuments: true }),
        runToolContract(searchBulletins, { nhtsaId: 11037702 }),
      ]);
      await vi.advanceTimersByTimeAsync(3100);
      const [investigation, recall, bulletin] = await results;
      expect(investigation.structuredContent).toMatchObject({
        investigations: [{ nhtsaId }],
        totalCount: 1,
      });
      expect(recall.structuredContent).toMatchObject({ totalCount: 2 });
      for (const result of [investigation, recall]) {
        expect(result.structuredContent).toMatchObject({
          notice: expect.stringMatching(/documents.*could not/i),
        });
        expect(readerText(result.content)).toMatch(/documents.*could not/i);
      }
      expect(bulletin.structuredContent).toMatchObject({ error: { code } });
      expect(JSON.stringify(await results)).not.toContain('private transport detail');
      expect(requests).toBe(9);
    } finally {
      vi.useRealTimers();
    }
  },
);
