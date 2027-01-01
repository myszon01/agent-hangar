import { useCallback, useRef, useState } from 'react';

/**
 * Requests in flight, by key (an action and what it acts on). `start(key, fn)` runs `fn` unless that key's request
 * is still on its way: a second press, a held key's repeat or a double click does nothing until it settles, so a
 * button never sends its request twice (a held Enter once started a session per repeat, section 6.14).
 * `pending(key)` says whether one is on its way, for `aria-disabled` (which, unlike `disabled`, keeps focus).
 */
export function usePending(): { pending: (key: string) => boolean; start: (key: string, fn: () => Promise<unknown>) => Promise<void> } {
  const inFlight = useRef(new Set<string>());
  const [, rerender] = useState(0);
  const start = useCallback(async (key: string, fn: () => Promise<unknown>) => {
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    rerender((n) => n + 1);
    try {
      await fn();
    } finally {
      inFlight.current.delete(key);
      rerender((n) => n + 1);
    }
  }, []);
  const pending = useCallback((key: string) => inFlight.current.has(key), []);
  return { pending, start };
}
