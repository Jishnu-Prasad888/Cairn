/**
 * Progress of the face pass running on the server: "Looking for faces — 56 of
 * 460 photos" with a bar while photos are scanned, then an indeterminate bar
 * while the faces found are grouped into people. Shown wherever a pass can be
 * watched (People, Machine learning), fed by the face status endpoint.
 */

import type { FaceStatus } from '../api/types';
import './FacePassProgress.css';

const fmt = (n: number) => n.toLocaleString();

export function FacePassProgress({ status }: { status: FaceStatus | null }) {
  const done = status?.progress_done ?? 0;
  const total = status?.progress_total ?? 0;
  const scanning = total > 0;
  const pct = scanning ? Math.min(100, Math.round((done / total) * 100)) : null;
  return (
    <div className="face-pass-progress" data-testid="face-pass-progress">
      <div
        className="face-pass-track"
        role="progressbar"
        aria-label={scanning ? 'Photos checked for faces' : 'Grouping faces'}
        aria-valuemin={0}
        aria-valuemax={scanning ? total : undefined}
        aria-valuenow={scanning ? done : undefined}
      >
        <span
          className={pct === null ? 'face-pass-bar indeterminate' : 'face-pass-bar'}
          style={pct === null ? undefined : { width: `${pct}%` }}
        />
      </div>
      <span className="face-pass-note" role="status">
        {scanning
          ? `Looking for faces — ${fmt(done)} of ${fmt(total)} photos (${pct}%)`
          : status?.running
            ? 'Grouping faces into people…'
            : 'Starting…'}
      </span>
    </div>
  );
}
