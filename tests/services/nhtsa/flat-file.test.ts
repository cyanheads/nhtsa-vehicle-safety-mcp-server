/**
 * @fileoverview Tests for the NHTSA flat-file loader: streamed rows and their fields, unreadable
 * archives, the process-wide load slot, and the shared, deadline-bounded cache.
 * @module tests/services/nhtsa/flat-file
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { zipSync } from 'fflate';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FlatFileCache, type FlatFileCacheOptions } from '@/services/nhtsa/flat-file.js';

const HOST = 'static.nhtsa.gov';
const FLAT_URL = `https://${HOST}/odi/ffdd/test/FLAT_TEST.zip`;
const OTHER_URL = `https://${HOST}/odi/ffdd/test/FLAT_OTHER.zip`;
const THIRD_URL = `https://${HOST}/odi/ffdd/test/FLAT_THIRD.zip`;

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
  mockFetch.mockRejectedValue(new Error('unmocked fetch'));
});

const encoder = new TextEncoder();

/** A ZIP of one entry holding `text`; level 0 stores it, so input chunks reach the rows as-is. */
function zipOf(text: string, level: 0 | 6 = 6): Uint8Array {
  return zipSync({ 'FLAT.txt': [encoder.encode(text), { level }] });
}

/** A 200 response whose body streams `bytes` in chunks of `chunkBytes`. */
function streamed(bytes: Uint8Array, chunkBytes = bytes.length, onCancel?: () => void): Response {
  let offset = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + chunkBytes));
        offset += chunkBytes;
      },
      cancel() {
        onCancel?.();
      },
    }),
  );
}

/** Serve `respond(url)` for requests to the bulk file host; anything else stays unmocked. */
function serve(respond: (url: string) => Response | Promise<Response>): void {
  mockFetch.mockImplementation((input: string) => {
    if (new URL(input).hostname !== HOST) return Promise.reject(new Error('unmocked fetch'));
    return Promise.resolve(respond(input));
  });
}

/** A response that never arrives; it rejects with the abort reason when the request aborts. */
function stalled(init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) =>
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }),
  );
}

/** A cache whose value is every row of `urls`, each row as its list of fields. */
function rowsCache(
  overrides: Partial<FlatFileCacheOptions<string[][]>> & { urls?: string[] } = {},
): FlatFileCache<string[][]> {
  const { urls = [FLAT_URL], ...options } = overrides;
  return new FlatFileCache<string[][]>({
    label: 'test data',
    timeoutMs: 120_000,
    ttlMs: 60_000,
    load: async (read) => {
      const rows: string[][] = [];
      for (const url of urls) {
        await read(url, (row) =>
          rows.push(Array.from({ length: row.fieldCount }, (_, i) => row.field(i))),
        );
      }
      return rows;
    },
    ...options,
  });
}

