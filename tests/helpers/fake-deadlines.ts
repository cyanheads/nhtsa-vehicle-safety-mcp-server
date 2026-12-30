/**
 * @fileoverview Fake-timer `AbortSignal.timeout` harness and abortable fetch helpers for deadline tests.
 * @module tests/helpers/fake-deadlines
 */

import { vi } from 'vitest';

/**
 * Drive `AbortSignal.timeout` on Vitest fake timers while holding strong references to every
 * controller and observed fetch signal until `restore()`.
 */
export function useFakeDeadlines() {
  vi.useFakeTimers({ now: 0 });
  const controllers: AbortController[] = [];
  const signals: AbortSignal[] = [];
  const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const controller = new AbortController();
    controllers.push(controller);
    setTimeout(
      () => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      ms,
    );
    return controller.signal;
  });

  /** Reject only when `signal` aborts, retaining a strong reference to `signal`. */
  function hangingPromise(signal: AbortSignal | null | undefined): Promise<Response> {
    if (signal) signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      if (!signal) return;
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }

  /** A mock `fetch` whose requests hang until their signal aborts. */
  function hangingFetch() {
    return vi.fn((_url: string, init?: RequestInit) => hangingPromise(init?.signal));
  }

  /** Resolve with `respond()` after `delayMs`, or reject immediately when `signal` aborts. */
  function delayedResponse(
    signal: AbortSignal | null | undefined,
    delayMs: number,
    respond: () => Response,
  ): Promise<Response> {
    if (signal) signals.push(signal);
    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve(respond());
      }, delayMs);
    });
  }

  function restore() {
    timeoutSpy.mockRestore();
    vi.useRealTimers();
    controllers.length = 0;
    signals.length = 0;
  }

  return { timeoutSpy, hangingPromise, hangingFetch, delayedResponse, restore };
}
