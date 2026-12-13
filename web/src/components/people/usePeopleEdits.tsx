/**
 * Correcting who is who: rename, merge and delete people, and move, take off
 * or delete their faces. The People page and a person's own page share it, so
 * the dialogs, the wording and what happens afterwards are the same in both.
 *
 * The caller renders `dialogs` and `error` once and calls the `start…`
 * functions from its menus; everything that cannot be undone asks first.
 */

import { type ReactElement, useState } from 'react';

import { waitForFacePasses } from '../../api/facePasses';
import {
  assignFace,
  assignFaces,
  createPerson,
  deleteFace,
  deleteFaces as deleteManyFaces,
  deletePeople,
  deletePerson,
  getFaceRunStatus,
  mergeManyPeople,
  mergePeople,
  renamePerson,
  setPersonCover,
  unassignFace,
  unassignFaces,
} from '../../api/queries';
import type { Person } from '../../api/types';
import { ConfirmDialog, Dialog, PromptDialog } from '../Dialog';
import { useToast } from '../ui/Toast';
import './people.css';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A name Cairn made up ("Person 12"), as opposed to one somebody typed. */
const AUTO_NAME = /^Person \d+$/;

/** Who to keep by default: somebody with a real name, then the most photos. */
function bestToKeep(people: readonly Person[]): string {
  const named = (p: Person) => (p.name && !AUTO_NAME.test(p.name) ? 1 : 0);
  const best = [...people].sort((a, b) => named(b) - named(a) || b.face_count - a.face_count)[0];
  return best?.id ?? '';
}

export interface PeopleEditsOptions {
  libraryId: string;
  /** Everyone in the library. */
  people: Person[];
  /** The loaded data; when a new answer arrives, hidden faces are forgotten. */
  snapshot: unknown;
  reload: () => void;
  /** People were folded into `keptId`. */
  onMerged?: ((keptId: string, sourceIds: string[]) => void) | undefined;
  onDeleted?: ((personIds: string[]) => void) | undefined;
}

export interface PeopleEdits {
  /** Faces just deleted or moved away, hidden until the next answer arrives. */
  gone: ReadonlySet<string>;
  /** A change to several faces is being saved. */
  busy: boolean;
  /** Why the last small edit failed. */
  error: string | null;
  startRename: (person: Person) => void;
  /** One person: choose who to merge them into. Several: choose who to keep. */
  startMerge: (people: Person[]) => void;
  /** `source` was dropped on `target`. */
  startDropMerge: (source: Person, target: Person) => void;
  startDelete: (people: Person[]) => void;
  startNewPerson: (faceIds: string[]) => void;
  startDeleteFaces: (faceIds: string[]) => void;
  moveFace: (faceId: string, personId: string) => void;
  moveFaces: (faceIds: string[], personId: string) => void;
  unassignFace: (personId: string, faceId: string) => void;
  unassignFaces: (personId: string, faceIds: string[]) => void;
  deleteFace: (faceId: string) => void;
  setCover: (personId: string, faceId: string) => void;
  dialogs: ReactElement;
}

