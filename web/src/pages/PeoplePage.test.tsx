import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { deletePerson } from '../api/queries';
import { bodyOf, called, json, mockApi, originalFetch, renderPage } from '../test/harness';
import PeoplePage from './PeoplePage';
import PersonPage from './PersonPage';

const status = {
  enabled: true,
  provider: 'pigo_appearance',
  provider_version: 1,
  faces: 4,
  people: 2,
  unassigned: 2,
};

const people = {
  people: [
    { id: 'p1', name: 'Mom', cover_face_id: 'f1', cover_file_id: 'file1', face_count: 2 },
    { id: 'p2', name: 'Person 2', cover_face_id: '', cover_file_id: '', face_count: 0 },
  ],
};

const unassigned = {
  faces: [{ id: 'u1', file_id: 'file9', x: 0, y: 0, width: 24, height: 24, confidence: 0.9 }],
};

const personDetail = {
  person: people.people[0],
  faces: [
    { id: 'f1', file_id: 'file1', x: 0, y: 0, width: 24, height: 24, confidence: 0.9 },
    { id: 'f2', file_id: 'file2', x: 0, y: 0, width: 24, height: 24, confidence: 0.8 },
  ],
};

interface Options {
  /** The `/ml/faces` status endpoint's response. */
  faceStatus?: unknown;
  faceStatusCode?: number;
  peopleList?: unknown;
  unassignedFaces?: typeof unassigned;
  versions?: unknown;
  /** Make moving several faces to Mom fail. */
  failBulkMove?: boolean;
  /** What to render instead of the People page alone. */
  page?: ReactElement;
}

function setup(options: Options = {}) {
  // Faces moved, taken off or deleted so far. Like the real server, later
  // answers leave them out of the list they were in; the page reloads after
  // every edit, so a list that still had them would bring them back.
  const left = new Set<string>();
  const remaining = <T extends { id: string }>(faces: T[]) => faces.filter((f) => !left.has(f.id));
  const recordEdit = (url: string, init?: RequestInit) => {
    const one = /\/faces\/([fu]\d)$/.exec(url)?.[1];
    if (one && (init?.method === 'POST' || init?.method === 'DELETE')) left.add(one);
    const several = /\/people\/p\d\/faces(\/remove)?$|\/lib1\/faces\/delete$/.test(url);
    if (several && init?.method === 'POST' && !options.failBulkMove) {
      const { face_ids } = JSON.parse(String(init.body)) as { face_ids: string[] };
      face_ids.forEach((id) => left.add(id));
    }
    return undefined;
  };

  const fn = mockApi([
    recordEdit,
    (url) =>
      /\/libraries\/lib1\/ml\/faces(\?brief=1)?$/.test(url)
        ? json(options.faceStatus ?? status, options.faceStatusCode ?? 200)
        : undefined,
    (url) =>
      /\/libraries\/lib1\/ml\/faces\/pass$/.test(url)
        ? json({ status: 'started' }, 202)
        : undefined,
    (url) =>
      /\/libraries\/lib1\/ml\/faces\/cluster$/.test(url)
        ? json({ status: 'started' }, 202)
        : undefined,
    (url, init) =>
      /\/libraries\/lib1\/ml\/faces\/purge$/.test(url) && init?.method === 'POST'
        ? json({ library_id: 'lib1', faces_removed: 4 })
        : undefined,
    (url, init) =>
      /\/libraries\/lib1\/people$/.test(url) && init?.method === 'POST'
        ? json(
            {
              person: {
                id: 'p9',
                name: 'Asha',
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
                face_count: 0,
              },
            },
            201,
          )
        : undefined,
    (url) =>
      /\/libraries\/lib1\/people$/.test(url) ? json(options.peopleList ?? people) : undefined,
    (url) =>
      /\/libraries\/lib1\/faces$/.test(url)
        ? json({ faces: remaining((options.unassignedFaces ?? unassigned).faces) })
        : undefined,
    (url) =>
      /\/libraries\/lib1\/people\/p1$/.test(url)
        ? json({ ...personDetail, faces: remaining(personDetail.faces) })
        : undefined,
    (url) => (/\/people\/p1\/rename$/.test(url) ? json({ renamed: true }) : undefined),
    (url, init) =>
      /\/people\/p1\/cover$/.test(url) && init?.method === 'POST'
        ? json({ cover_set: true })
        : undefined,
    (url, init) =>
      /\/people\/p2\/merge$/.test(url) && init?.method === 'POST'
        ? json({ merged: true })
        : undefined,
    (url, init) =>
      /\/libraries\/lib1\/people\/delete$/.test(url) && init?.method === 'POST'
        ? json({ deleted: 2, faces_removed: 2 })
        : undefined,
    (url) => (/\/people\/p1\/faces\/f\d$/.test(url) ? json({ assigned: true }) : undefined),
    (url) => (/\/people\/p[29]\/faces\/[fu]\d$/.test(url) ? json({ assigned: true }) : undefined),
    (url, init) =>
      /\/people\/p[12](\?faces=delete)?$/.test(url) && init?.method === 'DELETE'
        ? json({ deleted: true })
        : undefined,
    (url, init) =>
      /\/libraries\/lib1\/faces\/[fu]\d$/.test(url) && init?.method === 'DELETE'
        ? json({ deleted: true })
        : undefined,
    (url, init) =>
      /\/libraries\/lib1\/faces\/delete$/.test(url) && init?.method === 'POST'
        ? json({
            deleted: (JSON.parse(String(init.body)) as { face_ids: string[] }).face_ids.length,
          })
        : undefined,
    (url, init) =>
      options.failBulkMove && /\/people\/p1\/faces$/.test(url) && init?.method === 'POST'
        ? json({ error: { code: 'INTERNAL', message: 'Face operation failed.' } }, 500)
        : undefined,
    (url, init) =>
      /\/people\/p[129]\/faces$/.test(url) && init?.method === 'POST'
        ? json({ assigned: 1 })
        : undefined,
    (url, init) =>
      /\/people\/p[129]\/faces\/remove$/.test(url) && init?.method === 'POST'
        ? json({ unassigned: 1 })
        : undefined,
  ]);
  renderPage(options.page ?? <PeoplePage />, options.page ? { route: '/people' } : {});
  return fn;
}

