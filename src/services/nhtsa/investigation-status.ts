/**
 * @fileoverview Confirm open investigations at refresh and date closures on ID lookups.
 * @module services/nhtsa/investigation-status
 */
import { z } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';

const pageSize = 100;
const statusPage = z.object({
  meta: z.object({
    status: z.literal(200),
    pagination: z.object({
      sort: z.literal('status'),
      order: z.literal('desc'),
      max: z.literal(pageSize),
      offset: z.int().nonnegative(),
      count: z.int().positive(),
      total: z.int().positive(),
    }),
  }),
  results: z.array(
    z.object({
      nhtsaId: z.string().trim().min(1).toUpperCase(),
      status: z.enum(['O', 'C']),
    }),
  ),
});

/**
 * NHTSA ignores status filters. Read the descending prefix until a closed row or
 * the declared end, discarding the whole set on an incomplete or inconsistent page.
 */
export async function openInvestigations(
  fetchPage: (params: URLSearchParams, signal: AbortSignal) => Promise<unknown>,
  deadline: AbortSignal,
): Promise<Set<string> | undefined> {
  const open = new Set<string>();
  let total: number | undefined;
  try {
    for (let offset = 0; ; offset += pageSize) {
      deadline.throwIfAborted();
      const params = new URLSearchParams({
        sort: 'status',
        order: 'desc',
        max: String(pageSize),
        offset: String(offset),
      });
      const page = statusPage.safeParse(await fetchPage(params, deadline));
      if (!page.success || deadline.aborted) return;
      const {
        meta: { pagination },
        results,
      } = page.data;
      total ??= pagination.total;
      if (
        pagination.total !== total ||
        pagination.offset !== offset ||
        pagination.count !== results.length ||
        results.length !== Math.min(pageSize, total - offset)
      )
        return;
      const closed = new Set<string>();
      for (const { nhtsaId, status } of results) {
        if (open.has(nhtsaId) || closed.has(nhtsaId)) return;
        if (status === 'C') closed.add(nhtsaId);
        else if (closed.size) return;
        else open.add(nhtsaId);
      }
      if (closed.size || open.size === total) return open;
    }
  } catch (error) {
    // The signal belongs to the shared refresh. Each caller cancels its own wait.
    if (!deadline.aborted && !(error instanceof McpError)) throw error;
    return;
  }
}

const eastern = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const closedAt = z.iso.datetime({ offset: true });

/** The bulk file reports the US Eastern day of the detail timestamp. */
export function investigationCloseDate(value: unknown): string | undefined {
  const timestamp = closedAt.safeParse(value);
  if (!timestamp.success) return;
  const instant = Date.parse(timestamp.data);
  return Number.isFinite(instant) ? eastern.format(instant) : undefined;
}
