/**
 * @fileoverview Document lookups through the tool contract and the NHTSA fetch boundary.
 * @module tests/mcp-server/tools/definitions/safety-documents
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { zipSync } from 'fflate';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { searchBulletins } from '@/mcp-server/tools/definitions/search-bulletins.tool.js';
import { searchInvestigations } from '@/mcp-server/tools/definitions/search-investigations.tool.js';
import { searchRecalls } from '@/mcp-server/tools/definitions/search-recalls.tool.js';
import { initNhtsaService } from '@/services/nhtsa/nhtsa-service.js';
import { documentIndex } from '@/services/nhtsa/safety-documents.js';
import { readerText } from '../../../helpers/content.js';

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
const upstream = vi.fn(async (url: string) => {
  if (url.endsWith('FLAT_INV.zip')) {
    return new Response(zipSync({ 'FLAT_INV.txt': new TextEncoder().encode(row) }));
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
afterEach(() => vi.unstubAllGlobals());

it('returns the investigation summary by default without requesting documents', async () => {
  const result = await runToolContract(searchInvestigations, { nhtsaId });
  expect(result.structuredContent).toMatchObject({
    investigations: [{ nhtsaId, summary: 'Summary' }],
  });
  expect(readerText(result.content)).toContain('Summary');
  expect(upstream).toHaveBeenCalledTimes(1);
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
