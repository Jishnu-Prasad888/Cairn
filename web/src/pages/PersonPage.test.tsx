import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  bodyOf,
  called,
  fileFixture,
  json,
  mockApi,
  originalFetch,
  renderPage,
} from '../test/harness';
import PersonPage from './PersonPage';

const mom = { id: 'p1', name: 'Mom', cover_face_id: 'f1', face_count: 2 };
const dad = { id: 'p2', name: 'Dad', cover_face_id: '', face_count: 5 };

function setup(route = '/people/p1') {
  const fn = mockApi([
    (url, init) =>
      /\/people\/p1\/faces\/remove$/.test(url) && init?.method === 'POST'
        ? json({ unassigned: 1 })
        : undefined,
    (url, init) =>
      /\/people\/p2\/merge$/.test(url) && init?.method === 'POST'
        ? json({ merged: true })
        : undefined,
    (url) => (/\/people\/p1\/rename$/.test(url) ? json({ renamed: true }) : undefined),
    (url) => (/\/libraries\/lib1\/people$/.test(url) ? json({ people: [mom, dad] }) : undefined),
    (url) =>
      /\/libraries\/lib1\/people\/p1$/.test(url)
        ? json({
            person: mom,
            faces: [
              { id: 'f1', file_id: 'a', x: 0, y: 0, width: 24, height: 24, confidence: 0.9 },
              { id: 'f2', file_id: 'b', x: 0, y: 0, width: 24, height: 24, confidence: 0.9 },
            ],
          })
        : undefined,
    (url) =>
      url.includes('/libraries/lib1/search?')
        ? json({
            files: [
              fileFixture({ id: 'a', name: 'a.png', rel_path: 'a.png' }),
              fileFixture({ id: 'b', name: 'b.png', rel_path: 'b.png' }),
            ],
            total: 2,
          })
        : undefined,
  ]);
  renderPage(
    <Routes>
      <Route path="/people" element={<p>Everyone</p>} />
      <Route path="/people/:personId" element={<PersonPage />} />
    </Routes>,
    { route },
  );
  return fn;
}

describe('PersonPage', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('shows who it is, their photos newest first, and a way back', async () => {
    const fetchMock = setup();
    expect(await screen.findByRole('heading', { level: 1, name: 'Mom' })).toBeInTheDocument();
    expect(await screen.findByTestId('file-grid')).toBeInTheDocument();
    const search = fetchMock.mock.calls.map(([u]) => String(u)).find((u) => u.includes('/search?'));
    expect(search).toContain('person=p1');
    expect(search).toContain('sort=mod_time');
    expect(search).toContain('order=desc');
    expect(screen.getByTestId('sort-select')).toBeInTheDocument();
    expect(screen.getByTestId('toggle-timeline')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: 'Back to People' }));
    expect(await screen.findByText('Everyone')).toBeInTheDocument();
  });

  it('takes the selected photos off the person', async () => {
    const fetchMock = setup();
    await screen.findByTestId('file-grid');
    fireEvent.click(screen.getByRole('button', { name: 'Select b.png' }));
    fireEvent.click(await screen.findByTestId('selection-not-them'));
    await waitFor(() => {
      expect(bodyOf(fetchMock, 'POST', '/people/p1/faces/remove')).toEqual({ face_ids: ['f2'] });
    });
  });

  it('manages faces without leaving the page', async () => {
    setup();
    await screen.findByTestId('file-grid');
    fireEvent.click(screen.getByRole('button', { name: 'Manage faces' }));
    const dialog = await screen.findByTestId('person-faces-p1');
    expect(await within(dialog).findAllByRole('figure')).toHaveLength(2);
  });

  it('follows the person it was merged into', async () => {
    const fetchMock = setup();
    await screen.findByTestId('file-grid');
    fireEvent.click(screen.getByRole('button', { name: 'Options for Mom' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Merge into…' }));
    const dialog = await screen.findByTestId('merge-person-dialog');
    fireEvent.change(within(dialog).getByLabelText('Keep'), { target: { value: 'p2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'Dad' })).toBeInTheDocument();
    expect(called(fetchMock, 'POST', '/people/p2/merge')).toBe(true);
  });

  it('says so when the person is gone', async () => {
    setup('/people/nobody');
    expect(await screen.findByTestId('person-missing')).toBeInTheDocument();
  });
});
