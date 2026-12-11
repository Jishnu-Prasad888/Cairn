package ml

import (
	"context"
	"fmt"
	"image"
	"os"
	"path/filepath"
)

// FaceCropSize is the longest side of a cached face crop.
const FaceCropSize = 384

// FaceCropPath is where the crop of a face is cached. A face's box never
// changes, so the crop is made once: decoding the original photo for every
// crop a People page shows was slow on large libraries, worst of all on a
// spinning disk, where each crop cost a seek and a multi-megabyte read.
func FaceCropPath(root, faceID string) string {
	return filepath.Join(root, ".cairn", "thumbs", "faces", faceID+".jpg")
}

// FaceCropsDir is the directory holding every cached crop of the library.
func FaceCropsDir(root string) string {
	return filepath.Join(root, ".cairn", "thumbs", "faces")
}

// WriteFaceCrop renders the crop of box from img and caches it, returning the
// JPEG bytes.
func WriteFaceCrop(root, faceID string, img image.Image, box FaceBox) ([]byte, error) {
	data, err := FaceJPEG(img, box, FaceCropSize)
	if err != nil {
		return nil, err
	}
	path := FaceCropPath(root, faceID)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return data, err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return data, err
	}
	return data, os.Rename(tmp, path)
}

// FacesInFile returns the id and box of every face found in a photo, so one
// decode of the photo can cache all of their crops.
func (s *FaceStore) FacesInFile(ctx context.Context, fileID string) ([]FaceRecord, error) {
	rows, err := s.db.QueryContext(ctx,
		`SELECT id, x, y, width, height, confidence FROM faces WHERE file_id = ?`, fileID)
	if err != nil {
		return nil, fmt.Errorf("faces in file: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var out []FaceRecord
	for rows.Next() {
		f := FaceRecord{FileID: fileID}
		if err := rows.Scan(&f.ID, &f.Box.X, &f.Box.Y, &f.Box.Width, &f.Box.Height, &f.Box.Confidence); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}
