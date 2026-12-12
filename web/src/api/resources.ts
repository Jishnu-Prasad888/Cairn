/**
 * Loading a library-scoped resource.
 *
 * Most pages are "one library, one list, one error". Writing that effect five
 * times is how the six copies drifted — some swallowed errors, some reset the
 * error on every reload, none of them cancelled in-flight requests properly.
 * This is the one version.
 *
 * The shape here is deliberate. Instead of a `loading` flag that has to be
 * flipped on and off around the request, each result is tagged with the
 * *key* it was fetched for, and `loading`/`data`/`error` are derived during
 * render by comparing keys. That has two benefits: a stale response can never
 * be shown against a new key (the effect that is in flight is cancelled
 * anyway, but the key is what makes it visible in the UI), and there is no
 * synchronous `setState` in the effect body, which is the shape React's own
 * lint rules push you towards.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useLibrariesChangeTick, useLibraryChangeTick } from './libraryEvents';
import { useLibraryGate } from './libraries';

/** The states every page has to handle. */
export interface AsyncResource<T> {
  /** `null` means "not loaded, not loading, or not applicable". */
  data: T | null;
  loading: boolean;
  error: string | null;
  /** Re-run the effect — call after any mutation. */
  reload: () => void;
}

export interface LibraryResource<T> extends AsyncResource<T> {
  /** Empty string when no library is selected. */
  libraryId: string;
}

/** A settled result, tagged with the key it belongs to. */
type Settled<T> =
  { key: string; status: 'ok'; data: T } | { key: string; status: 'error'; message: string } | null;

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Load `fn` whenever the selected library changes.
 *
 * While the gate is loading, errored, or empty there is nothing to fetch and
 * the result is `null` — never a misleading empty array, which is what made
 * "no libraries" and "no albums" look identical.
 *
 * `deps` are the values the caller wants to re-fetch on beyond the library;
 * the loader itself is read through a ref, so an inline arrow function does not
 * re-trigger the effect on every render. `enabled` lets a page defer the load
 * until it has something to load it for (a selected tag, say).
 *
 * `cacheAs` names a result worth keeping across visits (an expensive scan, say).
 * Coming back to the page then shows the last result at once instead of a
 * spinner, and only asks the server again when that result is older than
 * {@link CACHE_FRESH_MS}, when the library changed on disk, or on `reload`.
 */
export function useLibraryResource<T>(
  fn: (libraryId: string) => Promise<T>,
  deps: readonly unknown[] = [],
  enabled = true,
  cacheAs?: string,
): LibraryResource<T> {
  const gate = useLibraryGate();
  const [settled, setSettled] = useState<Settled<T>>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // The loader is read through a ref so an inline arrow does not re-trigger the
  // effect on every render. The sync effect is declared first so the fetch
  // effect below always sees the current function.
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });

  const libraryId = gate.kind === 'ready' ? gate.libraryId : null;
  const active = enabled && libraryId !== null;
  // Files changed on disk: fetch again behind the data already on screen.
  const changeTick = useLibraryChangeTick(libraryId);

  // Serialising the inputs gives a cheap, stable identity for "the request this
  // result belongs to". It is a plain string, so comparing it in the effect's
  // dependency list works by value without a memo.
  // A reload is not part of the key: like a change on disk, it fetches again
  // behind the data already on screen instead of blanking the page.
  const key = active ? `${libraryId}|${JSON.stringify(deps)}` : null;
  const cacheKey = active && cacheAs ? `${cacheAs}|${libraryId}|${JSON.stringify(deps)}` : null;
  const cached = cacheKey ? (resultCache.get(cacheKey) as Cached<T> | undefined) : undefined;
  // Only the first load after mounting may be answered from the cache; a
  // reload, a change on disk or new inputs always go to the server.
  const firstLoad = useRef(true);

  useEffect(() => {
    if (key === null || libraryId === null) return;
    const first = firstLoad.current;
    firstLoad.current = false;
    if (first && cacheKey) {
      const hit = resultCache.get(cacheKey);
      if (hit && Date.now() - hit.at < CACHE_FRESH_MS) return;
    }
    let cancelled = false;
    fnRef
      .current(libraryId)
      .then((data) => {
        if (cancelled) return;
        if (cacheKey) resultCache.set(cacheKey, { at: Date.now(), data });
        setSettled({ key, status: 'ok', data });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSettled({ key, status: 'error', message: toMessage(error) });
      });
    return () => {
      cancelled = true;
    };
    // The key encodes every input, so it is the only dependency that matters.
  }, [key, cacheKey, libraryId, changeTick, reloadKey]);

  const current = key !== null && settled?.key === key ? settled : null;

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  // While a fresh answer is on its way, a cached one stays on screen.
  const shown = current ?? (cached ? { status: 'ok' as const, data: cached.data } : null);
  return {
    data: shown?.status === 'ok' ? shown.data : null,
    loading: key !== null && shown === null,
    error: current?.status === 'error' ? current.message : null,
    reload,
    libraryId: libraryId ?? '',
  };
}

/** How long a cached result (see `cacheAs`) is shown without asking again. */
export const CACHE_FRESH_MS = 5 * 60 * 1000;

interface Cached<T> {
  at: number;
  data: T;
}

/** Results kept across page visits, for the life of the tab. */
const resultCache = new Map<string, Cached<unknown>>();

