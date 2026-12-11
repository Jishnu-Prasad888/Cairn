package ml

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math/bits"
	"time"
)

// SignatureRecord is one stored similarity signature for a file.
type SignatureRecord struct {
	FileID    string
	Provider  string
	Version   int
	Signature uint64
	CreatedAt time.Time
	UpdatedAt time.Time
}

// Store persists similarity signatures in the per-library database
// (ml_signatures table). It is derived data: nothing here is authoritative
// and the whole table may be purged and regenerated.
type Store struct {
	db *sql.DB
}

// NewStore wraps a per-library database pool.
func NewStore(db *sql.DB) *Store {
	return &Store{db: db}
}

// Upsert writes a signature for a file, updating the row when it already
// exists. Signatures are written per-file so a cancelled pass still makes
// progress.
func (s *Store) Upsert(ctx context.Context, rec SignatureRecord) error {
	now := rfc3339(time.Now().UTC())
	_, err := s.db.ExecContext(ctx, `
		INSERT INTO ml_signatures (file_id, provider, version, signature, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT(file_id) DO UPDATE SET
			provider   = excluded.provider,
			version    = excluded.version,
			signature  = excluded.signature,
			updated_at = excluded.updated_at`,
		rec.FileID, rec.Provider, rec.Version,
		int64(rec.Signature), now, now)
	if err != nil {
		return fmt.Errorf("upsert signature: %w", err)
	}
	return nil
}

// Get returns the signature for a file, or nil when not present.
func (s *Store) Get(ctx context.Context, fileID string) (*SignatureRecord, error) {
	row := s.db.QueryRowContext(ctx, `
		SELECT file_id, provider, version, signature, created_at, updated_at
		FROM ml_signatures WHERE file_id = ?`, fileID)
	return s.scanRecord(row)
}

// UnsignedFile is one file missing a signature plus its relative path.
type UnsignedFile struct {
	FileID  string
	RelPath string
}

// FileSignature is one present file's stored signature, for comparing every
// file against every other rather than one against the rest.
type FileSignature struct {
	FileID    string
	Signature uint64
}

// AllSignatures returns every present file's signature for the given
// provider/version, for grouping the whole library into similarity clusters.
func (s *Store) AllSignatures(ctx context.Context, provider string, version int) ([]FileSignature, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT m.file_id, m.signature
		FROM ml_signatures m
		JOIN indexed_files f ON f.id = m.file_id
		WHERE f.status = 'present' AND m.provider = ? AND m.version = ?
		  AND NOT `+skippedSQL("f.rel_path"),
		provider, version)
	if err != nil {
		return nil, fmt.Errorf("query all signatures: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var out []FileSignature
	for rows.Next() {
		var id string
		var sig int64
		if err := rows.Scan(&id, &sig); err != nil {
			return nil, err
		}
		out = append(out, FileSignature{FileID: id, Signature: uint64(sig)})
	}
	return out, rows.Err()
}

// IDsWithoutSignature returns present files that do not yet have a signature
// from the given provider version, with their relative paths. Photos a rule
// skips are left out.
func (s *Store) IDsWithoutSignature(ctx context.Context, provider string, version int) ([]UnsignedFile, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT f.id, f.rel_path
		FROM indexed_files f
		WHERE f.status = 'present'
		  AND f.media_type = 'photo'
		  AND NOT EXISTS (
		      SELECT 1 FROM ml_signatures m
		      WHERE m.file_id = f.id AND m.provider = ? AND m.version = ?
		  )
		  AND NOT EXISTS (
		      SELECT 1 FROM ml_unreadable u
		      WHERE u.file_id = f.id AND u.provider = ? AND u.version = ?
		        AND u.mod_time = f.mod_time
		  )
		  AND NOT `+skippedSQL("f.rel_path"), provider, version, provider, version)
	if err != nil {
		return nil, fmt.Errorf("list files without signature: %w", err)
	}
	defer func() { _ = rows.Close() }()

	var out []UnsignedFile
	for rows.Next() {
		var u UnsignedFile
		if err := rows.Scan(&u.FileID, &u.RelPath); err != nil {
			return nil, err
		}
		out = append(out, u)
	}
	return out, rows.Err()
}

// RelPath returns the stored relative path for a file id, or "" when missing.
func (s *Store) RelPath(ctx context.Context, fileID string) (string, error) {
	var rel string
	err := s.db.QueryRowContext(ctx,
		`SELECT rel_path FROM indexed_files WHERE id = ?`, fileID).Scan(&rel)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return "", nil
		}
		return "", fmt.Errorf("lookup rel path: %w", err)
	}
	return rel, nil
}

