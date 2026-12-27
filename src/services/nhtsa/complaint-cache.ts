/**
 * @fileoverview Whole-vehicle complaint lists, bounded by reports and distinct vehicles.
 * @module services/nhtsa/complaint-cache
 */
import { serviceUnavailable, timeout } from '@cyanheads/mcp-ts-core/errors';
import type { Complaint } from './types.js';

const MAX_REPORTS = 50_000;
const MAX_VEHICLES = 512;
const MAX_PENDING = 32;
const TTL_MS = 10 * 60_000;

type Entry = { complaints: Complaint[]; expiresAtMs: number };
type Download = (signal: AbortSignal) => Promise<Complaint[]>;

/** Pending keys have their own admission limit. Empty lists consume a vehicle slot. */
export class ComplaintCache {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Complaint[]>>();
  private reports = 0;

  /** Join a download even at capacity. The download deadline is independent of every caller. */
  async get(
    key: string,
    download: Download,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<Complaint[]> {
    signal?.throwIfAborted();
    const hit = this.entries.get(key);
    if (hit) {
      this.entries.delete(key);
      if (hit.expiresAtMs > Date.now()) {
        this.entries.set(key, hit);
        return hit.complaints;
      }
      this.reports -= hit.complaints.length;
    }
    let pending = this.pending.get(key);
    if (!pending) {
      if (this.pending.size >= MAX_PENDING) {
        throw serviceUnavailable('Complaint downloads are busy. Retry in a moment.');
      }
      pending = this.load(key, download, timeoutMs).finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    if (!signal) return pending;
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await Promise.race([pending, cancelled.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private async load(key: string, download: Download, timeoutMs: number): Promise<Complaint[]> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    try {
      const complaints = await download(deadline.signal);
      deadline.signal.throwIfAborted();
      if (complaints.length <= MAX_REPORTS) this.store(key, complaints);
      return complaints;
    } catch (error) {
      if (!deadline.signal.aborted) throw error;
      throw timeout('The NHTSA complaint download timed out. Retry the request.', undefined, {
        cause: error,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private store(key: string, complaints: Complaint[]): void {
    const now = Date.now();
    // Reads change recency without extending the TTL. Reclaim expired keys before evicting live ones.
    for (const [id, entry] of this.entries) {
      if (entry.expiresAtMs > now) continue;
      this.entries.delete(id);
      this.reports -= entry.complaints.length;
    }
    for (const [id, entry] of this.entries) {
      if (this.entries.size < MAX_VEHICLES && this.reports + complaints.length <= MAX_REPORTS)
        break;
      this.entries.delete(id);
      this.reports -= entry.complaints.length;
    }
    this.entries.set(key, { complaints, expiresAtMs: now + TTL_MS });
    this.reports += complaints.length;
  }
}
