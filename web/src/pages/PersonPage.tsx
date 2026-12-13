/**
 * One person: every photo they are in, with the same tools as Photos (sort,
 * filters, timeline, day headings, selection) and what is particular to a
 * person — their name, their faces, and "this isn't them".
 */

import { useCallback, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { useAuth } from '../auth/authContext';
import { useLibraryGate } from '../api/libraries';
import { mlWorthAsking } from '../api/mlSwitch';
import { cachedPeople } from '../api/peopleCache';
import { faceImageUrl, getPerson, listPeople } from '../api/queries';
import { useResource } from '../api/resources';
import type { FaceSummary, FileSummary, Person } from '../api/types';
import { PersonFacesDialog } from '../components/people/PersonFacesDialog';
import { usePeopleEdits } from '../components/people/usePeopleEdits';
import { EmptyState, ErrorState, LoadingState, NoLibrariesState } from '../components/States';
import { Icon } from '../components/ui/Icon';
import { Menu, useMenuButton } from '../components/ui/Menu';
import { useToast } from '../components/ui/Toast';
import { readPhotoLayout } from '../lib/photoLayout';
import MediaPage from './MediaPage';
import './PersonPage.css';

/** The library a person belongs to, and everyone in it. */
interface Found {
  libraryId: string;
  person: Person;
  people: Person[];
}

/** People belong to one library, so each open one is asked in turn. */
async function findPerson(libraryIds: readonly string[], personId: string): Promise<Found | null> {
  if (!(await mlWorthAsking())) return null;
  let failure: unknown = null;
  for (const libraryId of libraryIds) {
    try {
      const people = (await listPeople(libraryId)).people ?? [];
      const person = people.find((p) => p.id === personId);
      if (person) return { libraryId, person, people };
    } catch (e: unknown) {
      failure ??= e;
    }
  }
  if (failure) throw failure;
  return null;
}

/** The same from what the People page already loaded, so nothing has to wait. */
function findKnown(libraryIds: readonly string[], personId: string): Found | null {
  for (const libraryId of libraryIds) {
    const people = cachedPeople(libraryId);
    const person = people?.find((p) => p.id === personId);
    if (people && person) return { libraryId, person, people };
  }
  return null;
}

const NO_PEOPLE: Person[] = [];
const NO_IDS: string[] = [];

export default function PersonPage() {
  const { personId = '' } = useParams();
  // A different person is a different page: nothing carries over.
  return <PersonView key={personId} personId={personId} />;
}

function PersonView({ personId }: { personId: string }) {
  const gate = useLibraryGate();
  const { user } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const options = useMenuButton();
  const [layout] = useState(readPhotoLayout);
  const [managing, setManaging] = useState(false);
  // Bumped by every edit, so the photos below are read again too.
  const [version, setVersion] = useState(0);

  const libraryIds = gate.kind === 'ready' ? gate.openLibraryIds : NO_IDS;
  const result = useResource(
    () => findPerson(libraryIds, personId),
    [libraryIds.join(','), personId],
    gate.kind === 'ready',
  );
  // While the answer is read again after an edit, the last one stays up.
  const [found, setFound] = useState<Found | null>(() => findKnown(libraryIds, personId));
  if (result.data && result.data !== found) setFound(result.data);

  const { reload: reloadPerson } = result;
  const reload = useCallback(() => {
    reloadPerson();
    setVersion((n) => n + 1);
  }, [reloadPerson]);

  const libraryId = found?.libraryId ?? '';
  const edits = usePeopleEdits({
    libraryId,
    people: found?.people ?? NO_PEOPLE,
    snapshot: found,
    reload,
    // Merged into someone else: carry on with whoever was kept.
    onMerged: (keptId) => {
      if (keptId !== personId) void navigate(`/people/${keptId}`, { replace: true });
    },
    onDeleted: () => void navigate('/people', { replace: true }),
  });

  const name = found?.person.name ?? '';
  const label = name || 'Unnamed person';

  const back = (
    <Link to="/people" className="icon-button" aria-label="Back to People" title="Back to People">
      <Icon name="arrow-left" />
    </Link>
  );

  if (gate.kind === 'error' || (result.error && !found)) {
    return (
      <main className="page">
        <header className="person-head">{back}</header>
        <ErrorState
          message={gate.kind === 'error' ? gate.message : (result.error ?? '')}
          onRetry={reload}
          title="Couldn't load this person"
        />
      </main>
    );
  }
  if (gate.kind === 'empty') {
    return (
      <main className="page">
        <header className="person-head">{back}</header>
        <NoLibrariesState isAdmin={user?.role === 'admin'} />
      </main>
    );
  }
  if (gate.kind === 'loading' || (!found && result.loading)) {
    return (
      <main className="page">
        <header className="person-head">{back}</header>
        <LoadingState />
      </main>
    );
  }
  if (!found || (!result.loading && !result.error && result.data === null)) {
    return (
      <main className="page">
        <header className="person-head">{back}</header>
        <EmptyState
          title="This person isn't here"
          testId="person-missing"
          icon="person"
          action={
            <Link className="button primary-button" to="/people">
              All people
            </Link>
          }
        >
          <p>They may have been merged, deleted, or regrouped, or machine learning is off.</p>
        </EmptyState>
        {edits.dialogs}
      </main>
    );
  }

  const { person, people } = found;

  /** This person's faces in `files`. */
  const facesIn = async (files: readonly FileSummary[]): Promise<FaceSummary[]> => {
    const ids = new Set(files.map((f) => f.id));
    const detail = await getPerson(libraryId, person.id);
    return (detail.faces ?? []).filter((face) => ids.has(face.file_id));
  };
  const failed = (e: unknown) =>
    toast({ message: e instanceof Error ? e.message : String(e), tone: 'error' });
  const notThem = (files: readonly FileSummary[]) => {
    facesIn(files)
      .then((faces) =>
        edits.unassignFaces(
          person.id,
          faces.map((face) => face.id),
        ),
      )
      .catch(failed);
  };
  const makeCover = (file: FileSummary) => {
    facesIn([file])
      .then((faces) => {
        const best = [...faces].sort((a, b) => b.width * b.height - a.width * a.height)[0];
        if (best) edits.setCover(person.id, best.id);
      })
      .catch(failed);
  };

  const header = (
    <header className="person-head" data-testid="person-head">
      {back}
      <button
        type="button"
        className="person-head-face"
        onClick={() => setManaging(true)}
        aria-label={`Manage faces of ${label}`}
      >
        {person.cover_face_id ? (
          <img src={faceImageUrl(libraryId, person.cover_face_id)} alt="" />
        ) : (
          <Icon name="person" size={32} />
        )}
      </button>
      <div className="person-head-titles">
        <h1>{label}</h1>
        <p className="person-head-meta">
          {person.face_count.toLocaleString()} {person.face_count === 1 ? 'photo' : 'photos'}
        </p>
      </div>
      <div className="header-controls">
        <button type="button" className="button" onClick={() => edits.startRename(person)}>
          <Icon name="edit" />
          {name ? 'Rename' : 'Add a name'}
        </button>
        <button type="button" className="button" onClick={() => setManaging(true)}>
          <Icon name="person" />
          Manage faces
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label={`Options for ${label}`}
          aria-haspopup="menu"
          aria-expanded={options.open}
          onClick={options.toggle}
        >
          <Icon name="more" />
        </button>
      </div>
    </header>
  );

  return (
    <>
      <MediaPage
        config={{
          title: label,
          person: { id: person.id, libraryId },
          header: (
            <>
              {header}
              {edits.error && (
                <p className="error-text" role="alert">
                  {edits.error}
                </p>
              )}
            </>
          ),
          refreshKey: version,
          grouping: 'day',
          masonry: layout === 'masonry',
          showTypeFilter: true,
          showTimeline: true,
          selectionExtra: (selection) => [
            {
              id: 'not-them',
              label: name ? `Not ${name}` : 'Not this person',
              icon: 'minus',
              disabled: edits.busy,
              onClick: () => {
                notThem(selection.selectedFiles);
                selection.clear();
              },
              testId: 'selection-not-them',
            },
          ],
          menuExtra: (file) => [
            {
              id: 'person-cover',
              label: 'Use as their portrait',
              icon: 'person',
              onSelect: () => makeCover(file),
            },
            {
              id: 'not-them',
              label: name ? `Not ${name}` : 'Not this person',
              icon: 'minus',
              onSelect: () => notThem([file]),
            },
          ],
          emptyTitle: 'No photos of them yet',
          emptyBody: 'Photos appear here as Cairn recognises them, or when you place a face.',
          emptyIcon: 'person',
        }}
      />
      {options.anchor && (
        <Menu
          anchor={options.anchor}
          align="end"
          label={`Options for ${label}`}
          onClose={options.close}
          items={[
            {
              id: 'merge',
              label: 'Merge into…',
              icon: 'people',
              onSelect: () => edits.startMerge([person]),
            },
            'separator',
            {
              id: 'delete',
              label: 'Delete person',
              icon: 'trash',
              danger: true,
              onSelect: () => edits.startDelete([person]),
            },
          ]}
        />
      )}
      <PersonFacesDialog
        libraryId={libraryId}
        person={person}
        people={people}
        open={managing}
        onClose={() => setManaging(false)}
        edits={edits}
      />
      {edits.dialogs}
    </>
  );
}