/** Let pending promise chains and stream pulls run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('FlatFileCache rows', () => {
  it('splits LF and CRLF lines, skips empty lines, and trims fields as String#trim does', async () => {
    serve(() =>
      streamed(zipOf('A\t B \tC\r\n\r\n\nD\t\tE\n  \t \n F \tG　\r\nlast\tline without a newline')),
    );
    const outOfRange: string[] = [];
    const cache = rowsCache({
      load: async (read) => {
        const rows: string[][] = [];
        await read(FLAT_URL, (row) => {
          rows.push(Array.from({ length: row.fieldCount }, (_, i) => row.field(i)));
          outOfRange.push(row.field(row.fieldCount), row.field(-1));
        });
        return rows;
      },
    });

    expect(await cache.get()).toEqual([
      ['A', 'B', 'C'],
      ['D', '', 'E'],
      ['', ''],
      ['F', 'G'],
      ['last', 'line without a newline'],
    ]);
    expect(new Set(outOfRange)).toEqual(new Set(['']));
  });

  it.each([
    ['stored', 0],
    ['deflated', 6],
  ] as const)(
    'reassembles lines and characters cut at every byte boundary (%s entry)',
    async (_label, level) => {
      // 2-, 3-, and 4-byte UTF-8 sequences, a CRLF, and TABs, delivered one byte per chunk.
      serve(() =>
        streamed(zipOf('ID1\tCafé “quoted” ’s\t€100\r\nID2\t😀 grin\t\nID3\tñ', level), 1),
      );

      expect(await rowsCache().get()).toEqual([
        ['ID1', 'Café “quoted” ’s', '€100'],
        ['ID2', '😀 grin', ''],
        ['ID3', 'ñ'],
      ]);
    },
  );

  it('assembles a line longer than the line buffer across many chunks', async () => {
    const long = 'é'.repeat(150_000); // 300,000 bytes: the buffer must grow more than once
    serve(() => streamed(zipOf(`HEAD\t${long}\tTAIL\nNEXT\n`, 0), 4096));

    const rows = await rowsCache().get();

    expect(rows).toHaveLength(2);
    expect(rows[0]?.[0]).toBe('HEAD');
    expect(rows[0]?.[1]).toBe(long);
    expect(rows[0]?.[2]).toBe('TAIL');
    expect(rows[1]).toEqual(['NEXT']);
  });

  it('parses every line of a deflated file streamed in small chunks', async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => [`R${i}`, `make ${i % 7}`, `naïve ${i}`]);
    serve(() => streamed(zipOf(`${lines.map((l) => l.join('\t')).join('\n')}\n`), 997));

    expect(await rowsCache().get()).toEqual(lines);
  });

  it('reads every entry of the archive in order', async () => {
    serve(() =>
      streamed(
        zipSync({
          'A.txt': encoder.encode('A1\tx\nA2\ty'),
          'B.txt': encoder.encode('B1\tz\n'),
        }),
        64,
      ),
    );

    expect(await rowsCache().get()).toEqual([
      ['A1', 'x'],
      ['A2', 'y'],
      ['B1', 'z'],
    ]);
  });

  it('returns an ISO timestamp only for a valid HTTP Last-Modified header', async () => {
    const readModified = (header?: string) => {
      serve(
        () =>
          new Response(zipOf('ok\t1\n'), header ? { headers: { 'Last-Modified': header } } : {}),
      );
      return new FlatFileCache<string | undefined>({
        label: 'test data',
        timeoutMs: 120_000,
        ttlMs: 60_000,
        load: (read) => read(FLAT_URL, () => {}),
      }).get();
    };

    expect(await readModified('Tue, 29 Dec 2026 12:34:56 GMT')).toBe('2026-12-29T12:34:56.000Z');
    expect(await readModified('Wed, 29 Dec 2026 12:34:56 GMT')).toBeUndefined();
    expect(await readModified('not-a-date')).toBeUndefined();
    expect(await readModified()).toBeUndefined();
  });

  it('drains the entire compressed download before invoking onRow', async () => {
    const bytes = zipOf('row\t1\n'.repeat(200), 0);
    let downloadFinished = false;
    let offset = 0;
    serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (offset >= bytes.length) {
                downloadFinished = true;
                controller.close();
                return;
              }
              controller.enqueue(bytes.slice(offset, offset + 128));
              offset += 128;
            },
          }),
        ),
    );

    let rowsBeforeFinish = 0;
    let totalRows = 0;
    const cache = new FlatFileCache<number>({
      label: 'test data',
      timeoutMs: 120_000,
      ttlMs: 60_000,
      load: async (read) => {
        await read(FLAT_URL, () => {
          if (!downloadFinished) rowsBeforeFinish++;
          totalRows++;
        });
        return totalRows;
      },
    });

    expect(await cache.get()).toBe(200);
    expect(downloadFinished).toBe(true);
    expect(rowsBeforeFinish).toBe(0);
  });
});

describe('FlatFileCache failures', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    return () => {
      vi.useRealTimers();
    };
  });

  it('surfaces an upstream HTTP error and loads after cooldown', async () => {
    serve(() => new Response('Service Unavailable', { status: 503 }));
    const cache = rowsCache();

    const error = await cache.get().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { status: 503 },
    });
    vi.setSystemTime(Date.now() + 60_000);
    serve(() => streamed(zipOf('ok\t1\n')));
    expect(await cache.get()).toEqual([['ok', '1']]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('reports a download the connection drops mid-body as the upstream unavailable', async () => {
    const archive = zipOf('row\t1\n'.repeat(5000), 0);
    const dropped = new TypeError('terminated');
    serve(() => {
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.error(dropped);
              return;
            }
            sent = true;
            controller.enqueue(archive.slice(0, 1024));
          },
        }),
      );
    });
    const cache = rowsCache();

    const error = await cache.get().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect((error as McpError).cause).toBe(dropped);
    vi.setSystemTime(Date.now() + 60_000);
    serve(() => streamed(zipOf('ok\t1\n')));
    expect(await cache.get()).toEqual([['ok', '1']]);
  });

  const valid = zipOf(
    Array.from({ length: 500 }, (_, i) => `ID${i}\tvalue ${(i * 7919) % 10007}\n`).join(''),
  );
  /** The single entry's compressed bytes: after the 30-byte local header, name, and extra field. */
  const header = new DataView(valid.buffer, valid.byteOffset);
  const dataStart = 30 + header.getUint16(26, true) + header.getUint16(28, true);
  const dataEnd = dataStart + header.getUint32(18, true);
  const corrupt = valid.slice();
  corrupt.fill(0xff, dataStart, dataEnd);

  it.each([
    ['an HTML page', () => new Response('<html><body>Down for maintenance</body></html>')],
    ['an empty body', () => new Response(new Uint8Array(0))],
    ['no body', () => new Response(null)],
    ['an archive with no entries', () => streamed(zipSync({}))],
    [
      'an archive cut off inside its entry',
      () => streamed(valid.slice(0, Math.floor((dataStart + dataEnd) / 2)), 64),
    ],
    ['corrupt compressed data', () => streamed(corrupt, 64)],
  ])('rejects %s as an unreadable archive and retries after cooldown', async (_label, body) => {
    serve(body);
    const cache = rowsCache();

    const error = await cache.get().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'NHTSA bulk file FLAT_TEST.zip is not a readable ZIP archive.',
    });
    serve(() => streamed(valid));
    vi.setSystemTime(Date.now() + 59_999);
    await expect(cache.get()).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    vi.setSystemTime(Date.now() + 1);
    expect(await cache.get()).toHaveLength(500);
  });

  it.each([
    ['an empty entry', ''],
    ['an entry of blank lines', '\n\r\n\n'],
  ])(
    'rejects an archive with %s as holding no rows and retries after cooldown',
    async (_label, text) => {
      serve(() => streamed(zipOf(text)));
      const cache = rowsCache();

      const error = await cache.get().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(McpError);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'NHTSA bulk file FLAT_TEST.zip holds no rows.',
      });
      vi.setSystemTime(Date.now() + 60_000);
      serve(() => streamed(zipOf('ok\t1\n')));
      expect(await cache.get()).toEqual([['ok', '1']]);
    },
  );

  it('rethrows a row handler error unchanged and stops inflating remaining rows', async () => {
    const bytes = zipOf('row\t1\n'.repeat(5000), 0);
    let downloadFinished = false;
    let offset = 0;
    serve(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (offset >= bytes.length) {
                downloadFinished = true;
                controller.close();
                return;
              }
              controller.enqueue(bytes.slice(offset, offset + 512));
              offset += 512;
            },
          }),
        ),
    );
    const failure = new Error('row handler failed');
    let calls = 0;
    const cache = rowsCache({
      load: async (read) => {
        await read(FLAT_URL, () => {
          calls++;
          throw failure;
        });
        return [];
      },
    });

    await expect(cache.get()).rejects.toBe(failure);
    expect(downloadFinished).toBe(true);
    expect(calls).toBe(1);
  });

  it('aborts a stalled download on deadline without invoking onRow', async () => {
    vi.useFakeTimers();
    try {
      const bytes = zipOf('row\t1\n'.repeat(200), 0);
      let sentFirst = false;
      mockFetch.mockImplementation((input: string, init: RequestInit) => {
        if (new URL(input).hostname !== HOST) return Promise.reject(new Error('unmocked fetch'));
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!sentFirst) {
                  sentFirst = true;
                  controller.enqueue(bytes.slice(0, 64));
                  return;
                }
                // Simulate a stalled second chunk that honors the fetch abort signal.
                return new Promise<void>((_resolve, reject) => {
                  init.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
                    once: true,
                  });
                });
              },
            }),
          ),
        );
      });
      const onRow = vi.fn();
      const cache = new FlatFileCache<void>({
        label: 'test data',
        timeoutMs: 1_000,
        ttlMs: 60_000,
        load: async (read) => {
          await read(FLAT_URL, onRow);
        },
      });

      const result = cache.get().catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(1_000);

      expect(await result).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: 'Loading test data did not finish within 1 s.',
      });
      expect(onRow).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels the reader when the deadline expires between download chunks', async () => {
    vi.useFakeTimers();
    try {
      const bytes = zipOf('row\t1\n'.repeat(200), 0);
      const cancelled = vi.fn();
      let chunkIndex = 0;
      serve(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (chunkIndex === 0) {
                  chunkIndex++;
                  controller.enqueue(bytes.slice(0, 64));
                  // Expire the load deadline before the consumer checks the chunk.
                  vi.advanceTimersByTime(1_000);
                  return;
                }
                controller.enqueue(bytes.slice(64, 128));
              },
              cancel() {
                cancelled();
              },
            }),
          ),
      );
      const onRow = vi.fn();
      const cache = new FlatFileCache<void>({
        label: 'test data',
        timeoutMs: 1_000,
        ttlMs: 60_000,
        load: async (read) => {
          await read(FLAT_URL, onRow);
        },
      });

      await expect(cache.get()).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: 'Loading test data did not finish within 1 s.',
      });
      expect(cancelled).toHaveBeenCalledTimes(1);
      expect(onRow).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts during inflate when the deadline expires mid-parse', async () => {
    vi.useFakeTimers();
    try {
      serve(() => streamed(zipOf('row\t1\n'.repeat(200), 0), 64));
      let rowsSeen = 0;
      const cache = new FlatFileCache<void>({
        label: 'test data',
        timeoutMs: 1_000,
        ttlMs: 60_000,
        load: async (read) => {
          await read(FLAT_URL, () => {
            rowsSeen++;
            if (rowsSeen === 3) vi.advanceTimersByTime(1_000);
          });
        },
      });

      await expect(cache.get()).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: 'Loading test data did not finish within 1 s.',
      });
      expect(rowsSeen).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts a real-timer multi-chunk inflate on deadline and lets concurrent timers run', async () => {
    vi.useRealTimers();
    const spinMs = (ms: number): void => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        // Busy wait to simulate CPU-bound row work during inflate.
      }
    };
    const totalRows = 2_000;
    const bytes = zipOf('row\t1\n'.repeat(totalRows), 0);
    serve(() => streamed(bytes, Math.ceil(bytes.length / 12)));

    let rowsSeen = 0;
    let concurrentFired = false;
    let concurrentTimer: ReturnType<typeof setTimeout> | undefined;
    const cache = new FlatFileCache<void>({
      label: 'test data',
      timeoutMs: 80,
      ttlMs: 60_000,
      load: async (read) => {
        await read(FLAT_URL, () => {
          rowsSeen++;
          if (rowsSeen === 1) {
            concurrentTimer = setTimeout(() => {
              concurrentFired = true;
            }, 5);
          }
          if (rowsSeen % 200 === 1) spinMs(25);
        });
      },
    });

    try {
      await expect(cache.get()).rejects.toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: 'Loading test data did not finish within 0.08 s.',
      });
      expect(rowsSeen).toBeGreaterThan(0);
      expect(rowsSeen).toBeLessThan(totalRows);
      expect(concurrentFired).toBe(true);
    } finally {
      clearTimeout(concurrentTimer);
    }
  });

  it('slices a single large compressed chunk so concurrent timers fire mid-inflate', async () => {
    vi.useRealTimers();
    const spinMs = (ms: number): void => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        // Busy wait to exceed the yield interval within the first 64 KiB slice.
      }
    };
    const totalRows = 3_200;
    const bytes = zipOf(`${'row\t'}${'x'.repeat(60)}\n`.repeat(totalRows), 0);
    expect(bytes.byteLength).toBeGreaterThan(64 * 1024 * 2);
    serve(() => streamed(bytes, bytes.byteLength));

    let rowsSeen = 0;
    let timerFired = false;
    let observedMidParse = false;
    let concurrentTimer: ReturnType<typeof setTimeout> | undefined;
    const cache = new FlatFileCache<number>({
      label: 'test data',
      timeoutMs: 120_000,
      ttlMs: 60_000,
      load: async (read) => {
        await read(FLAT_URL, () => {
          rowsSeen++;
          if (timerFired) observedMidParse = true;
          if (rowsSeen === 1) {
            concurrentTimer = setTimeout(() => {
              timerFired = true;
            }, 5);
            spinMs(20);
          }
        });
        return rowsSeen;
      },
    });

    try {
      expect(await cache.get()).toBe(totalRows);
      expect(observedMidParse).toBe(true);
    } finally {
      clearTimeout(concurrentTimer);
    }
  });
});

