/**
 * Every face filed under one person, to correct: choose the cover, move faces
 * to someone else, or take them off, one at a time or several at once.
 */

import { useEffect, useMemo, useState } from 'react';

import { getPerson } from '../../api/queries';
import type { FaceSummary, Person } from '../../api/types';
import { Dialog } from '../Dialog';
import { LoadingState } from '../States';
import { FacePersonPicker } from './FacePersonPicker';
import { FaceSelectionBar, FaceTile } from './faceSelection';
import { useFaceSelection } from './faceSelectionState';
import type { PeopleEdits } from './usePeopleEdits';
import './people.css';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface PersonFacesDialogProps {
  libraryId: string;
  person: Person;
  /** Everyone, for the "Move to…" choice on each face. */
  people: Person[];
  open: boolean;
  onClose: () => void;
  edits: PeopleEdits;
}

export function PersonFacesDialog({
  libraryId,
  person,
  people,
  open,
  onClose,
  edits,
}: PersonFacesDialogProps) {
  const { gone } = edits;
  // A person's faces are only fetched when this dialog is open, so a library with
  // thousands of people does not fetch thousands of image lists. The result is
  // tagged with the person it belongs to, which keeps a re-opened card from
  // re-fetching and lets the render derive loading/error from a comparison
  // instead of a flag flipped around the request.
  const [request, setRequest] = useState<
    { key: string; faces: FaceSummary[] } | { key: string; error: string } | null
  >(null);

  const personId = person.id;
  // Keyed on the face count too, so moving a face in or out re-reads the list.
  const requestKey = `${personId}:${person.face_count}`;
  const settled = request?.key === requestKey ? request : null;
  const needsFetch = open && settled === null;

  useEffect(() => {
    if (!needsFetch) return;
    let cancelled = false;
    getPerson(libraryId, personId)
      .then((resp) => {
        if (!cancelled) setRequest({ key: requestKey, faces: resp.faces ?? [] });
      })
      .catch((e: unknown) => {
        if (!cancelled) setRequest({ key: requestKey, error: message(e) });
      });
    return () => {
      cancelled = true;
    };
  }, [libraryId, needsFetch, personId, requestKey]);

  // While the list is read again (after a face moved or was deleted), the
  // faces already shown stay, minus the ones that just left.
  const fetched = request !== null && 'faces' in request ? request.faces : null;
  const faces = useMemo(
    () => (fetched === null ? null : fetched.filter((f) => !gone.has(f.id))),
    [fetched, gone],
  );
  const facesError = settled !== null && 'error' in settled ? settled.error : null;
  const faceIds = useMemo(() => (faces ?? []).map((f) => f.id), [faces]);
  const selection = useFaceSelection(faceIds);
  const chosen = () => faceIds.filter((id) => selection.selected.has(id));
  const close = () => {
    selection.clear();
    onClose();
  };

  const label = person.name || 'Unnamed person';

  return (
    <Dialog
      open={open}
      title={`Faces of ${label}`}
      onClose={close}
      size="medium"
      testId={`person-faces-${person.id}`}
    >
      {faces === null && facesError === null && <LoadingState label="Loading faces…" />}
      {facesError && (
        <p className="error-text" role="alert">
          {facesError}
        </p>
      )}
      {faces !== null && faces.length === 0 && <p className="muted">No faces yet.</p>}
      {faces !== null && faces.length > 0 && (
        <FaceSelectionBar
          selection={selection}
          shown={faceIds}
          all={faceIds}
          busy={edits.busy}
          testId={`person-face-selection-${person.id}`}
        >
          <FacePersonPicker
            people={people}
            currentId={person.id}
            placeholder="Move selected to…"
            onPick={(to) => edits.moveFaces(chosen(), to)}
            onNewPerson={() => edits.startNewPerson(chosen())}
          />
          <button
            type="button"
            className="button button-sm"
            onClick={() => edits.unassignFaces(person.id, chosen())}
            disabled={edits.busy}
          >
            Not {label}
          </button>
          <button
            type="button"
            className="button danger-button button-sm"
            onClick={() => edits.startDeleteFaces(chosen())}
            disabled={edits.busy}
            data-testid="person-faces-delete-selected"
          >
            Delete {selection.selected.size.toLocaleString()}
          </button>
        </FaceSelectionBar>
      )}
      {faces !== null && faces.length > 0 && (
        <div className="face-grid">
          {faces.map((face) => (
            <FaceTile
              key={face.id}
              libraryId={libraryId}
              faceId={face.id}
              selected={selection.selected.has(face.id)}
              onToggle={(range) => selection.toggle(face.id, range)}
            >
              <button
                type="button"
                className="button button-sm"
                onClick={() => edits.setCover(person.id, face.id)}
                disabled={person.cover_face_id === face.id}
              >
                {person.cover_face_id === face.id ? 'Cover' : 'Set cover'}
              </button>
              <FacePersonPicker
                people={people}
                currentId={person.id}
                placeholder="Move to…"
                onPick={(to) => edits.moveFace(face.id, to)}
                onNewPerson={() => edits.startNewPerson([face.id])}
              />
              <button
                type="button"
                className="button ghost-button button-sm"
                onClick={() => edits.unassignFace(person.id, face.id)}
              >
                Not {label}
              </button>
              <button
                type="button"
                className="button ghost-button button-sm"
                onClick={() => edits.deleteFace(face.id)}
                title="Delete this face. Cairn will not suggest it again; the photo is kept."
              >
                Delete face
              </button>
            </FaceTile>
          ))}
        </div>
      )}
    </Dialog>
  );
}