/** Test hook: forget every cached result. */
export function clearResourceCache() {
  resultCache.clear();
}

export interface AggregatedLibraryResource<T> {
  /**
   * Every open library's items, concatenated in open order. Each item carries
   * the `library_id` it came from (injected when the server type lacks one), so
   * the cards can label which library an item belongs to.
   */
  data: Array<T & { library_id: string }> | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
  /** The libraries that were aggregated, in order. */
  libraryIds: string[];
}

/**
 * Load `fn` for a set of libraries and merge the results.
 *
 * This is {@link useLibraryResource} lifted from one library to a set of
 * libraries: the same "one list, one error" contract, but the list is the
 * concatenation of each library's own list. Each item is tagged with its
 * `library_id` (the file/folder types already have one; the rest are given it
 * here) so a grid tile can name the library it belongs to.
 *
 * A library that fails is skipped; the merged list is only an error when every
 * library failed, so one unplugged drive does not blank the whole page.
 */
function useLibrariesResource<T extends object>(
  libraryIds: readonly string[],
  fn: (libraryId: string) => Promise<T[]>,
  deps: readonly unknown[] = [],
  enabled = true,
): AggregatedLibraryResource<T> {
  const [settled, setSettled] = useState<{
    key: string;
    data: Array<T & { library_id: string }>;
    error: string | null;
  } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });

  const libraryKey = libraryIds.join(',');
  const active = enabled && libraryIds.length > 0;
  const changeTick = useLibrariesChangeTick(libraryIds);

  const key = active ? `${libraryKey}|${JSON.stringify(deps)}|${reloadKey}` : null;

  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    const ids = key.slice(0, key.indexOf('|')).split(',').filter(Boolean);
    Promise.allSettled(ids.map((id) => fnRef.current(id).then((items) => ({ id, items }))))
      .then((results) => {
        if (cancelled) return;
        const merged: Array<T & { library_id: string }> = [];
        let firstError: string | null = null;
        let anyOk = false;
        for (const result of results) {
          if (result.status === 'fulfilled') {
            anyOk = true;
            for (const item of result.value.items) {
              merged.push({ ...item, library_id: result.value.id });
            }
          } else if (firstError === null) {
            firstError = toMessage(result.reason);
          }
        }
        setSettled({
          key,
          data: merged,
          // Only blank the page when nothing at all could be loaded.
          error: anyOk ? null : firstError,
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSettled({ key, data: [], error: toMessage(error) });
      });
    return () => {
      cancelled = true;
    };
    // The key encodes every input, so it is the only dependency that matters.
  }, [key, changeTick]);

  const current = key !== null && settled?.key === key ? settled : null;
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  return {
    data: current?.data ?? null,
    loading: key !== null && current === null,
    error: current?.error ?? null,
    reload,
    libraryIds: [...libraryIds],
  };
}

/**
 * Load `fn` for every library the user has opened and merge the results.
 *
 * Content pages (Photos, Files, …) aggregate the *open* set; the library
 * picker decides which libraries feed them.
 */
export function useOpenLibrariesResource<T extends object>(
  fn: (libraryId: string) => Promise<T[]>,
  deps: readonly unknown[] = [],
  enabled = true,
): AggregatedLibraryResource<T> {
  const gate = useLibraryGate();
  const libraryIds = useMemo(() => (gate.kind === 'ready' ? gate.openLibraryIds : []), [gate]);
  return useLibrariesResource(libraryIds, fn, deps, enabled);
}

/**
 * Load `fn` for every library the user can read, open or not, and merge the
 * results. This is the "show everything, regardless of library" variant — the
 * albums grid uses it so a library that is only glanced at still contributes
 * its albums.
 */
export function useAllLibrariesResource<T extends object>(
  fn: (libraryId: string) => Promise<T[]>,
  deps: readonly unknown[] = [],
  enabled = true,
): AggregatedLibraryResource<T> {
  const gate = useLibraryGate();
  const libraryIds = useMemo(
    () => (gate.kind === 'ready' ? gate.libraries.map((lib) => lib.id) : []),
    [gate],
  );
  return useLibrariesResource(libraryIds, fn, deps, enabled);
}

/**
 * Load a resource that does not depend on a library (users, backups).
 *
 * `deps` and `enabled` work as in {@link useLibraryResource}; `enabled` lets a
 * page gate the load on a role it has already resolved.
 */
export function useResource<T>(
  fn: () => Promise<T>,
  deps: readonly unknown[] = [],
  enabled = true,
): AsyncResource<T> {
  const [settled, setSettled] = useState<Settled<T>>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });

  const key = enabled ? `${JSON.stringify(deps)}|${reloadKey}` : null;

  useEffect(() => {
    if (key === null) return;
    let cancelled = false;
    fnRef
      .current()
      .then((data) => {
        if (cancelled) return;
        setSettled({ key, status: 'ok', data });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSettled({ key, status: 'error', message: toMessage(error) });
      });
    return () => {
      cancelled = true;
    };
    // The key encodes every input, so it is the only dependency that matters.
  }, [key]);

  const current = key !== null && settled?.key === key ? settled : null;

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  return {
    data: current?.status === 'ok' ? current.data : null,
    loading: key !== null && current === null,
    error: current?.status === 'error' ? current.message : null,
    reload,
  };
}
