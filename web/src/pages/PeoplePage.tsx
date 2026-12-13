/**
 * People — the face grouping for a library.
 *
 * Face recognition is optional on the server, so this page has to be honest
 * about three very different states: faces turned off (the `/ml/faces` route
 * 503s), faces unavailable in this build (the route does not exist and 404s),
 * and faces working but empty. All three used to render as the same red
 * sentence with an HTTP status in it.
 *
 * Every destructive action is a dialog rather than `window.confirm`, and the
 * merge target is chosen from a list instead of being pasted as a raw id.
 */

import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { useAuth } from '../auth/authContext';
import { ApiError } from '../api/client';
import { waitForFacePasses } from '../api/facePasses';
import { useLibraryGate } from '../api/libraries';
import { mlWorthAsking } from '../api/mlSwitch';
import { PEOPLE_CACHE, type PeopleData } from '../api/peopleCache';
import { useLibraryResource } from '../api/resources';
import {
  clusterFaces,
  faceImageUrl,
  getFaceRunStatus,
  getFaceStatus,
  listPeople,
  listUnassignedFaces,
  purgeFaces,
  runFacePass,
} from '../api/queries';
import type { FaceStatus, FaceSummary, Person } from '../api/types';
import { ConfirmDialog } from '../components/Dialog';
import { FacePassProgress } from '../components/FacePassProgress';
import { SelectionToolbar } from '../components/media/SelectionToolbar';
import { useScrollMemory } from '../components/media/useScrollMemory';
import { FacePersonPicker } from '../components/people/FacePersonPicker';
import { PersonFacesDialog } from '../components/people/PersonFacesDialog';
import { FaceSelectionBar, FaceTile } from '../components/people/faceSelection';
import { useFaceSelection } from '../components/people/faceSelectionState';
import { type PeopleEdits, usePeopleEdits } from '../components/people/usePeopleEdits';
import { forgetPeopleIndex } from '../components/PersonMentions';
import {
  EmptyState,
  ErrorState,
  LibraryOfflineNotice,
  LoadingState,
  NoLibrariesState,
  PageHeader,
} from '../components/States';
import { Icon } from '../components/ui/Icon';
import { Menu, useMenuButton } from '../components/ui/Menu';
import { useToast } from '../components/ui/Toast';
import './PeoplePage.css';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadPeople(libraryId: string): Promise<PeopleData> {
  let status: FaceStatus;
  // ML off: the routes would answer 503 (logged by the browser as an error),
  // and the answer is already known.
  if (!(await mlWorthAsking())) {
    return {
      status: {
        enabled: false,
        provider: '',
        provider_version: 0,
        faces: 0,
        people: 0,
        unassigned: 0,
      },
      people: [],
      unassigned: [],
      unsupported: false,
    };
  }
  try {
    // Without the counts: the lists below say how many there are.
    status = await getFaceRunStatus(libraryId);
  } catch (e: unknown) {
    // 503 = ML compiled in but disabled; 404 = this build has no face
    // routes. Both mean "there is nothing to show", not "something broke".
    if (e instanceof ApiError && (e.status === 404 || e.status === 503)) {
      return {
        status: {
          enabled: false,
          provider: '',
          provider_version: 0,
          faces: 0,
          people: 0,
          unassigned: 0,
        },
        people: [],
        unassigned: [],
        unsupported: e.status === 404,
      };
    }
    throw e;
  }

  if (!status.enabled) {
    return { status, people: [], unassigned: [], unsupported: false };
  }

  // Names may have just changed here (renamed, merged, deleted): captions
  // linking [Name] look them up afresh.
  forgetPeopleIndex(libraryId);
  const [peopleResp, facesResp] = await Promise.all([
    listPeople(libraryId),
    // The unassigned pool is optional: an older build may expose people but
    // not the standalone faces listing.
    listUnassignedFaces(libraryId).catch(() => ({ faces: [] as FaceSummary[] })),
  ]);

  const people = peopleResp.people ?? [];
  const unassigned = facesResp.faces ?? [];
  return {
    status: { ...status, people: people.length, unassigned: unassigned.length },
    people,
    unassigned,
    unsupported: false,
  };
}

