/**
 * The People page's data, kept between visits so that opening someone and
 * coming back does not load everybody again. Every call that changes people
 * or faces reports it here (see `queries.ts`).
 */

import { markStale, readCached, resourceKey } from './resourceCache';
import type { FaceStatus, FaceSummary, Person } from './types';

/** Everything the People page renders, fetched together so the counts agree. */
export interface PeopleData {
  status: FaceStatus;
  people: Person[];
  unassigned: FaceSummary[];
  /** Set when the server build has no face routes at all. */
  unsupported: boolean;
}

export const PEOPLE_CACHE = 'people';

/** Everyone in the library as last seen, or `null` if People was not opened yet. */
export const cachedPeople = (libraryId: string): Person[] | null =>
  readCached<PeopleData>(resourceKey(PEOPLE_CACHE, libraryId))?.data.people ?? null;

/**
 * People or faces changed (in every library when none is given). People who
 * are gone or renamed are corrected at once, so going back to the list never
 * shows somebody who was just deleted.
 */
export function peopleChanged(
  libraryId?: string,
  known: { removed?: readonly string[]; renamed?: { id: string; name: string } } = {},
) {
  const { removed = [], renamed } = known;
  markStale<PeopleData>(PEOPLE_CACHE, libraryId, (data) => {
    if (removed.length === 0 && !renamed) return data;
    const gone = new Set(removed);
    const people = data.people
      .filter((p) => !gone.has(p.id))
      .map((p) => (p.id === renamed?.id ? { ...p, name: renamed.name } : p));
    return { ...data, people, status: { ...data.status, people: people.length } };
  });
}