/** Open a person's options menu and choose an item from it. */
async function chooseFromPerson(personId: string, name: string, item: string) {
  fireEvent.click(
    within(screen.getByTestId(`person-${personId}`)).getByRole('button', {
      name: `Options for ${name}`,
    }),
  );
  fireEvent.click(await screen.findByRole('menuitem', { name: item }));
}

/** Open the "Find people" tools menu and choose a tool by its test id. */
async function chooseTool(testId: string) {
  fireEvent.click(screen.getByRole('button', { name: /Find people/ }));
  fireEvent.click(await screen.findByTestId(testId));
}

describe('PeoplePage', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('renders the people grid and the server stats', async () => {
    setup();

    expect(await screen.findByTestId('people-grid')).toBeInTheDocument();
    expect(screen.getByTestId('people-stats')).toHaveTextContent('2 people · 1 face to review');
    expect(within(screen.getByTestId('person-p1')).getByText('Mom')).toBeInTheDocument();
  });

  it('lists the unassigned pool and assigns a face from it', async () => {
    const fetchMock = setup();

    const pool = await screen.findByTestId('unassigned-faces');
    expect(pool).toBeInTheDocument();

    const select = within(pool).getAllByLabelText('Choose a person…')[0] as HTMLSelectElement;
    fireEvent.change(select, { target: { value: 'p1' } });

    await waitFor(() => {
      expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/people/p1/faces/u1')).toBe(true);
    });
  });

  it('adds an unplaced face as a new person', async () => {
    const fetchMock = setup();
    const pool = await screen.findByTestId('unassigned-faces');

    const select = within(pool).getAllByLabelText('Choose a person…')[0] as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '__new__' } });

    const dialog = await screen.findByTestId('new-person-dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Asha' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));

    await waitFor(() => {
      expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/people')).toBe(true);
      expect(bodyOf(fetchMock, 'POST', '/api/v1/libraries/lib1/people/p9/faces')).toEqual({
        face_ids: ['u1'],
      });
    });
    expect(await screen.findByText(/^Added Asha\./)).toBeInTheDocument();
  });

  it("moves one of a person's faces to someone else or to a new person", async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');
    await chooseFromPerson('p1', 'Mom', 'Manage faces');
    const faces = await screen.findByTestId('person-faces-p1');

    const first = (await within(faces).findAllByLabelText('Move to…'))[0] as HTMLSelectElement;
    // The person the face already belongs to is not offered.
    expect(within(first).queryByRole('option', { name: 'Mom' })).toBeNull();
    fireEvent.change(first, { target: { value: 'p2' } });
    await waitFor(() => {
      expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/people/p2/faces/f1')).toBe(true);
    });

    // The moved face leaves the list at once; the other one is still there.
    await waitFor(() => expect(screen.queryByTestId('face-tile-f1')).not.toBeInTheDocument());
    const second = within(screen.getByTestId('face-tile-f2')).getByLabelText(
      'Move to…',
    ) as HTMLSelectElement;
    fireEvent.change(second, { target: { value: '__new__' } });
    const dialog = await screen.findByTestId('new-person-dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Asha' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    await waitFor(() => {
      expect(bodyOf(fetchMock, 'POST', '/api/v1/libraries/lib1/people/p9/faces')).toEqual({
        face_ids: ['f2'],
      });
    });
  });

  /** People and a person's page as the app routes them, for going to and fro. */
  async function visitMom() {
    const fetchMock = setup({
      page: (
        <Routes>
          <Route path="/people" element={<PeoplePage />} />
          <Route path="/people/:personId" element={<PersonPage />} />
        </Routes>
      ),
    });
    await screen.findByTestId('people-grid');
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole('link', { name: /^Mom/ }));
    await screen.findByTestId('person-head');
    const asked = (from = before) =>
      fetchMock.mock.calls
        .slice(from)
        .filter(([url]) => /\/lib1\/(faces|ml\/faces(\?.*)?)$/.test(String(url))).length;
    return { fetchMock, asked };
  }

  it('is shown at once after visiting a person, without loading everybody again', async () => {
    const { asked } = await visitMom();
    fireEvent.click(screen.getByRole('link', { name: 'Back to People' }));
    // Not "find": it must be there straight away, with no loading state.
    expect(screen.getByTestId('people-grid')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(asked()).toBe(0);
  });

  it('corrects the kept list and reads it again after a change elsewhere', async () => {
    const { fetchMock, asked } = await visitMom();
    await deletePerson('lib1', 'p2');
    const from = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole('link', { name: 'Back to People' }));
    expect(screen.getByTestId('person-p1')).toBeInTheDocument();
    expect(screen.queryByTestId('person-p2')).toBeNull();
    await waitFor(() => expect(asked(from)).toBeGreaterThan(0));
  });

  it('expands a person to show their faces, fetched on demand', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    // The face list is a sibling of `person` in the detail response, so it is a
    // separate request that must not happen until the card is opened.
    expect(called(fetchMock, 'GET', '/api/v1/libraries/lib1/people/p1')).toBe(false);

    await chooseFromPerson('p1', 'Mom', 'Manage faces');

    const faces = await screen.findByTestId('person-faces-p1');
    expect(within(faces).getAllByRole('figure')).toHaveLength(2);
    expect(within(faces).getByRole('button', { name: 'Cover' })).toBeDisabled();
    expect(within(faces).getByRole('button', { name: 'Set cover' })).toBeEnabled();
  });

  it('closes the faces dialog again', async () => {
    setup();
    await screen.findByTestId('people-grid');

    await chooseFromPerson('p1', 'Mom', 'Manage faces');
    await screen.findByTestId('person-faces-p1');

    fireEvent.click(screen.getByRole('button', { name: /Close Faces of Mom/ }));
    expect(screen.queryByTestId('person-faces-p1')).not.toBeInTheDocument();
  });

  it('links a person to their photos', async () => {
    setup();
    await screen.findByTestId('people-grid');

    expect(
      within(screen.getByTestId('person-p1')).getByRole('link', { name: /Mom/ }),
    ).toHaveAttribute('href', '/people/p1');
  });

  it('selects several people and merges them into the one kept', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    // The first check starts selecting; then a click on a portrait selects too.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Mom' }));
    const bar = screen.getByTestId('selection-bar');
    expect(bar).toHaveTextContent('1 selected');
    expect(screen.getByTestId('people-merge-selected')).toBeDisabled();
    fireEvent.click(
      within(screen.getByTestId('person-p2')).getByRole('link', { name: /Person 2/ }),
    );
    expect(bar).toHaveTextContent('2 selected');

    fireEvent.click(screen.getByTestId('people-merge-selected'));
    const dialog = await screen.findByTestId('merge-person-dialog');
    // The one with a real name is kept unless told otherwise.
    const keep = within(dialog).getByLabelText('Keep') as HTMLSelectElement;
    expect(keep.value).toBe('p1');
    fireEvent.change(keep, { target: { value: 'p2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
    await waitFor(() => {
      expect(bodyOf(fetchMock, 'POST', '/people/p2/merge')).toEqual({ source_person_ids: ['p1'] });
    });
    await waitFor(() => expect(screen.queryByTestId('selection-bar')).not.toBeInTheDocument());
  });

  it('selects everyone from the Select button and deletes them after asking', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    fireEvent.click(screen.getByTestId('select-people'));
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByTestId('selection-bar')).toHaveTextContent('2 selected');
    fireEvent.click(screen.getByTestId('people-delete-selected'));
    const dialog = await screen.findByTestId('delete-person-dialog');
    expect(dialog).toHaveTextContent('Delete 2 people?');
    expect(called(fetchMock, 'POST', '/people/delete')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(bodyOf(fetchMock, 'POST', '/people/delete')).toEqual({
        person_ids: ['p1', 'p2'],
        delete_faces: true,
      });
    });
  });

  it('leaves people selection on Escape', async () => {
    setup();
    await screen.findByTestId('people-grid');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Mom' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('selection-bar')).not.toBeInTheDocument();
  });

  it('renames a person through the dialog', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    await chooseFromPerson('p1', 'Mom', 'Rename');
    const dialog = await screen.findByTestId('rename-person-dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Mum' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename' }));

    await waitFor(() => {
      expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/people/p1/rename')).toBe(true);
    });
  });

  it('merges into a person chosen from a list, never a typed id', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    await chooseFromPerson('p1', 'Mom', 'Merge into…');
    const dialog = await screen.findByTestId('merge-person-dialog');

    const select = within(dialog).getByLabelText('Keep') as HTMLSelectElement;
    // The person being merged away is not offered as their own destination.
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Choose a person…', 'Person 2']);

    const confirm = within(dialog).getByRole('button', { name: 'Merge' });
    expect(confirm).toBeDisabled();
    fireEvent.change(select, { target: { value: 'p2' } });
    fireEvent.click(confirm);

    await waitFor(() => {
      expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/people/p2/merge')).toBe(true);
    });
  });

  it('merges when one person card is dropped on another, after asking', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    const store: Record<string, string> = {};
    const dataTransfer = {
      types: ['application/x-cairn-person'],
      setData: (k: string, v: string) => {
        store[k] = v;
      },
      getData: (k: string) => store[k] ?? '',
      effectAllowed: '',
      dropEffect: '',
    };
    fireEvent.dragStart(screen.getByTestId('person-p1'), { dataTransfer });
    fireEvent.dragOver(screen.getByTestId('person-p2'), { dataTransfer });
    fireEvent.drop(screen.getByTestId('person-p2'), { dataTransfer });

    // Nothing is merged until the person confirms.
    const dialog = await screen.findByTestId('drop-merge-dialog');
    expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/people/p2/merge')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, merge' }));

    await waitFor(() => {
      expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/people/p2/merge')).toBe(true);
    });
  });

  it('says so when there is nobody to merge into', async () => {
    mockApi([
      (url) => (/\/libraries\/lib1\/ml\/faces(\?brief=1)?$/.test(url) ? json(status) : undefined),
      (url) =>
        /\/libraries\/lib1\/people$/.test(url) ? json({ people: [people.people[0]] }) : undefined,
      (url) => (/\/libraries\/lib1\/faces$/.test(url) ? json(unassigned) : undefined),
    ]);
    renderPage(<PeoplePage />);
    await screen.findByTestId('people-grid');

    await chooseFromPerson('p1', 'Mom', 'Merge into…');
    const dialog = await screen.findByTestId('merge-person-dialog');
    expect(within(dialog).getByText('You need at least two people to merge.')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Merge' })).toBeDisabled();
  });

  it('deletes a person after confirming the dialog', async () => {
    const fetchMock = setup();
    const confirmSpy = vi.spyOn(window, 'confirm');
    await screen.findByTestId('people-grid');

    await chooseFromPerson('p1', 'Mom', 'Delete');
    const dialog = await screen.findByTestId('delete-person-dialog');
    expect(within(dialog).getByText('Mom')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    // Their faces go too by default, so the group is not rebuilt.
    await waitFor(() => {
      expect(called(fetchMock, 'DELETE', '/api/v1/libraries/lib1/people/p1?faces=delete')).toBe(
        true,
      );
    });
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('can delete a person but keep their faces', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    await chooseFromPerson('p1', 'Mom', 'Delete');
    const dialog = await screen.findByTestId('delete-person-dialog');
    fireEvent.click(within(dialog).getByTestId('delete-person-faces'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(called(fetchMock, 'DELETE', '/api/v1/libraries/lib1/people/p1')).toBe(true);
    });
    expect(called(fetchMock, 'DELETE', 'faces=delete')).toBe(false);
  });

  it('deletes a face from "Who is this?" and from a person', async () => {
    const fetchMock = setup();
    const pool = await screen.findByTestId('unassigned-faces');
    fireEvent.click(within(pool).getAllByRole('button', { name: 'Delete' })[0] as HTMLElement);
    await waitFor(() => {
      expect(called(fetchMock, 'DELETE', '/api/v1/libraries/lib1/faces/u1')).toBe(true);
    });
    // The page re-reads after the delete.
    await screen.findByTestId('person-p1');

    await chooseFromPerson('p1', 'Mom', 'Manage faces');
    const faces = await screen.findByTestId('person-faces-p1');
    fireEvent.click(
      (await within(faces).findAllByRole('button', { name: 'Delete face' }))[0] as HTMLElement,
    );
    await waitFor(() => {
      expect(called(fetchMock, 'DELETE', '/api/v1/libraries/lib1/faces/f1')).toBe(true);
    });
  });

  const threeFaces = {
    faces: ['u1', 'u2', 'u3'].map((id) => ({
      id,
      file_id: `file-${id}`,
      x: 0,
      y: 0,
      width: 24,
      height: 24,
      confidence: 0.9,
    })),
  };

  it('removes a deleted face at once and keeps the page on screen', async () => {
    const fetchMock = setup({ unassignedFaces: threeFaces });
    const pool = await screen.findByTestId('unassigned-faces');
    const grid = screen.getByTestId('people-grid');
    fireEvent.click(
      within(screen.getByTestId('face-tile-u2')).getByRole('button', { name: 'Delete' }),
    );
    await waitFor(() => expect(screen.queryByTestId('face-tile-u2')).not.toBeInTheDocument());
    expect(called(fetchMock, 'DELETE', '/api/v1/libraries/lib1/faces/u2')).toBe(true);
    // No loading placeholders in between: the same grid and pool stay mounted.
    expect(grid).toBeInTheDocument();
    expect(pool).toBeInTheDocument();
    expect(within(pool).getByTestId('face-tile-u1')).toBeInTheDocument();
  });

  it('selects every unplaced face and deletes them together after confirming', async () => {
    const fetchMock = setup({ unassignedFaces: threeFaces });
    const bar = await screen.findByTestId('unassigned-selection');
    fireEvent.click(within(bar).getByRole('button', { name: 'Select all (3)' }));
    expect(bar).toHaveTextContent('3 selected');

    fireEvent.click(within(bar).getByTestId('unassigned-delete-selected'));
    const dialog = await screen.findByTestId('delete-faces-dialog');
    expect(dialog).toHaveTextContent('Delete 3 faces?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(screen.queryByTestId('unassigned-faces')).not.toBeInTheDocument());
    expect(bodyOf(fetchMock, 'POST', '/api/v1/libraries/lib1/faces/delete')).toEqual({
      face_ids: ['u1', 'u2', 'u3'],
    });
  });

  it('moves the ticked faces to a person, and only those', async () => {
    const fetchMock = setup({ unassignedFaces: threeFaces });
    await screen.findByTestId('unassigned-faces');
    fireEvent.click(within(screen.getByTestId('face-tile-u1')).getByRole('checkbox'));
    fireEvent.click(within(screen.getByTestId('face-tile-u3')).getByRole('checkbox'));
    const bar = screen.getByTestId('unassigned-selection');
    expect(bar).toHaveTextContent('2 selected');

    fireEvent.change(within(bar).getByRole('combobox', { name: 'Selected are…' }), {
      target: { value: 'p1' },
    });
    await waitFor(() => expect(screen.queryByTestId('face-tile-u3')).not.toBeInTheDocument());
    // One request carries both faces, so they move together or not at all.
    expect(bodyOf(fetchMock, 'POST', '/api/v1/libraries/lib1/people/p1/faces')).toEqual({
      face_ids: ['u1', 'u3'],
    });
    expect(screen.queryByTestId('face-tile-u1')).not.toBeInTheDocument();
    expect(screen.getByTestId('face-tile-u2')).toBeInTheDocument();
  });

  it('keeps the faces and says so when moving several fails', async () => {
    setup({ unassignedFaces: threeFaces, failBulkMove: true });
    await screen.findByTestId('unassigned-faces');
    fireEvent.click(within(screen.getByTestId('face-tile-u1')).getByRole('checkbox'));
    fireEvent.click(within(screen.getByTestId('face-tile-u2')).getByRole('checkbox'));
    const bar = screen.getByTestId('unassigned-selection');
    fireEvent.change(within(bar).getByRole('combobox', { name: 'Selected are…' }), {
      target: { value: 'p1' },
    });
    expect(await screen.findByText(/^Could not move 2 faces/)).toBeInTheDocument();
    expect(screen.getByTestId('face-tile-u1')).toBeInTheDocument();
    expect(screen.getByTestId('face-tile-u2')).toBeInTheDocument();
    expect(bar).toHaveTextContent('2 selected');
  });

  it("takes several of a person's faces off them at once", async () => {
    const fetchMock = setup();
    await screen.findByTestId('person-p1');
    await chooseFromPerson('p1', 'Mom', 'Manage faces');
    const dialog = await screen.findByTestId('person-faces-p1');
    const bar = await within(dialog).findByTestId('person-face-selection-p1');
    fireEvent.click(within(bar).getByRole('button', { name: 'Select all (2)' }));
    fireEvent.click(within(bar).getByRole('button', { name: 'Not Mom' }));
    await waitFor(() => {
      expect(bodyOf(fetchMock, 'POST', '/people/p1/faces/remove')).toEqual({
        face_ids: ['f1', 'f2'],
      });
    });
  });

  it('purges every detected face after confirming, and reports how many', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    await chooseTool('purge-faces');
    const dialog = await screen.findByTestId('purge-faces-dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Purge' }));

    await waitFor(() => {
      expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/ml/faces/purge')).toBe(true);
    });
    await waitFor(() => {
      expect(screen.getByText('Removed 4 faces.')).toBeInTheDocument();
    });
  });

  it('starts a detection pass and reports the result once it has finished', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    await chooseTool('detect-faces');

    await waitFor(() => {
      expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/ml/faces/pass')).toBe(true);
    });
    // The fixture status reports no pass running, so the summary follows.
    expect(await screen.findByText(/people found; .* to review\./)).toBeInTheDocument();
  });

  it('starts a clustering pass', async () => {
    const fetchMock = setup();
    await screen.findByTestId('people-grid');

    await chooseTool('cluster-faces');

    await waitFor(() => {
      expect(called(fetchMock, 'POST', '/api/v1/libraries/lib1/ml/faces/cluster')).toBe(true);
    });
  });

  it('distinguishes "faces are off" from "this build has no face support"', async () => {
    mockApi([
      (url) =>
        /\/libraries\/lib1\/ml\/faces(\?brief=1)?$/.test(url)
          ? json(
              {
                error: { code: 'SERVICE_UNAVAILABLE', message: 'ML is disabled', request_id: '1' },
              },
              503,
            )
          : undefined,
    ]);
    renderPage(<PeoplePage />);

    expect(await screen.findByTestId('faces-disabled')).toBeInTheDocument();
    expect(screen.queryByTestId('faces-unsupported')).not.toBeInTheDocument();
    expect(screen.queryByTestId('detect-faces')).not.toBeInTheDocument();
  });

  it('explains an unsupported build without pretending faces are merely empty', async () => {
    mockApi([
      (url) =>
        /\/libraries\/lib1\/ml\/faces(\?brief=1)?$/.test(url)
          ? json({ error: { code: 'NOT_FOUND', message: 'no such route', request_id: '1' } }, 404)
          : undefined,
    ]);
    renderPage(<PeoplePage />);

    expect(await screen.findByTestId('faces-unsupported')).toBeInTheDocument();
    expect(screen.queryByTestId('faces-disabled')).not.toBeInTheDocument();
  });

  it('follows a ?person= deep link straight to that card', async () => {
    mockApi([
      (url) => (/\/libraries\/lib1\/ml\/faces(\?brief=1)?$/.test(url) ? json(status) : undefined),
      (url) => (/\/libraries\/lib1\/people$/.test(url) ? json(people) : undefined),
      (url) => (/\/libraries\/lib1\/faces$/.test(url) ? json(unassigned) : undefined),
      (url) => (/\/libraries\/lib1\/people\/p1$/.test(url) ? json(personDetail) : undefined),
    ]);
    renderPage(<PeoplePage />, { route: '/people?person=p1' });

    // The card is already open on the first paint, so its faces load too.
    expect(await screen.findByTestId('person-faces-p1')).toBeInTheDocument();
  });

  it('explains a failed face listing with a retry', async () => {
    mockApi([
      (url) =>
        /\/libraries\/lib1\/ml\/faces(\?brief=1)?$/.test(url)
          ? json(
              { error: { code: 'INTERNAL', message: 'Face index is corrupt.', request_id: '1' } },
              500,
            )
          : undefined,
    ]);
    renderPage(<PeoplePage />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Face index is corrupt.');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('offers no route out when the library list is empty', async () => {
    mockApi([], { libraries: [] });
    renderPage(<PeoplePage />, { libraries: [] });

    expect(await screen.findByTestId('no-libraries')).toBeInTheDocument();
    expect(screen.queryByTestId('detect-faces')).not.toBeInTheDocument();
  });

  it('does not fetch faces until a card is opened', async () => {
    const fetchMock = mockApi([
      (url) => (/\/libraries\/lib1\/ml\/faces(\?brief=1)?$/.test(url) ? json(status) : undefined),
      (url) => (/\/libraries\/lib1\/people$/.test(url) ? json(people) : undefined),
      (url) => (/\/libraries\/lib1\/faces$/.test(url) ? json(unassigned) : undefined),
      (url) => (/\/libraries\/lib1\/people\/p1$/.test(url) ? json(personDetail) : undefined),
    ]);
    renderPage(<PeoplePage />);
    await screen.findByTestId('people-grid');

    expect(called(fetchMock, 'GET', '/api/v1/libraries/lib1/people/p1')).toBe(false);
  });
});