/** Drag payload type: one person's card, dropped on another to merge them. */
const PERSON_DRAG = 'application/x-cairn-person';
/** Which person is being dragged (dataTransfer contents are unreadable mid-drag). */
const dragging: { current: string | null } = { current: null };

interface PersonCardProps {
  libraryId: string;
  person: Person;
  /** Everyone, for the "Move to…" choice on each face. */
  people: Person[];
  /** Their faces are open for correcting. */
  expanded: boolean;
  onToggle: () => void;
  /** People are being chosen: a click selects instead of opening. */
  selecting: boolean;
  selected: boolean;
  onSelect: (range: boolean) => void;
  /** Another person's card was dropped on this one. */
  onDropPerson: (sourceId: string) => void;
  edits: PeopleEdits;
}

/** How many unplaced faces "Who is this?" shows at a time. */
const FACES_PAGE = 60;

function PersonCard({
  libraryId,
  person,
  people,
  expanded,
  onToggle,
  selecting,
  selected,
  onSelect,
  onDropPerson,
  edits,
}: PersonCardProps) {
  const [dropActive, setDropActive] = useState(false);
  const menu = useMenuButton();
  const label = person.name || 'Unnamed person';

  return (
    <article
      className={[
        'person-card',
        dropActive && 'is-drop-target',
        selecting && 'is-selecting',
        selected && 'is-selected',
      ]
        .filter(Boolean)
        .join(' ')}
      data-testid={`person-${person.id}`}
      draggable
      onDragStart={(e) => {
        dragging.current = person.id;
        e.dataTransfer.setData(PERSON_DRAG, person.id);
        e.dataTransfer.effectAllowed = 'move';
      }}
      onDragOver={(e) => {
        // Only another person's card can be dropped here, never onto itself.
        if (!e.dataTransfer.types.includes(PERSON_DRAG) || dragging.current === person.id) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setDropActive(true);
      }}
      onDragEnd={() => {
        dragging.current = null;
      }}
      onDragLeave={() => setDropActive(false)}
      onDrop={(e) => {
        setDropActive(false);
        const source = e.dataTransfer.getData(PERSON_DRAG);
        if (!source || source === person.id) return;
        e.preventDefault();
        onDropPerson(source);
      }}
    >
      <Link
        to={`/people/${person.id}`}
        onClick={(event) => {
          if (!selecting) return;
          event.preventDefault();
          onSelect(event.shiftKey);
        }}
        draggable={false}
        className="person-face"
        aria-label={`${label}, ${person.face_count} ${person.face_count === 1 ? 'photo' : 'photos'}`}
      >
        {person.cover_face_id ? (
          <img
            src={faceImageUrl(libraryId, person.cover_face_id)}
            alt=""
            loading="lazy"
            draggable={false}
          />
        ) : (
          <span className="person-face-fallback" aria-hidden="true">
            {person.name ? person.name.slice(0, 1).toUpperCase() : <Icon name="person" size={32} />}
          </span>
        )}
      </Link>
      <button
        type="button"
        className="person-check"
        role="checkbox"
        aria-checked={selected}
        aria-label={`Select ${label}`}
        onClick={(event) => onSelect(event.shiftKey)}
      >
        <Icon name="check" size={16} />
      </button>
      <div className="person-meta">
        {person.name ? (
          <span className="person-name">{person.name}</span>
        ) : (
          <button
            type="button"
            className="link-button person-name"
            onClick={() => edits.startRename(person)}
          >
            Add a name
          </button>
        )}
        <span className="person-count">
          {person.face_count} {person.face_count === 1 ? 'photo' : 'photos'}
        </span>
      </div>
      <button
        type="button"
        className="icon-button person-options"
        aria-label={`Options for ${label}`}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        onClick={menu.toggle}
      >
        <Icon name="more" />
      </button>
      {menu.anchor && (
        <Menu
          anchor={menu.anchor}
          align="end"
          label={`Options for ${label}`}
          onClose={menu.close}
          items={[
            { id: 'faces', label: 'Manage faces', icon: 'person', onSelect: onToggle },
            {
              id: 'rename',
              label: 'Rename',
              icon: 'edit',
              onSelect: () => edits.startRename(person),
            },
            {
              id: 'merge',
              label: 'Merge into…',
              icon: 'people',
              onSelect: () => edits.startMerge([person]),
            },
            'separator',
            {
              id: 'delete',
              label: 'Delete',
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
        open={expanded}
        onClose={onToggle}
        edits={edits}
      />
    </article>
  );
}

export default function PeoplePage() {
  const gate = useLibraryGate();
  const { user } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();

  const selected = searchParams.get('person');

  const data = useLibraryResource<PeopleData>(
    loadPeople,
    [],
    true,
    // Kept across visits: coming back from a person shows everybody at once.
    PEOPLE_CACHE,
  );

  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const toast = useToast();

  const [purging, setPurging] = useState(false);
  const [purgingBusy, setPurgingBusy] = useState(false);
  const [purgingError, setPurgingError] = useState<string | null>(null);
  const tools = useMenuButton();

  const people = useMemo(() => data.data?.people ?? [], [data.data]);
  const libraryId = data.libraryId;

  const edits = usePeopleEdits({
    libraryId,
    people,
    snapshot: data.data,
    reload: data.reload,
    onMerged: () => stopSelecting(),
    onDeleted: () => stopSelecting(),
  });
  const { gone } = edits;

  // Choosing several people: a check on each portrait, or "Select" up top.
  const peopleIds = useMemo(() => people.map((p) => p.id), [people]);
  const picked = useFaceSelection(peopleIds);
  const [selectMode, setSelectMode] = useState(false);
  const selecting = selectMode || picked.selected.size > 0;
  const pickedPeople = people.filter((p) => picked.selected.has(p.id));
  const stopSelecting = () => {
    setSelectMode(false);
    picked.clear();
  };
  useEffect(() => {
    if (!selecting) return;
    const onKey = (event: KeyboardEvent) => {
      const el = event.target;
      if (event.defaultPrevented || document.querySelector('dialog[open], [role="dialog"]')) return;
      if (el instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      if (event.key === 'Escape') {
        stopSelecting();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        event.preventDefault();
        picked.select(peopleIds);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Coming back from a person's page lands where the grid was left.
  useScrollMemory(libraryId ? `people|${libraryId}` : null, data.data !== null);

  const unassigned = useMemo(
    () => (data.data?.unassigned ?? []).filter((f) => !gone.has(f.id)),
    [data.data, gone],
  );
  const unassignedIds = useMemo(() => unassigned.map((f) => f.id), [unassigned]);
  const poolSelection = useFaceSelection(unassignedIds);

  // `?person=<id>` deep-links from the viewer's people panel and from search.
  // Following it is a state adjustment during render rather than an effect, so
  // the card is already expanded on the first paint.
  const deepLinked = selected !== null && people.some((p) => p.id === selected);
  const [prevDeepLink, setPrevDeepLink] = useState<string | null>(null);
  if (deepLinked && prevDeepLink !== selected) {
    setPrevDeepLink(selected);
    setExpanded(selected);
  } else if (!deepLinked && prevDeepLink !== null) {
    setPrevDeepLink(null);
  }

  // A pass may already be running (after a scan, an upload, or a threshold
  // change): show it, and refresh once it is done.
  const runningOnLoad = data.data?.status.running === true;
  const working = busy ?? (runningOnLoad ? 'working' : null);

  // A large library can hold thousands of unplaced faces; each one shown is a
  // crop the server has to produce, so they are shown a page at a time.
  const [facesShown, setFacesShown] = useState(FACES_PAGE);

  // While a pass runs, read the status every second for the progress bar.
  const [liveStatus, setLiveStatus] = useState<FaceStatus | null>(null);
  useEffect(() => {
    if (working === null || !libraryId) return;
    let live = true;
    const tick = () =>
      getFaceRunStatus(libraryId).then(
        (st) => {
          if (live) setLiveStatus(st);
        },
        () => {},
      );
    void tick();
    const interval = setInterval(tick, 1000);
    return () => {
      live = false;
      clearInterval(interval);
      setLiveStatus(null);
    };
  }, [working, libraryId]);
  useEffect(() => {
    if (!runningOnLoad || !libraryId) return;
    let live = true;
    void waitForFacePasses(libraryId).then(() => {
      if (live) data.reload();
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runningOnLoad, libraryId]);

  const runPass = (kind: 'detect' | 'cluster') => {
    if (!libraryId) return;
    setBusy(kind);
    setActionError(null);
    const call = kind === 'detect' ? runFacePass : clusterFaces;
    call(libraryId)
      // The pass runs on the server; wait for it rather than guessing.
      .then(() => waitForFacePasses(libraryId))
      // Only for the message: it must not fail the pass that just finished.
      .then(() => getFaceStatus(libraryId).catch(() => null))
      .then((status) => {
        data.reload();
        if (!status) return;
        toast({
          message: `${status.people} ${status.people === 1 ? 'person' : 'people'} found; ${status.unassigned} ${status.unassigned === 1 ? 'face' : 'faces'} to review.`,
          tone: 'success',
        });
      })
      .catch((e: unknown) => setActionError(message(e)))
      .finally(() => setBusy(null));
  };

  const confirmPurge = () => {
    if (!libraryId) return;
    setPurgingBusy(true);
    setPurgingError(null);
    purgeFaces(libraryId)
      .then((resp) => {
        toast({ message: `Removed ${resp.faces_removed} faces.`, tone: 'success' });
        setPurging(false);
        data.reload();
      })
      .catch((e: unknown) => setPurgingError(message(e)))
      .finally(() => setPurgingBusy(false));
  };

  if (gate.kind === 'loading') {
    return (
      <main className="page people-page">
        <LoadingState label="Loading libraries…" />
      </main>
    );
  }

  const header = (
    <PageHeader
      title="People"
      subtitle={
        data.data?.status?.enabled ? (
          <span data-testid="people-stats">
            {data.data.status.people} {data.data.status.people === 1 ? 'person' : 'people'}
            {data.data.status.unassigned > 0 &&
              ` · ${data.data.status.unassigned} ${data.data.status.unassigned === 1 ? 'face' : 'faces'} to review`}
          </span>
        ) : undefined
      }
      controls={
        data.data?.status?.enabled && (
          <>
            {people.length > 0 && (
              <button
                type="button"
                className={selecting ? 'button active' : 'button'}
                aria-pressed={selecting}
                onClick={() => (selecting ? stopSelecting() : setSelectMode(true))}
                data-testid="select-people"
              >
                <Icon name="select-all" />
                Select
              </button>
            )}
            <button
              type="button"
              className="button"
              aria-haspopup="menu"
              aria-expanded={tools.open}
              onClick={tools.toggle}
              disabled={working !== null}
            >
              <Icon name="spark" />
              {working === 'detect'
                ? 'Looking for faces…'
                : working === 'cluster'
                  ? 'Grouping…'
                  : working === 'working'
                    ? 'Finding people…'
                    : 'Find people'}
            </button>
            {tools.anchor && (
              <Menu
                anchor={tools.anchor}
                align="end"
                label="Face tools"
                onClose={tools.close}
                items={[
                  {
                    id: 'detect',
                    label: 'Look for new faces',
                    icon: 'search',
                    onSelect: () => runPass('detect'),
                    testId: 'detect-faces',
                  },
                  {
                    id: 'cluster',
                    label: 'Group similar faces',
                    icon: 'people',
                    onSelect: () => runPass('cluster'),
                    testId: 'cluster-faces',
                  },
                  'separator',
                  {
                    id: 'purge',
                    label: 'Remove all face data…',
                    icon: 'trash',
                    danger: true,
                    onSelect: () => setPurging(true),
                    testId: 'purge-faces',
                  },
                ]}
              />
            )}
          </>
        )
      }
    />
  );

  if (gate.kind === 'error') {
    return (
      <main className="page people-page">
        {header}
        <ErrorState message={gate.message} onRetry={data.reload} />
      </main>
    );
  }

  if (gate.kind === 'empty') {
    return (
      <main className="page people-page">
        {header}
        <NoLibrariesState isAdmin={user?.role === 'admin'} />
      </main>
    );
  }

  const payload = data.data;
  const status = payload?.status ?? null;
  const enabled = Boolean(status?.enabled);
  const shownUnassigned = unassigned.slice(0, facesShown);
  const shownIds = shownUnassigned.map((f) => f.id);
  const chosenInPool = () => unassignedIds.filter((id) => poolSelection.selected.has(id));

  return (
    <main className="page people-page">
      {selecting && (
        <SelectionToolbar
          count={picked.selected.size}
          total={people.length}
          onClear={stopSelecting}
          onSelectAll={() => picked.select(peopleIds)}
          onDeleteKey={() => edits.startDelete(pickedPeople)}
          actions={[
            {
              id: 'merge',
              label: 'Merge',
              icon: 'people',
              disabled: pickedPeople.length < 2,
              onClick: () => edits.startMerge(pickedPeople),
              testId: 'people-merge-selected',
            },
            {
              id: 'rename',
              label: 'Rename',
              icon: 'edit',
              disabled: pickedPeople.length !== 1,
              onClick: () => edits.startRename(pickedPeople[0]!),
            },
            {
              id: 'delete',
              label: 'Delete',
              icon: 'trash',
              danger: true,
              disabled: pickedPeople.length === 0,
              onClick: () => edits.startDelete(pickedPeople),
              testId: 'people-delete-selected',
            },
          ]}
        />
      )}
      {header}
      {gate.library.status === 'offline' && <LibraryOfflineNotice library={gate.library} />}

      {data.error && <ErrorState message={data.error} onRetry={data.reload} />}
      {enabled && working !== null && <FacePassProgress status={liveStatus} />}
      {(actionError ?? edits.error) && (
        <p className="error-text" role="alert">
          {actionError ?? edits.error}
        </p>
      )}
      {data.loading && (
        <div className="people-grid" aria-hidden="true">
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} className="skeleton person-skeleton" />
          ))}
        </div>
      )}

      {!data.loading && payload?.unsupported && (
        <EmptyState title="People isn't available here" testId="faces-unsupported" icon="people">
          <p>
            This Cairn server can't recognize faces, so it can't group photos by person. Everything
            else in your library works as usual.
          </p>
        </EmptyState>
      )}

      {!data.loading && payload && !enabled && !payload.unsupported && (
        <EmptyState title="Machine learning is turned off" testId="faces-disabled" icon="people">
          <p>
            People needs machine learning, which is switched off on this server, so faces are not
            being detected or grouped. The people already found are kept and come back when it is
            turned on again.
          </p>
          {user?.role === 'admin' ? (
            <p>
              Turn it on in <Link to="/ml">Machine learning</Link>.
            </p>
          ) : (
            <p>Ask an administrator to turn on machine learning.</p>
          )}
        </EmptyState>
      )}

      {enabled && status && (
        <>
          {people.length === 0 ? (
            <EmptyState title="No people yet" testId="people-empty" icon="people">
              <p>
                Use “Find people” to look for faces in your photos. Name the groups that appear, and
                Cairn will keep recognizing them.
              </p>
            </EmptyState>
          ) : (
            <section aria-label="People in your library">
              <div className="people-grid" data-testid="people-grid">
                {people.map((person) => (
                  <PersonCard
                    key={person.id}
                    libraryId={gate.libraryId}
                    person={person}
                    people={people}
                    expanded={expanded === person.id}
                    onToggle={() =>
                      setExpanded((current) => (current === person.id ? null : person.id))
                    }
                    selecting={selecting}
                    selected={picked.selected.has(person.id)}
                    onSelect={(range) => picked.toggle(person.id, range)}
                    onDropPerson={(sourceId) => {
                      const source = people.find((p) => p.id === sourceId);
                      if (source && source.id !== person.id) edits.startDropMerge(source, person);
                    }}
                    edits={edits}
                  />
                ))}
              </div>
            </section>
          )}

          {unassigned.length > 0 && (
            <section className="section" aria-labelledby="unassigned-title">
              <div className="section-head">
                <h2 id="unassigned-title" className="section-title">
                  Who is this?
                </h2>
              </div>
              <p className="secondary-text">
                Faces Cairn found but could not place. Choose who each one is, or add them as a new
                person.
              </p>
              <FaceSelectionBar
                selection={poolSelection}
                shown={shownIds}
                all={unassignedIds}
                busy={edits.busy}
                testId="unassigned-selection"
              >
                <FacePersonPicker
                  people={people}
                  placeholder="Selected are…"
                  onPick={(personId) => edits.moveFaces(chosenInPool(), personId)}
                  onNewPerson={() => edits.startNewPerson(chosenInPool())}
                />
                <button
                  type="button"
                  className="button danger-button button-sm"
                  onClick={() => edits.startDeleteFaces(chosenInPool())}
                  disabled={edits.busy}
                  data-testid="unassigned-delete-selected"
                >
                  Delete {poolSelection.selected.size.toLocaleString()}
                </button>
              </FaceSelectionBar>
              <div className="face-grid" data-testid="unassigned-faces">
                {shownUnassigned.map((face) => (
                  <FaceTile
                    key={face.id}
                    libraryId={gate.libraryId}
                    faceId={face.id}
                    selected={poolSelection.selected.has(face.id)}
                    onToggle={(range) => poolSelection.toggle(face.id, range)}
                  >
                    <FacePersonPicker
                      people={people}
                      placeholder="Choose a person…"
                      onPick={(personId) => edits.moveFace(face.id, personId)}
                      onNewPerson={() => edits.startNewPerson([face.id])}
                    />
                    <button
                      type="button"
                      className="button ghost-button button-sm"
                      onClick={() => edits.deleteFace(face.id)}
                      title="Delete this face. Cairn will not suggest it again; the photo is kept."
                    >
                      Delete
                    </button>
                  </FaceTile>
                ))}
              </div>
              {unassigned.length > shownUnassigned.length && (
                <div className="people-more">
                  <span className="secondary-text">
                    Showing {shownUnassigned.length.toLocaleString()} of{' '}
                    {unassigned.length.toLocaleString()} faces
                  </span>
                  <button
                    type="button"
                    className="button"
                    onClick={() => setFacesShown((n) => n + FACES_PAGE)}
                    data-testid="unassigned-more"
                  >
                    Show more
                  </button>
                </div>
              )}
            </section>
          )}
        </>
      )}

      {edits.dialogs}

      <ConfirmDialog
        open={purging}
        title="Remove every detected face?"
        destructive
        confirmLabel="Purge"
        busy={purgingBusy}
        error={purgingError}
        message={
          <p>
            Cairn will delete all detected faces and every grouping they produced. The photos
            themselves are not touched, and the people you named become unnamed again. This cannot
            be undone.
          </p>
        }
        onCancel={() => setPurging(false)}
        onConfirm={confirmPurge}
        testId="purge-faces-dialog"
      />

      {selected && (
        <button type="button" className="visually-hidden" onClick={() => setSearchParams({})}>
          Clear person filter
        </button>
      )}
    </main>
  );
}