export function usePeopleEdits({
  libraryId,
  people,
  snapshot,
  reload,
  onMerged,
  onDeleted,
}: PeopleEditsOptions): PeopleEdits {
  const toast = useToast();
  const [actionError, setActionError] = useState<string | null>(null);

  const [renaming, setRenaming] = useState<Person | null>(null);
  const [renamingBusy, setRenamingBusy] = useState(false);
  const [renamingError, setRenamingError] = useState<string | null>(null);

  const [merging, setMerging] = useState<Person[] | null>(null);
  const [mergeTarget, setMergeTarget] = useState('');
  const [mergingBusy, setMergingBusy] = useState(false);
  const [mergingError, setMergingError] = useState<string | null>(null);

  // A card dropped on another: ask once, then merge into the one it landed on.
  const [dropMerge, setDropMerge] = useState<{ source: Person; target: Person } | null>(null);

  const [deleting, setDeleting] = useState<Person[] | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deletingError, setDeletingError] = useState<string | null>(null);
  // Deleting a group usually means "forget these faces"; without them gone,
  // the next regroup would form the same group again.
  const [deleteFaces, setDeleteFaces] = useState(true);

  // Faces deleted or placed here vanish at once; the next answer from the
  // server (which no longer has them where they were) takes over.
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const [goneFor, setGoneFor] = useState<unknown>(null);
  if (snapshot !== goneFor) {
    setGoneFor(snapshot);
    if (gone.size > 0) setGone(new Set());
  }
  const hide = (faceIds: readonly string[]) => setGone((prev) => new Set([...prev, ...faceIds]));

  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState<string[] | null>(null);
  const [bulkDeleteError, setBulkDeleteError] = useState<string | null>(null);

  const submitRename = (name: string) => {
    if (!renaming) return;
    setRenamingBusy(true);
    setRenamingError(null);
    renamePerson(libraryId, renaming.id, name)
      .then(() => {
        setRenaming(null);
        reload();
      })
      .catch((e: unknown) => setRenamingError(message(e)))
      .finally(() => setRenamingBusy(false));
  };

  const mergeOptions = !merging
    ? []
    : merging.length > 1
      ? merging
      : people.filter((p) => p.id !== merging[0]?.id);

  const submitMerge = () => {
    if (!merging || !mergeTarget) return;
    const sources = merging.filter((p) => p.id !== mergeTarget);
    const sourceIds = sources.map((p) => p.id);
    const kept = people.find((p) => p.id === mergeTarget)?.name || 'the person you chose';
    setMergingBusy(true);
    setMergingError(null);
    // The target is the survivor; the sources are the people being absorbed.
    mergeManyPeople(libraryId, mergeTarget, sourceIds)
      .then(() => {
        toast({
          message:
            sources.length === 1
              ? `Merged ${sources[0]!.name || 'the group'} into ${kept}.`
              : `Merged ${sources.length} people into ${kept}.`,
          tone: 'success',
        });
        setMerging(null);
        onMerged?.(mergeTarget, sourceIds);
        refreshAfterRegroup();
      })
      .catch((e: unknown) => setMergingError(message(e)))
      .finally(() => setMergingBusy(false));
  };

  const confirmDropMerge = () => {
    if (!dropMerge) return;
    const { source, target } = dropMerge;
    setMergingBusy(true);
    setMergingError(null);
    mergePeople(libraryId, target.id, source.id)
      .then((r) => {
        const joined = r.consolidated ?? 0;
        toast({
          message:
            `Merged ${source.name || 'the group'} into ${target.name || 'the group'}.` +
            (joined > 0
              ? ` ${joined} similar ${joined === 1 ? 'group was' : 'groups were'} joined too.`
              : '') +
            ' Cairn will use both when recognising them.',
          tone: 'success',
        });
        setDropMerge(null);
        onMerged?.(target.id, [source.id]);
        reload();
      })
      .catch((e: unknown) => setMergingError(message(e)))
      .finally(() => setMergingBusy(false));
  };

  const confirmDelete = () => {
    if (!deleting) return;
    const ids = deleting.map((p) => p.id);
    setDeletingBusy(true);
    setDeletingError(null);
    const call: Promise<unknown> =
      ids.length === 1
        ? deletePerson(libraryId, ids[0]!, deleteFaces)
        : deletePeople(libraryId, ids, deleteFaces);
    call
      .then(() => {
        setDeleting(null);
        toast({
          message:
            deleting.length === 1
              ? `Deleted ${deleting[0]!.name || 'the group'}. The photos are kept.`
              : `Deleted ${deleting.length} people. The photos are kept.`,
          tone: 'success',
        });
        onDeleted?.(ids);
        refreshAfterRegroup();
      })
      .catch((e: unknown) => setDeletingError(message(e)))
      .finally(() => setDeletingBusy(false));
  };

  const deletingFaces = (deleting ?? []).reduce((n, p) => n + p.face_count, 0);
  const mergingOne = merging?.length === 1 ? merging[0]! : null;
  const mergingName = mergingOne?.name || 'this group';

  // Some hand edits make the server regroup in the background (so a new person
  // is used for matching at once): show the edit now, and the regroup when it
  // is done. Without a regroup, reading everything once is enough.
  const refreshAfterRegroup = () => {
    getFaceRunStatus(libraryId)
      .then((status) => status.running)
      .catch(() => false)
      .then((regrouping) => {
        reload();
        if (regrouping) void waitForFacePasses(libraryId).then(() => reload());
      });
  };

  const deleteOneFace = (faceId: string) => {
    setActionError(null);
    deleteFace(libraryId, faceId)
      .then(() => {
        hide([faceId]);
        toast({ message: 'Face deleted. The photo itself is kept.', tone: 'success' });
        reload();
      })
      .catch((e: unknown) => setActionError(message(e)));
  };

  const unassignOne = (personId: string, faceId: string) => {
    setActionError(null);
    unassignFace(libraryId, personId, faceId)
      .then(() => {
        hide([faceId]);
        reload();
      })
      .catch((e: unknown) => setActionError(message(e)));
  };

  const setCover = (personId: string, faceId: string) => {
    setActionError(null);
    setPersonCover(libraryId, personId, faceId)
      .then(reload)
      .catch((e: unknown) => setActionError(message(e)));
  };

  const assignOne = (faceId: string, personId: string) => {
    setActionError(null);
    assignFace(libraryId, personId, faceId)
      .then(() => {
        hide([faceId]);
        refreshAfterRegroup();
      })
      .catch((e: unknown) => setActionError(message(e)));
  };

  const personName = (personId: string) =>
    people.find((p) => p.id === personId)?.name || 'the person you chose';
  const facesLabel = (n: number) => `${n.toLocaleString()} ${n === 1 ? 'face' : 'faces'}`;

  // Several faces at once: one request moves them all, or none of them.
  const bulkMove = (faceIds: string[], move: () => Promise<unknown>, done: string) => {
    if (!libraryId || faceIds.length === 0) return;
    setBulkBusy(true);
    setActionError(null);
    move()
      .then(() => {
        hide(faceIds);
        toast({ message: done, tone: 'success' });
        refreshAfterRegroup();
      })
      .catch((e: unknown) => {
        toast({
          message: `Could not move ${facesLabel(faceIds.length)}: ${message(e)}`,
          tone: 'error',
        });
        reload();
      })
      .finally(() => setBulkBusy(false));
  };

  const bulkAssign = (faceIds: string[], personId: string) =>
    bulkMove(
      faceIds,
      () => assignFaces(libraryId, personId, faceIds),
      `Moved ${facesLabel(faceIds.length)} to ${personName(personId)}.`,
    );

  const bulkUnassign = (personId: string, faceIds: string[]) =>
    bulkMove(
      faceIds,
      () => unassignFaces(libraryId, personId, faceIds),
      `${facesLabel(faceIds.length)} taken off ${personName(personId)}.`,
    );

  const startBulkDelete = (faceIds: string[]) => {
    if (faceIds.length === 0) return;
    setBulkDeleteError(null);
    setBulkDeleting(faceIds);
  };

  const confirmBulkDelete = () => {
    if (!bulkDeleting) return;
    const faceIds = bulkDeleting;
    setBulkBusy(true);
    setBulkDeleteError(null);
    deleteManyFaces(libraryId, faceIds)
      .then((n) => {
        hide(faceIds);
        setBulkDeleting(null);
        toast({
          message: `Deleted ${facesLabel(n)}. The photos themselves are kept.`,
          tone: 'success',
        });
        reload();
      })
      .catch((e: unknown) => setBulkDeleteError(message(e)))
      .finally(() => setBulkBusy(false));
  };

  // "New person…" on a face: ask for a name, create them, and place the face.
  const [naming, setNaming] = useState<string[] | null>(null);
  // The person made for `naming`, so trying again after a failed move does
  // not create them twice.
  const [namedPerson, setNamedPerson] = useState<string | null>(null);
  const [namingBusy, setNamingBusy] = useState(false);
  const [namingError, setNamingError] = useState<string | null>(null);

  const startNewPerson = (faceIds: string[]) => {
    if (faceIds.length === 0) return;
    setNamingError(null);
    setNamedPerson(null);
    setNaming(faceIds);
  };

  const submitNewPerson = (name: string) => {
    const faceIds = naming;
    const trimmed = name.trim();
    if (!faceIds) return;
    if (!trimmed) {
      setNamingError('Enter a name.');
      return;
    }
    setNamingBusy(true);
    setNamingError(null);
    const person =
      namedPerson !== null
        ? Promise.resolve(namedPerson)
        : createPerson(libraryId, trimmed).then((resp) => {
            setNamedPerson(resp.person.id);
            return resp.person.id;
          });
    person
      .then((personId) => assignFaces(libraryId, personId, faceIds))
      .then(() => {
        hide(faceIds);
        setNaming(null);
        setNamedPerson(null);
        toast({
          message: `Added ${trimmed}. Cairn is looking for them in your other photos.`,
          tone: 'success',
        });
        refreshAfterRegroup();
      })
      .catch((e: unknown) => setNamingError(message(e)))
      .finally(() => setNamingBusy(false));
  };

  const dialogs = (
    <>
      <PromptDialog
        open={naming !== null}
        title="New person"
        label="Name"
        initialValue=""
        placeholder="Who is this?"
        hint="Cairn will use this face to recognise them in your other photos."
        confirmLabel="Add"
        busy={namingBusy}
        error={namingError}
        onCancel={() => setNaming(null)}
        onConfirm={submitNewPerson}
        testId="new-person-dialog"
      />

      <PromptDialog
        open={renaming !== null}
        title="Rename person"
        label="Name"
        initialValue={renaming?.name ?? ''}
        confirmLabel="Rename"
        busy={renamingBusy}
        error={renamingError}
        onCancel={() => setRenaming(null)}
        onConfirm={submitRename}
        testId="rename-person-dialog"
      />

      <ConfirmDialog
        open={dropMerge !== null}
        title="Are these the same person?"
        confirmLabel="Yes, merge"
        busy={mergingBusy}
        error={mergingError}
        message={
          <p>
            Merge <strong>{dropMerge?.source.name || 'this group'}</strong> into{' '}
            <strong>{dropMerge?.target.name || 'this group'}</strong>? Cairn will treat them as one
            person from now on, use both sets of photos to recognise them, and join any other
            unnamed group that looks like them. This cannot be undone.
          </p>
        }
        onCancel={() => setDropMerge(null)}
        onConfirm={confirmDropMerge}
        testId="drop-merge-dialog"
      />

      <Dialog
        open={merging !== null}
        title={
          mergingOne
            ? `Merge ${mergingName} into another person`
            : `Merge ${merging?.length} people`
        }
        onClose={() => setMerging(null)}
        testId="merge-person-dialog"
        footer={
          <>
            <button
              type="button"
              className="button"
              onClick={() => setMerging(null)}
              disabled={mergingBusy}
            >
              Cancel
            </button>
            <button
              type="button"
              className="button primary-button"
              onClick={submitMerge}
              disabled={mergingBusy || mergeTarget === ''}
            >
              {mergingBusy ? 'Merging…' : 'Merge'}
            </button>
          </>
        }
      >
        {mergingOne ? (
          <p>
            Every face of <strong>{mergingName}</strong> moves to the person you choose, and{' '}
            <strong>{mergingName}</strong> is removed. This cannot be undone.
          </p>
        ) : (
          <p>
            Every face of the {merging?.length} people you selected moves to the one you keep, and
            the others are removed. This cannot be undone.
          </p>
        )}
        <label className="dialog-label" htmlFor="merge-target">
          Keep
        </label>
        <select
          id="merge-target"
          className="dialog-input"
          value={mergeTarget}
          onChange={(event) => setMergeTarget(event.target.value)}
          disabled={mergingBusy}
        >
          <option value="">Choose a person…</option>
          {mergeOptions.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name || `Unnamed person (${person.face_count})`}
            </option>
          ))}
        </select>
        {mergeOptions.length === 0 && (
          <p className="muted">You need at least two people to merge.</p>
        )}
        {mergingError && (
          <p className="error-text" role="alert">
            {mergingError}
          </p>
        )}
      </Dialog>

      <ConfirmDialog
        open={deleting !== null}
        title={
          (deleting?.length ?? 1) === 1
            ? 'Delete this person?'
            : `Delete ${deleting?.length} people?`
        }
        destructive
        confirmLabel="Delete"
        busy={deletingBusy}
        error={deletingError}
        message={
          <>
            <p>
              {deleting?.length === 1 ? (
                <>
                  <strong>{deleting[0]!.name || 'This group'}</strong> will no longer be a person in
                  this library.
                </>
              ) : (
                'They will no longer be people in this library.'
              )}{' '}
              Your photos are not touched.
            </p>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={deleteFaces}
                onChange={(e) => setDeleteFaces(e.target.checked)}
                data-testid="delete-person-faces"
              />
              <span>Also delete their {facesLabel(deletingFaces)}</span>
            </label>
            <p className="muted">
              {deleteFaces
                ? 'Cairn forgets these faces and will not group them again.'
                : 'The faces go back to the pool and may be grouped again.'}
            </p>
          </>
        }
        onCancel={() => setDeleting(null)}
        onConfirm={confirmDelete}
        testId="delete-person-dialog"
      />

      <ConfirmDialog
        open={bulkDeleting !== null}
        title={`Delete ${facesLabel(bulkDeleting?.length ?? 0)}?`}
        destructive
        confirmLabel="Delete"
        busy={bulkBusy}
        error={bulkDeleteError}
        message={
          <p>
            Cairn forgets {bulkDeleting?.length === 1 ? 'this face' : 'these faces'} and will not
            suggest {bulkDeleting?.length === 1 ? 'it' : 'them'} again. The photos themselves are
            not touched.
          </p>
        }
        onCancel={() => setBulkDeleting(null)}
        onConfirm={confirmBulkDelete}
        testId="delete-faces-dialog"
      />
    </>
  );

  return {
    gone,
    busy: bulkBusy,
    error: actionError,
    startRename: (person) => {
      setRenamingError(null);
      setRenaming(person);
    },
    startMerge: (targets) => {
      if (targets.length === 0) return;
      setMergingError(null);
      setMergeTarget(targets.length > 1 ? bestToKeep(targets) : '');
      setMerging(targets);
    },
    startDropMerge: (source, target) => {
      setMergingError(null);
      setDropMerge({ source, target });
    },
    startDelete: (targets) => {
      if (targets.length === 0) return;
      setDeletingError(null);
      setDeleteFaces(true);
      setDeleting(targets);
    },
    startNewPerson,
    startDeleteFaces: startBulkDelete,
    moveFace: assignOne,
    moveFaces: bulkAssign,
    unassignFace: unassignOne,
    unassignFaces: bulkUnassign,
    deleteFace: deleteOneFace,
    setCover,
    dialogs,
  };
}