describe('FlatFileCache load slot', () => {
  it('runs one flat-file load at a time, in arrival order', async () => {
    let active = 0;
    let maxActive = 0;
    const firstResponse = Promise.withResolvers<Response>();
    /** Counts a load as active from its request until its body has been read to the end. */
    const tracked = (text: string): Response => {
      const bytes = zipOf(text);
      let sent = false;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              active--;
              controller.close();
              return;
            }
            sent = true;
            controller.enqueue(bytes);
          },
        }),
      );
    };
    mockFetch.mockImplementation((input: string) => {
      if (new URL(input).hostname !== HOST) return Promise.reject(new Error('unmocked fetch'));
      active++;
      maxActive = Math.max(maxActive, active);
      return input === FLAT_URL ? firstResponse.promise : Promise.resolve(tracked(input));
    });

    const first = rowsCache().get();
    await settle();
    const second = rowsCache({ urls: [OTHER_URL] }).get();
    const third = rowsCache({ urls: [THIRD_URL] }).get();
    await settle();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    firstResponse.resolve(tracked('first\t1\n'));
    const values = await Promise.all([first, second, third]);

    expect(maxActive).toBe(1);
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([FLAT_URL, OTHER_URL, THIRD_URL]);
    expect(values[0]).toEqual([['first', '1']]);
    expect(values[1]).toHaveLength(1);
    expect(values[2]).toHaveLength(1);
  });

  it('fails a load whose deadline passes while it waits, then frees the slot after a timed-out load', async () => {
    vi.useFakeTimers();
    try {
      mockFetch.mockImplementation((input: string, init: RequestInit) => {
        if (new URL(input).hostname !== HOST) return Promise.reject(new Error('unmocked fetch'));
        return input === FLAT_URL ? stalled(init) : Promise.resolve(streamed(zipOf('b\t2\n')));
      });
      const holder = rowsCache().get();
      const holderError = holder.catch((e: unknown) => e);
      const waiter = rowsCache({ urls: [OTHER_URL], timeoutMs: 30_000 });
      const waiterError = waiter.get().catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(30_000);

      expect(await waiterError).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: 'Loading test data did not finish within 30 s.',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(90_000);

      expect(await holderError).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: 'Loading test data did not finish within 120 s.',
      });
      expect(await waiter.get()).toEqual([['b', '2']]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('charges a load the time it waited for the slot', async () => {
    vi.useFakeTimers();
    try {
      const firstResponse = Promise.withResolvers<Response>();
      mockFetch.mockImplementation((input: string, init: RequestInit) => {
        if (new URL(input).hostname !== HOST) return Promise.reject(new Error('unmocked fetch'));
        return input === FLAT_URL ? firstResponse.promise : stalled(init);
      });
      const first = rowsCache().get();
      let waiterSettled = false;
      const waiterError = rowsCache({ urls: [OTHER_URL], timeoutMs: 30_000 })
        .get()
        .catch((e: unknown) => e)
        .finally(() => {
          waiterSettled = true;
        });

      await vi.advanceTimersByTimeAsync(20_000);
      firstResponse.resolve(streamed(zipOf('a\t1\n')));
      expect(await first).toEqual([['a', '1']]);

      // 20 s waiting plus 9.999 s fetching: still inside the 30 s deadline.
      await vi.advanceTimersByTimeAsync(9_999);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(waiterSettled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(await waiterError).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        message: 'Loading test data did not finish within 30 s.',
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('frees the slot after a failed load for the next one in line', async () => {
    const firstResponse = Promise.withResolvers<Response>();
    serve((url) => (url === FLAT_URL ? firstResponse.promise : streamed(zipOf('next\tload\n'))));
    const failed = rowsCache()
      .get()
      .catch((e: unknown) => e);
    await settle();
    const next = rowsCache({ urls: [OTHER_URL] }).get();

    firstResponse.resolve(new Response('Bad Gateway', { status: 502 }));

    expect(await failed).toMatchObject({ data: { status: 502 } });
    expect(await next).toEqual([['next', 'load']]);
  });
});

describe('FlatFileCache shared load', () => {
  it('shares one load among concurrent callers and serves the cache afterwards', async () => {
    const response = Promise.withResolvers<Response>();
    serve(() => response.promise);
    const cache = rowsCache();

    const calls = [cache.get(), cache.get(), cache.get()];
    response.resolve(streamed(zipOf('one\tload\n')));
    const [a, b, c] = await Promise.all(calls);

    expect(a).toEqual([['one', 'load']]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(await cache.get()).toBe(a);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('rejects only the caller that aborts; the load finishes for the others', async () => {
    const response = Promise.withResolvers<Response>();
    serve(() => response.promise);
    const cache = rowsCache();
    const leaving = new AbortController();
    const staying = new AbortController();
    const removals = [leaving, staying].map((c) => vi.spyOn(c.signal, 'removeEventListener'));

    const left = cache.get(leaving.signal);
    const stayed = cache.get(staying.signal);
    await settle();
    leaving.abort();

    await expect(left).rejects.toBe(leaving.signal.reason);
    response.resolve(streamed(zipOf('still\there\n')));
    const value = await stayed;
    expect(value).toEqual([['still', 'here']]);
    expect(await cache.get()).toBe(value);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    for (const removal of removals) {
      expect(removal).toHaveBeenCalledWith('abort', expect.any(Function));
    }
  });

  it('starts no load for a caller that has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(rowsCache().get(controller.signal)).rejects.toBe(controller.signal.reason);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('serves the value until ttlMs after its load finished, then loads again', async () => {
    const start = Date.UTC(2026, 0, 1);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      let loads = 0;
      serve(() => {
        loads++;
        clock.mockReturnValue(start + 5_000); // the load finishes 5 s after it started
        return streamed(zipOf(`load\t${loads}\n`));
      });
      const cache = rowsCache({ ttlMs: 60_000 });

      const first = await cache.get();
      clock.mockReturnValue(start + 5_000 + 59_999);
      expect(await cache.get()).toBe(first);

      clock.mockReturnValue(start + 5_000 + 60_000);
      expect(await cache.get()).toBe(first);
      await settle();
      expect(await cache.get()).toEqual([['load', '2']]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('FlatFileCache bounded wait', () => {
  it('keeps a cold 429 classified with Retry-After in whole seconds', async () => {
    serve(() => new Response(null, { status: 429, headers: { 'Retry-After': '180' } }));
    await expect(rowsCache().get()).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { retryAfter: 180 },
    });
  });

  it.each([
    ['180', 180_000],
    ['Thu, 01 Jan 2026 00:02:00 GMT', 120_000],
    ['1', 60_000],
    ['1.5', 60_000],
    ['-2099', 60_000],
    ['2099-01-01', 60_000],
    ['invalid', 60_000],
  ] as const)('holds a cold failure for Retry-After %s and recovers', async (header, delay) => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    try {
      const cache = rowsCache();
      serve(() => new Response(null, { status: 429, headers: { 'Retry-After': header } }));
      await expect(cache.get()).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      serve(() => streamed(zipOf('ok')));
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(await cache.getWithin(30_000)).toMatchObject({
        kind: 'failed',
        error: { code: JsonRpcErrorCode.RateLimited },
      });
      await expect(cache.get()).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await cache.get()).toEqual([['ok']]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps caller metadata off shared and cached HTTP failures', async () => {
    serve(() => new Response(null, { status: 503 }));
    const cache = rowsCache();
    const [first, second] = await Promise.all([cache.getWithin(30_000), cache.getWithin(30_000)]);
    if (first.kind !== 'failed' || !(first.error instanceof McpError) || !first.error.data)
      throw new Error('Expected HTTP failure');
    first.error.data.requestId = 'first-caller';
    for (const other of [second, await cache.getWithin(30_000)]) {
      expect(other).toMatchObject({ kind: 'failed', error: { data: { status: 503 } } });
      expect(other).not.toHaveProperty('error.data.requestId', 'first-caller');
    }
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('serves stale immediately throughout a stalled refresh and its timeout cooldown', async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    try {
      serve(() => streamed(zipOf('first')));
      const cache = rowsCache();
      await cache.get();
      await vi.advanceTimersByTimeAsync(60_000);
      mockFetch.mockImplementation((_url, init) => stalled(init));
      const reads = vi.fn();
      const results = Promise.all(
        Array.from({ length: 5 }, () => cache.getWithin(30_000).then(reads)),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(reads).toHaveBeenCalledTimes(5);
      await results;
      expect(mockFetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(120_000 + 59_999);
      expect(await cache.getWithin(30_000)).toMatchObject({
        kind: 'ready',
        value: [['first']],
        staleNotice: expect.stringContaining('2026-01-01T00:00:00.000Z'),
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      serve(() => streamed(zipOf('second')));
      await vi.advanceTimersByTimeAsync(1);
      expect(await cache.get()).toEqual([['first']]);
      await vi.advanceTimersByTimeAsync(0);
      expect(await cache.getWithin(30_000)).toEqual({ kind: 'ready', value: [['second']] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns the value when the load finishes inside the wait', async () => {
    serve(() => streamed(zipOf('in\ttime\n')));

    expect(await rowsCache().getWithin(30_000)).toEqual({ kind: 'ready', value: [['in', 'time']] });
  });

  it.each([
    ['no caller signal', false],
    ["a caller's live signal", true],
  ])(
    'returns pending when the wait lapses under %s; the load runs on and the next call reads the cache',
    async (_label, withSignal) => {
      vi.useFakeTimers();
      try {
        const response = Promise.withResolvers<Response>();
        mockFetch.mockImplementation((input: string) => {
          if (new URL(input).hostname !== HOST) return Promise.reject(new Error('unmocked fetch'));
          return response.promise;
        });
        const cache = rowsCache();
        const signal = withSignal ? new AbortController().signal : undefined;
        let settled = false;
        const waited = cache.getWithin(30_000, signal).finally(() => {
          settled = true;
        });

        await vi.advanceTimersByTimeAsync(29_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect(await waited).toEqual({ kind: 'pending' });
        const again = vi.fn();
        const second = cache.getWithin(30_000, signal).then(again);
        await vi.advanceTimersByTimeAsync(0);
        const immediate = again.mock.calls.length;
        const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
        expect(init.signal?.aborted).toBe(false);

        response.resolve(streamed(zipOf('loaded\tlater\n')));
        await cache.get();
        await second;
        expect(immediate).toBe(1);
        expect(again).toHaveBeenCalledWith({ kind: 'pending' });
        expect(await cache.getWithin(30_000)).toEqual({
          kind: 'ready',
          value: [['loaded', 'later']],
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('returns failed with the error of a load that fails inside the wait', async () => {
    serve(() => new Response('Bad Gateway', { status: 502 }));

    expect(await rowsCache().getWithin(30_000)).toMatchObject({
      kind: 'failed',
      error: { data: { status: 502 } },
    });
  });

  it("rejects with the caller's abort reason and leaves the load running", async () => {
    const response = Promise.withResolvers<Response>();
    serve(() => response.promise);
    const cache = rowsCache();
    const controller = new AbortController();

    const waited = cache.getWithin(30_000, controller.signal);
    await settle();
    controller.abort();

    await expect(waited).rejects.toBe(controller.signal.reason);
    response.resolve(streamed(zipOf('still\tloading\n')));
    expect(await cache.get()).toEqual([['still', 'loading']]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
