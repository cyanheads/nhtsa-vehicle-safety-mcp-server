/**
 * @fileoverview Shared cache and load slot for NHTSA's CSV files and ZIP archives. The ZIP
 * reader buffers the compressed download before streaming its chunks through inflate and splitting
 * lines and fields at the byte level, so no archive is ever held decompressed as one string and
 * every field a consumer keeps is decoded into a string of its own. Loads take turns through one
 * process-wide slot, and each value built from the files sits behind a shared, deadline-bounded
 * load with a TTL cache.
 * @module services/nhtsa/flat-file
 */

import { McpError, serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import { fetchWithTimeout, requestContextService } from '@cyanheads/mcp-ts-core/utils';
import { Unzip, UnzipInflate } from 'fflate';

/** Recheck published bulk data one day after a successful load. */
export const FLAT_FILE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const SPACE = 0x20;

/** Starting size of the buffer that assembles a line spanning chunks; it doubles as needed. */
const INITIAL_CARRY_BYTES = 64 * 1024;
/** Max compressed bytes pushed to `fflate` between abort checks and event-loop yields. */
const INFLATE_SLICE_BYTES = 64 * 1024;
/** Max synchronous inflate/parse burst before yielding to the macrotask queue. */
const YIELD_INTERVAL_MS = 16;

/**
 * Decodes one field at a time. A string decoded from its own bytes owns its storage, while a
 * `split`, `slice`, or `trim` result of a larger string can reference that string instead (V8
 * sliced strings, JSC substrings) and keep the whole decoded text reachable for as long as the
 * field lives.
 */
const fieldDecoder = new TextDecoder('utf-8');

/** One line of a flat file. Valid only during the `onRow` call that receives it. */
export interface FlatFileRow {
  /**
   * Field `index` (0-based), trimmed as `String.prototype.trim` would, decoded into a fresh
   * string that shares no storage with the file text and is safe to retain. `''` when the
   * field is blank or past the end of the line. Decodes on every call.
   */
  field(index: number): string;
  /** TAB-separated fields on the line, as `line.split('\t').length` counts them. */
  readonly fieldCount: number;
}

/**
 * What {@link FlatFileCache.getWithin} found when its wait ended: the value, a load still
 * running, or the error of a load that failed.
 */
export type BoundedLoad<T> = LoadResult<T> | { kind: 'pending' };

type LoadResult<T> =
  { kind: 'ready'; value: T; staleNotice?: string } | { kind: 'failed'; error: unknown };

/** Returns the file's Last-Modified timestamp in UTC, when supplied, after the complete read. */
export type ReadFlatFile = (
  url: string,
  onRow: (row: FlatFileRow) => void,
) => Promise<string | undefined>;

/** Options for {@link FlatFileCache}. */
export interface FlatFileCacheOptions<T> {
  /** Names the data in the timeout error: `Loading <label> did not finish within <N> s.` */
  label: string;
  /**
   * Use read for TAB-delimited ZIPs or inSlot for other formats. Each file takes
   * its own turn under the same deadline, including time spent waiting.
   */
  load: (
    read: ReadFlatFile,
    inSlot: (consume: (signal: AbortSignal) => Promise<void>) => Promise<void>,
    deadline: AbortSignal,
  ) => Promise<T>;
  /** One deadline for a whole load: every slot wait, download, and parse inside it. */
  timeoutMs: number;
  /**
   * How long a loaded value is fresh, counted from the moment its load finished. A function
   * can recheck a value sooner when an optional part of its load failed.
   */
  ttlMs: number | ((value: T) => number);
}

/** The HTTP client normalizes both forms of Retry-After to whole seconds. */
function retryAtMs(error: unknown): number {
  const seconds = error instanceof McpError ? error.data?.retryAfter : undefined;
  return Date.now() + (typeof seconds === 'number' ? Math.max(60, seconds) : 60) * 1000;
}

/** Keep each caller's error data separate, including when the same failure is replayed. */
function callerError(error: unknown): unknown {
  if (!(error instanceof McpError)) return error;
  return new McpError(error.code, error.message, error.data, {
    cause: error.cause,
    ...(error.literals && { literals: error.literals }),
  });
}

/**
 * A value built from NHTSA flat files, loaded on first use and refreshed after `ttlMs`. Concurrent
 * callers share one pending load. A caller's abort rejects only that caller: the load runs on
 * for the others and for the cache, bounded by its own `timeoutMs` deadline. Expired data
 * remains readable during refresh and through the cooldown after a failure.
 */
export class FlatFileCache<T> {
  private cached: { expiresAt: number; fetchedAt: number; value: T } | undefined;
  private readonly options: FlatFileCacheOptions<T>;
  private pending: Promise<LoadResult<T>> | undefined;
  private failure: { error: unknown; retryAtMs: number } | undefined;
  private waitElapsed = false;

  constructor(options: FlatFileCacheOptions<T>) {
    this.options = options;
  }

  /**
   * The cached value, or the value of the shared load, starting one when none is pending.
   * Rejects with `signal.reason` when `signal` aborts, with a `Timeout` error when the load
   * misses its deadline, and with the load's own error otherwise.
   */
  async get(signal?: AbortSignal, onStale?: (notice: string) => void): Promise<T> {
    const result = await this.read(signal);
    if (result.kind === 'failed') throw result.error;
    if (result.staleNotice) onStale?.(result.staleNotice);
    return result.value;
  }

  private async read(signal?: AbortSignal): Promise<LoadResult<T>> {
    signal?.throwIfAborted();
    const now = Date.now();
    const cached = this.cached;
    if (cached && now < cached.expiresAt) return { kind: 'ready', value: cached.value };
    if (this.failure && now >= this.failure.retryAtMs) this.failure = undefined;
    if (cached) {
      if (!this.failure) this.pending ??= this.refresh();
      return {
        kind: 'ready',
        value: cached.value,
        staleNotice: `${this.options.label} is stale. Last successful load: ${new Date(cached.fetchedAt).toISOString()}.`,
      };
    }
    if (this.failure) return { kind: 'failed', error: callerError(this.failure.error) };
    this.pending ??= this.refresh();
    const pending = this.pending;
    let result: LoadResult<T>;
    if (signal) {
      const cancelled = Promise.withResolvers<never>();
      const onAbort = () => cancelled.reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        result = await Promise.race([pending, cancelled.promise]);
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    } else {
      result = await pending;
    }
    return result.kind === 'failed' ? { kind: 'failed', error: callerError(result.error) } : result;
  }

  /**
   * {@link get}, waiting at most `waitMs` for the shared load. A load still running when the
   * wait lapses resolves `pending` immediately for subsequent bounded callers until that
   * load settles. A failed cold load resolves `failed`
   * with its error. Rejects only with `signal.reason` when `signal` aborts. For callers that
   * degrade instead of failing when the files are slow or unavailable.
   */
  async getWithin(waitMs: number, signal?: AbortSignal): Promise<BoundedLoad<T>> {
    signal?.throwIfAborted();
    if (this.waitElapsed) return { kind: 'pending' };
    /** A timer rather than `AbortSignal.timeout`, so fake timers drive it as they drive the load. */
    const wait = new AbortController();
    const timer = setTimeout(() => {
      this.waitElapsed = true;
      wait.abort();
    }, waitMs);
    try {
      return await this.read(signal ? AbortSignal.any([signal, wait.signal]) : wait.signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (wait.signal.aborted) return { kind: 'pending' };
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** A refresh can outlive every waiter. Settle failures as data even when nobody is waiting. */
  private async refresh(): Promise<LoadResult<T>> {
    try {
      const value = await this.startLoad();
      const { ttlMs } = this.options;
      const fetchedAt = Date.now();
      const expiresAt = fetchedAt + (typeof ttlMs === 'function' ? ttlMs(value) : ttlMs);
      this.cached = { expiresAt, fetchedAt, value };
      return { kind: 'ready', value };
    } catch (error) {
      this.failure = { error, retryAtMs: retryAtMs(error) };
      return { kind: 'failed', error };
    } finally {
      this.pending = undefined;
      this.waitElapsed = false;
    }
  }

  private async startLoad(): Promise<T> {
    const { label, load, timeoutMs } = this.options;
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new DOMException(`Loading ${label} timed out.`, 'TimeoutError')),
      timeoutMs,
    );
    try {
      return await load(
        (url, onRow) =>
          loadSlot.run(deadline.signal, (signal) => streamRows(url, onRow, signal, timeoutMs)),
        (consume) => loadSlot.run(deadline.signal, consume),
        deadline.signal,
      );
    } catch (error) {
      if (!deadline.signal.aborted) throw error;
      throw timeout(`Loading ${label} did not finish within ${timeoutMs / 1000} s.`, undefined, {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * One flat-file load at a time, process-wide. A load inflates a file of several hundred
 * megabytes and holds its working set until the parse ends, so taking turns bounds peak memory
 * by the largest single load rather than the sum of concurrent ones. Waiters are served in
 * arrival order; a waiter whose signal aborts leaves the queue.
 */
class LoadSlot {
  private held = false;
  private readonly waiters = new Set<() => void>();

  async run<T>(signal: AbortSignal, consume: (signal: AbortSignal) => Promise<T>): Promise<T> {
    await this.acquire(signal);
    try {
      return await consume(signal);
    } finally {
      this.release();
    }
  }

  private async acquire(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.held) {
      this.held = true;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        this.waiters.delete(grant);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.waiters.add(grant);
    });
  }

  /** Hand the slot to the longest waiter, or free it. */
  private release(): void {
    const [next] = this.waiters;
    if (next === undefined) {
      this.held = false;
      return;
    }
    this.waiters.delete(next);
    next();
  }
}

const loadSlot = new LoadSlot();

/**
 * Yield one turn on the macrotask queue so timers (including load deadlines) and concurrent
 * requests can run; cleans up its timer immediately if `signal` aborts first.
 */
function yieldMacrotask(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, 0);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Download the ZIP at `url` in full before inflating, then stream the buffered archive chunks
 * through inflate in bounded slices and pass every non-empty line of each entry to `onRow`.
 * Draining the HTTP body first keeps slow row parsing from stalling Node's HTTP/2 download stream
 * while keeping inflated text streamed chunk by chunk and yielding between bursts so timers and
 * concurrent requests stay responsive. Rejects with `ServiceUnavailable` when the body does not
 * unzip into at least one complete entry, or when its entries hold no line; an error thrown by
 * `onRow` propagates unchanged and stops inflating remaining rows.
 */
async function streamRows(
  url: string,
  onRow: (row: FlatFileRow) => void,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | undefined> {
  const fileName = url.slice(url.lastIndexOf('/') + 1);
  const res = await fetchWithTimeout(
    url,
    // `signal` carries the load's deadline and fires no later than this one.
    timeoutMs,
    requestContextService.createRequestContext({
      operation: 'readFlatFile',
      additionalContext: { file: fileName },
    }),
    { signal },
  );
  if (!res.body) throw unreadable(fileName);

  /**
   * Drain the compressed archive before inflating so Node's HTTP/2 stream never stalls behind
   * synchronous row work; `LoadSlot` serializes loads, bounding this buffer to one archive
   * (~14.5 MiB for the largest recall ZIP).
   */
  const chunks: Array<Uint8Array | undefined> = [];
  const reader = res.body.getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      signal.throwIfAborted();
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  /** Set by the entry callbacks, which run inside `unzip.push` and must not throw through it. */
  let entryFailure: { error: unknown } | undefined;
  let completedEntries = 0;
  let rows = 0;
  const countRow = (row: FlatFileRow): void => {
    signal.throwIfAborted();
    rows++;
    onRow(row);
  };
  const unzip = new Unzip((file) => {
    const lines = new LineSplitter(countRow);
    file.ondata = (error, chunk, final) => {
      if (entryFailure) return;
      if (error) {
        entryFailure = { error: unreadable(fileName, error) };
        return;
      }
      try {
        signal.throwIfAborted();
        lines.push(chunk);
        if (final) {
          signal.throwIfAborted();
          lines.end();
          completedEntries++;
        }
      } catch (rowError) {
        entryFailure = { error: rowError };
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);

  const push = (chunk: Uint8Array, final: boolean): void => {
    try {
      unzip.push(chunk, final);
    } catch (error) {
      throw unreadable(fileName, error);
    }
    if (entryFailure) throw entryFailure.error;
  };

  let lastYield = performance.now();
  const yieldIfDue = async (): Promise<void> => {
    await yieldMacrotask(signal);
    signal.throwIfAborted();
    lastYield = performance.now();
  };

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    // Drop the reference before inflating so consumed compressed chunks are GC-eligible.
    chunks[i] = undefined;
    if (!chunk || chunk.byteLength === 0) continue;
    for (let offset = 0; offset < chunk.byteLength; offset += INFLATE_SLICE_BYTES) {
      signal.throwIfAborted();
      if (performance.now() - lastYield >= YIELD_INTERVAL_MS) await yieldIfDue();
      const slice =
        offset === 0 && chunk.byteLength <= INFLATE_SLICE_BYTES
          ? chunk
          : chunk.subarray(offset, offset + INFLATE_SLICE_BYTES);
      push(slice, false);
    }
  }
  signal.throwIfAborted();
  if (performance.now() - lastYield >= YIELD_INTERVAL_MS) await yieldIfDue();
  push(new Uint8Array(0), true);
  if (completedEntries === 0) throw unreadable(fileName);
  /** An archive that unzips to nothing is a failed publish, not a dataset with no records. */
  if (rows === 0) throw serviceUnavailable(`NHTSA bulk file ${fileName} holds no rows.`);
  const header = res.headers.get('Last-Modified');
  if (!header) return;
  // Round-trip the HTTP date to reject impossible days and Date.parse's non-HTTP formats.
  const modified = new Date(header);
  return Number.isFinite(modified.getTime()) && modified.toUTCString() === header
    ? modified.toISOString()
    : undefined;
}

/** The upstream answered with bytes that do not unzip into a complete entry. */
function unreadable(fileName: string, cause?: unknown): McpError {
  return serviceUnavailable(
    `NHTSA bulk file ${fileName} is not a readable ZIP archive.`,
    undefined,
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Splits a byte stream into lines on LF, drops a CR before the LF, and skips empty lines. A
 * line spanning chunks is assembled in `carry`, which grows by doubling so a long line costs
 * linear time. TAB and LF bytes never occur inside a multi-byte UTF-8 sequence, so splitting
 * bytes never cuts a character.
 */
class LineSplitter {
  private carry = new Uint8Array(INITIAL_CARRY_BYTES);
  private carryLength = 0;
  private readonly onRow: (row: FlatFileRow) => void;
  private readonly row = new LineRow();

  constructor(onRow: (row: FlatFileRow) => void) {
    this.onRow = onRow;
  }

  /** Emit the final line, which has no LF after it. */
  end(): void {
    this.emit(this.carry.subarray(0, this.carryLength));
    this.carryLength = 0;
  }

  push(chunk: Uint8Array): void {
    let start = 0;
    let lf = chunk.indexOf(LF);
    if (this.carryLength > 0) {
      if (lf === -1) {
        this.append(chunk);
        return;
      }
      this.append(chunk.subarray(0, lf));
      this.emit(this.carry.subarray(0, this.carryLength));
      this.carryLength = 0;
      start = lf + 1;
      lf = chunk.indexOf(LF, start);
    }
    for (; lf !== -1; lf = chunk.indexOf(LF, start)) {
      this.emit(chunk.subarray(start, lf));
      start = lf + 1;
    }
    this.append(chunk.subarray(start));
  }

  private append(bytes: Uint8Array): void {
    const needed = this.carryLength + bytes.length;
    if (needed > this.carry.length) {
      let size = this.carry.length * 2;
      while (size < needed) size *= 2;
      const grown = new Uint8Array(size);
      grown.set(this.carry.subarray(0, this.carryLength));
      this.carry = grown;
    }
    this.carry.set(bytes, this.carryLength);
    this.carryLength = needed;
  }

  private emit(line: Uint8Array): void {
    const end = line.at(-1) === CR ? line.length - 1 : line.length;
    if (end > 0) this.onRow(this.row.set(line.subarray(0, end)));
  }
}

/** The ASCII characters `String.prototype.trim` removes: TAB, LF, VT, FF, CR, and SPACE. */
function isAsciiTrimmable(byte: number | undefined): boolean {
  return byte === SPACE || (byte !== undefined && byte >= TAB && byte <= CR);
}

/** The {@link FlatFileRow} handed to `onRow`, re-pointed at each line in turn. */
class LineRow implements FlatFileRow {
  private line: Uint8Array = new Uint8Array(0);
  /** Start offset of each field in `line`, then `line.length + 1` as the end sentinel. */
  private readonly starts: number[] = [];

  get fieldCount(): number {
    return this.starts.length - 1;
  }

  field(index: number): string {
    let start = this.starts[index];
    const next = this.starts[index + 1];
    if (start === undefined || next === undefined) return '';
    let end = next - 1;
    const { line } = this;
    while (start < end && isAsciiTrimmable(line[start])) start++;
    while (end > start && isAsciiTrimmable(line[end - 1])) end--;
    if (start === end) return '';
    /**
     * The byte trim keeps ASCII padding out of the decode; `trim()` then removes non-ASCII
     * whitespace (NBSP, ideographic space) exactly as it would on the whole line, and any
     * slice it takes references only this field's own string.
     */
    return fieldDecoder.decode(line.subarray(start, end)).trim();
  }

  set(line: Uint8Array): this {
    this.line = line;
    this.starts.length = 0;
    this.starts.push(0);
    for (let tab = line.indexOf(TAB); tab !== -1; tab = line.indexOf(TAB, tab + 1)) {
      this.starts.push(tab + 1);
    }
    this.starts.push(line.length + 1);
    return this;
  }
}
