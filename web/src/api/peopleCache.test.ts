import { describe, expect, it } from 'vitest';

import { cachedPeople, PEOPLE_CACHE, type PeopleData, peopleChanged } from './peopleCache';
import { readCached, resourceKey, writeCached } from './resourceCache';
import type { Person } from './types';

const person = (id: string, name: string) => ({ id, name, face_count: 1 }) as Person;

function keep(libraryId: string) {
  writeCached(resourceKey(PEOPLE_CACHE, libraryId), {
    status: { people: 2 },
    people: [person('p1', 'Mom'), person('p2', 'Dad')],
    unassigned: [],
    unsupported: false,
  } as unknown as PeopleData);
}
const keptAt = (libraryId: string) =>
  readCached<PeopleData>(resourceKey(PEOPLE_CACHE, libraryId))?.at;

describe('peopleChanged', () => {
  it('corrects the kept list and marks only that library out of date', () => {
    keep('a');
    keep('b');
    peopleChanged('a', { removed: ['p1'], renamed: { id: 'p2', name: 'Papa' } });
    expect(cachedPeople('a')?.map((p) => p.name)).toEqual(['Papa']);
    expect(keptAt('a')).toBe(0);
    expect(cachedPeople('b')).toHaveLength(2);
    expect(keptAt('b')).toBeGreaterThan(0);
  });

  it('marks every library when none is named', () => {
    keep('a');
    keep('b');
    peopleChanged();
    expect([keptAt('a'), keptAt('b')]).toEqual([0, 0]);
  });
});
