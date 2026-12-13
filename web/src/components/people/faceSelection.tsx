/**
 * Choosing several faces at once on the People page: a checkbox on every face,
 * shift-click for a run of them, "Select all", and a bar of actions for what
 * is chosen.
 */

import type { ReactNode } from 'react';

import { faceImageUrl } from '../../api/queries';
import type { FaceSelection } from './faceSelectionState';
import './people.css';

interface FaceTileProps {
  libraryId: string;
  faceId: string;
  selected: boolean;
  onToggle: (range: boolean) => void;
  children: ReactNode;
}

/** One face: clicking the picture or its box selects it; shift-click for a run. */
export function FaceTile({ libraryId, faceId, selected, onToggle, children }: FaceTileProps) {
  return (
    <figure
      className={selected ? 'face-tile is-selected' : 'face-tile'}
      data-testid={`face-tile-${faceId}`}
    >
      <label className="face-pick">
        <img src={faceImageUrl(libraryId, faceId)} alt="" loading="lazy" draggable={false} />
        <input
          type="checkbox"
          className="face-check"
          checked={selected}
          aria-label="Select this face"
          onChange={(event) => {
            const native = event.nativeEvent as Event & { shiftKey?: boolean };
            onToggle(native.shiftKey === true || shiftHeld);
          }}
        />
      </label>
      <figcaption>{children}</figcaption>
    </figure>
  );
}

// A change event does not say whether Shift was down, so remember it from the
// keyboard: shift-click then selects a run of faces.
let shiftHeld = false;
if (typeof window !== 'undefined') {
  const track = (event: KeyboardEvent | MouseEvent) => {
    shiftHeld = event.shiftKey;
  };
  window.addEventListener('keydown', track, true);
  window.addEventListener('keyup', track, true);
  window.addEventListener('mousedown', track, true);
}

interface FaceSelectionBarProps {
  selection: FaceSelection;
  /** Faces currently on screen, in order. */
  shown: readonly string[];
  /** Every face in this list, including ones not shown yet. */
  all: readonly string[];
  busy: boolean;
  /** Actions for the chosen faces, shown once something is chosen. */
  children: ReactNode;
  testId?: string;
}

/** "Select all" and friends, plus the actions for the chosen faces. */
export function FaceSelectionBar({
  selection,
  shown,
  all,
  busy,
  children,
  testId,
}: FaceSelectionBarProps) {
  const count = selection.selected.size;
  return (
    <div
      className={count > 0 ? 'face-selection-bar is-active' : 'face-selection-bar'}
      role="toolbar"
      aria-label="Choose faces"
      data-testid={testId}
    >
      <span className="face-selection-count" aria-live="polite">
        {count > 0
          ? `${count.toLocaleString()} selected`
          : 'Tick faces to act on several at once (shift-click selects a run).'}
      </span>
      <div className="face-selection-actions">
        {shown.length < all.length && count < shown.length && (
          <button
            type="button"
            className="button button-sm"
            onClick={() => selection.select(shown)}
            disabled={busy}
          >
            Select shown ({shown.length.toLocaleString()})
          </button>
        )}
        {count < all.length && (
          <button
            type="button"
            className="button button-sm"
            onClick={() => selection.select(all)}
            disabled={busy}
          >
            Select all ({all.length.toLocaleString()})
          </button>
        )}
        {count > 0 && (
          <button
            type="button"
            className="button ghost-button button-sm"
            onClick={selection.clear}
            disabled={busy}
          >
            Clear
          </button>
        )}
        {count > 0 && children}
      </div>
    </div>
  );
}