// Similar returns up to limit stored signatures, ordered by Hamming distance
// to query (closest first), excluding the query file. Similarity is normalized
// (64 - distance) / 64. It joins indexed_files so only present files are
// candidates.
func (s *Store) Similar(ctx context.Context, query uint64, limit int, excludeID string) ([]SimilarHit, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT m.file_id, m.signature
		FROM ml_signatures m
		JOIN indexed_files f ON f.id = m.file_id
		WHERE f.status = 'present' AND m.file_id != ?
		  AND NOT `+skippedSQL("f.rel_path"),
		excludeID)
	if err != nil {
		return nil, fmt.Errorf("query similar files: %w", err)
	}
	defer func() { _ = rows.Close() }()

	hits := make([]candidate, 0, 64)
	for rows.Next() {
		var id string
		var sig int64
		if err := rows.Scan(&id, &sig); err != nil {
			return nil, err
		}
		d := popcount(uint64(sig) ^ query)
		hits = append(hits, candidate{id: id, distance: d})
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return topN(hits, limit), nil
}

// SameContent returns the present files whose bytes are identical to fileID's
// (equal content hash), excluding fileID itself. Files not yet hashed have no
// hash and are never reported here; their signatures still match them.
func (s *Store) SameContent(ctx context.Context, fileID string) ([]string, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT f.id
		FROM indexed_files f
		JOIN indexed_files q ON q.content_hash = f.content_hash
		WHERE q.id = ? AND f.id != q.id AND f.status = 'present'
		  AND q.content_hash IS NOT NULL AND q.content_hash != ''
		  AND NOT `+skippedSQL("f.rel_path"), fileID)
	if err != nil {
		return nil, fmt.Errorf("query identical files: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// Count returns the number of stored signatures.
func (s *Store) Count(ctx context.Context) (int, error) {
	var n int
	err := s.db.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM ml_signatures`).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("count signatures: %w", err)
	}
	return n, nil
}

// IsSkipped reports whether a rule leaves fileID out of machine learning.
func (s *Store) IsSkipped(ctx context.Context, fileID string) (bool, error) {
	var skipped bool
	err := s.db.QueryRowContext(ctx,
		`SELECT `+skippedSQL("f.rel_path")+` FROM indexed_files f WHERE f.id = ?`, fileID).Scan(&skipped)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("check ml rules: %w", err)
	}
	return skipped, nil
}

// DropSkipped deletes the signatures of photos a rule now skips, so they stop
// turning up as similar. Returns how many were removed.
func (s *Store) DropSkipped(ctx context.Context) (int, error) {
	// Ask first, so a pass with nothing to drop takes no write lock.
	var pending bool
	if err := s.db.QueryRowContext(ctx, `SELECT EXISTS (
		SELECT 1 FROM ml_signatures m JOIN indexed_files f ON f.id = m.file_id
		WHERE `+skippedSQL("f.rel_path")+`)`).Scan(&pending); err != nil {
		return 0, fmt.Errorf("check skipped signatures: %w", err)
	}
	if !pending {
		return 0, nil
	}
	res, err := s.db.ExecContext(ctx, `
		DELETE FROM ml_signatures WHERE file_id IN (
			SELECT f.id FROM indexed_files f WHERE `+skippedSQL("f.rel_path")+`)`)
	if err != nil {
		return 0, fmt.Errorf("drop skipped signatures: %w", err)
	}
	n, _ := res.RowsAffected()
	return int(n), nil
}

// Purge deletes every derived signature. Originals are never touched.
func (s *Store) Purge(ctx context.Context) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM ml_signatures`); err != nil {
		return fmt.Errorf("purge signatures: %w", err)
	}
	return nil
}

func (s *Store) scanRecord(row rowScanner) (*SignatureRecord, error) {
	var (
		rec        SignatureRecord
		createdStr string
		updatedStr string
		sig        int64
	)
	err := row.Scan(&rec.FileID, &rec.Provider, &rec.Version, &sig, &createdStr, &updatedStr)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, nil
		}
		return nil, fmt.Errorf("scan signature: %w", err)
	}
	rec.Signature = uint64(sig)
	if err := parseTime(createdStr, &rec.CreatedAt); err != nil {
		return nil, err
	}
	if err := parseTime(updatedStr, &rec.UpdatedAt); err != nil {
		return nil, err
	}
	return &rec, nil
}

// SimilarHit is one similar file result.
type SimilarHit struct {
	FileID     string
	Distance   int
	Similarity float64
}

type candidate struct {
	id       string
	distance int
}

type rowScanner interface {
	Scan(dest ...any) error
}

// topN keeps the first limit candidates by distance ascending. For a
// personal library a simple insertion sort of a bounded slice is cheaper than
// a heap. Similarity is derived here, not persisted.
func topN(in []candidate, limit int) []SimilarHit {
	// Selection sort of the smallest limit distances.
	for i := 0; i < len(in)-1; i++ {
		best := i
		for j := i + 1; j < len(in); j++ {
			if in[j].distance < in[best].distance {
				best = j
			}
		}
		in[i], in[best] = in[best], in[i]
	}
	if limit > 0 && len(in) > limit {
		in = in[:limit]
	}
	out := make([]SimilarHit, 0, len(in))
	for _, c := range in {
		out = append(out, SimilarHit{
			FileID:     c.id,
			Distance:   c.distance,
			Similarity: float64(64-c.distance) / 64,
		})
	}
	return out
}

// popcount is the number of set bits: the hardware instruction, which keeps
// grouping a library of tens of thousands of photos (hundreds of millions of
// comparisons) quick.
func popcount(x uint64) int { return bits.OnesCount64(x) }

func rfc3339(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

func parseTime(s string, out *time.Time) error {
	t, err := time.Parse(time.RFC3339Nano, s)
	if err != nil {
		return fmt.Errorf("parse time %q: %w", s, err)
	}
	*out = t
	return nil
}

// MarkUnreadable records that the photo could not be decoded by this provider
// version, so passes skip it until the file changes.
func (s *Store) MarkUnreadable(ctx context.Context, fileID, provider string, version int) error {
	_, err := s.db.ExecContext(ctx, `
		INSERT OR REPLACE INTO ml_unreadable (file_id, provider, version, mod_time, failed_at)
		SELECT id, ?, ?, mod_time, ? FROM indexed_files WHERE id = ?`,
		provider, version, rfc3339(time.Now()), fileID)
	if err != nil {
		return fmt.Errorf("mark unreadable: %w", err)
	}
	return nil
}
