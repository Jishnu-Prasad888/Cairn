/** Selection state and helpers for choosing several faces on the People page. */

import { useMemo, useState } from 'react';

export interface FaceSelection {
  /** The chosen faces that are still on screen. */
  selected: ReadonlySet<string>;
  /** Flip one face; with `range`, choose every face from the last one clicked. */
  toggle: (faceId: string, range: boolean) => void;
  /** Choose exactly these faces. */
  select: (faceIds: readonly string[]) => void;
  clear: () => void;
}

/** Selection over `ids`, in display order; faces that leave `ids` drop out. */
export function useFaceSelection(ids: readonly string[]): FaceSelection {
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [anchor, setAnchor] = useState<string | null>(null);

  const selected = useMemo(() => {
    const present = new Set(ids);
    return new Set([...picked].filter((id) => present.has(id)));
  }, [picked, ids]);

  const toggle = (faceId: string, range: boolean) => {
    const from = anchor === null ? -1 : ids.indexOf(anchor);
    const to = ids.indexOf(faceId);
    if (range && from >= 0 && to >= 0 && from !== to) {
      const [lo, hi] = from < to ? [from, to] : [to, from];
      setPicked((prev) => {
        const next = new Set(prev);
        for (const id of ids.slice(lo, hi + 1)) next.add(id);
        return next;
      });
    } else {
      setPicked((prev) => {
        const next = new Set(prev);
        if (next.has(faceId)) next.delete(faceId);
        else next.add(faceId);
        return next;
      });
    }
    setAnchor(faceId);
  };

  return {
    selected,
    toggle,
    select: (faceIds) => setPicked(new Set(faceIds)),
    clear: () => {
      setPicked(new Set());
      setAnchor(null);
    },
  };
}

/**
 * Run `fn` for every id, a few at a time. Returns the ids that succeeded and
 * the first error, so a partial failure still shows what was done.
 */
export async function eachLimited(
  ids: readonly string[],
  limit: number,
  fn: (id: string) => Promise<unknown>,
): Promise<{ done: string[]; error: unknown }> {
  const done: string[] = [];
  let error: unknown = null;
  let next = 0;
  const worker = async () => {
    while (next < ids.length && error === null) {
      const id = ids[next++]!;
      try {
        await fn(id);
        done.push(id);
      } catch (e: unknown) {
        error ??= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, ids.length) }, worker));
  return { done, error };
}
