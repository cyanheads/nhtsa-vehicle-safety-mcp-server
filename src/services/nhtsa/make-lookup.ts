/**
 * @fileoverview Resolve make spellings independently for each live NHTSA list.
 * @module services/nhtsa/make-lookup
 */
import { McpError } from '@cyanheads/mcp-ts-core/errors';

/** Bounds a request that can only add to an answer already in hand, retries included. */
export const EXTRA_REQUEST_TIMEOUT_MS = 10_000;

type ReadMake<T> = (make: string, signal: AbortSignal) => Promise<T[]>;

/** The same make with spaces and hyphens exchanged, when that spells it differently. */
function alternateMake(make: string): string | undefined {
  if (make.startsWith('-') || make.endsWith('-')) return;
  const alternate = make.includes('-')
    ? make.replaceAll(/[- ]+/g, ' ')
    : make.replaceAll(/ +/g, '-');
  return alternate === make ? undefined : alternate;
}

/** Undefined when NHTSA could not answer. The typed spelling's rows stand without this read. */
async function readAlternate<T>(
  alternate: string,
  signal: AbortSignal,
  read: ReadMake<T>,
): Promise<T[] | undefined> {
  const bound = AbortSignal.any([signal, AbortSignal.timeout(EXTRA_REQUEST_TIMEOUT_MS)]);
  // The call's own deadline also leaves the first answer standing. Cancellation does not.
  const throwIfCancelled = () => {
    if (signal.aborted && signal.reason?.name !== 'TimeoutError') throw signal.reason;
  };
  try {
    const rows = await read(alternate, bound);
    throwIfCancelled();
    return rows;
  } catch (error) {
    throwIfCancelled();
    if (!bound.aborted && !(error instanceof McpError)) throw error;
    return;
  }
}

/**
 * Read the complete source list before filtering, then try the alternate spelling only if it is
 * empty. `alternate` names the spelling that supplied the rows, `unchecked` one that failed.
 */
export async function lookupMake<T>(
  make: string,
  signal: AbortSignal,
  read: ReadMake<T>,
): Promise<{ rows: T[]; alternate?: string; unchecked?: string }> {
  signal.throwIfAborted();
  const rows = await read(make, signal);
  signal.throwIfAborted();
  const alternate = alternateMake(make);
  if (rows.length || !alternate) return { rows };
  const matches = await readAlternate(alternate, signal, read);
  if (!matches) return { rows, unchecked: alternate };
  return matches.length ? { rows: matches, alternate } : { rows };
}

/**
 * Read model names under both spellings, since NHTSA can split one make's models between them.
 * `alternate` is set only when that spelling added a name.
 */
export async function lookupMakeModels(
  make: string,
  signal: AbortSignal,
  read: ReadMake<string>,
): Promise<{ rows: string[]; alternate?: string; unchecked?: string }> {
  const alternate = alternateMake(make);
  if (!alternate) return { rows: await read(make, signal) };
  const [rows, matches] = await Promise.all([
    read(make, signal),
    readAlternate(alternate, signal, read),
  ]);
  if (!matches) return { rows, unchecked: alternate };
  const listed = new Set(rows.map((name) => name.toUpperCase()));
  const added = matches.filter((name) => !listed.has(name.toUpperCase()));
  return added.length ? { rows: [...rows, ...added], alternate } : { rows };
}

/** `source.make=spelling` for each source that has one. */
function spellings(sources: Record<string, string | undefined>): string[] {
  return Object.entries(sources).flatMap(([source, make]) =>
    make ? [`${source}.make=${make}`] : [],
  );
}

/** Keep the original query and identify only sources that matched the alternate. */
export function makeQuery(query: string, sources: Record<string, string | undefined>): string {
  return [query, ...spellings(sources)].join(' ');
}

/** Name each alternate spelling that failed, so an empty answer is not read as complete. */
export function uncheckedMakeNotice(
  sources: Record<string, string | undefined>,
): string | undefined {
  const unchecked = spellings(sources);
  return unchecked.length
    ? `NHTSA did not answer for an alternate make spelling, so these results leave it out: ${unchecked.join(', ')}. Retry to check it.`
    : undefined;
}
