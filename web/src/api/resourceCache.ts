/**
 * Results kept across page visits, for the life of the tab (see `cacheAs` in
 * `useLibraryResource`). On its own so that the API calls which change a
 * cached answer can say so without importing any React.
 */

export interface Cached<T> {
  /** When it was fetched; 0 once it is known to be out of date. */
  at: number;
  data: T;
}

const cache = new Map<string, Cached<unknown>>();

export const resourceKey = (name: string, libraryId: string, deps: readonly unknown[] = []) =>
  `${name}|${libraryId}|${JSON.stringify(deps)}`;

export const readCached = <T>(key: string) => cache.get(key) as Cached<T> | undefined;

export function writeCached<T>(key: string, data: T) {
  cache.set(key, { at: Date.now(), data });
}

/**
 * The results called `name` are out of date, in one library or in all of
 * them. They are still shown at once on the next visit, with a fresh answer
 * fetched behind them. `patch` applies what is already known to have changed.
 */
export function markStale<T>(name: string, libraryId?: string, patch?: (data: T) => T) {
  const prefix = libraryId === undefined ? `${name}|` : `${name}|${libraryId}|`;
  for (const [key, entry] of cache) {
    if (!key.startsWith(prefix)) continue;
    cache.set(key, { at: 0, data: patch ? patch(entry.data as T) : entry.data });
  }
}

/** Forget every result: another account signed in, or a test ended. */
export function clearResourceCache() {
  cache.clear();
}
