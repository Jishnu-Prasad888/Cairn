package httpapi

import (
	"context"
	"errors"
	"fmt"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/Jishnu-Prasad888/Cairn/internal/auth"
	"github.com/Jishnu-Prasad888/Cairn/internal/authz"
	"github.com/Jishnu-Prasad888/Cairn/internal/library"
	"github.com/Jishnu-Prasad888/Cairn/internal/librarydb"
	"github.com/Jishnu-Prasad888/Cairn/internal/media"
	"github.com/Jishnu-Prasad888/Cairn/internal/ml"
)

// facesLib resolves the library and requires the face capability to be on.
func (s *Server) facesLib(w http.ResponseWriter, r *http.Request, u *auth.User, requireEnabled bool) (*library.Library, bool) {
	if s.faces == nil {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusServiceUnavailable,
			CodeServiceUnavailable, "Face recognition is not available.")
		return nil, false
	}
	lib, err := s.libraries.Get(actorCtx(r, u).Context(), r.PathValue("id"))
	if err != nil {
		s.writeLibraryError(w, r, err)
		return nil, false
	}
	if requireEnabled && !s.faces.Enabled() {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusServiceUnavailable,
			CodeServiceUnavailable, "Face recognition is disabled.")
		return nil, false
	}
	return lib, true
}

// handleFaceStatus — GET /api/v1/libraries/{id}/ml/faces
// Reports the face capability state for the library (faces, people, provider).
func (s *Server) handleFaceStatus(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok {
		return
	}
	// ?brief=1 leaves the counts out: they take a while on a large library,
	// and a page waiting for a pass asks every second.
	if r.URL.Query().Get("brief") == "1" {
		writeJSON(w, s.logger, http.StatusOK, s.faces.RunStatus())
		return
	}
	st, err := s.faces.Status(r.Context(), lib.Root)
	if err != nil {
		s.logger.Error("face status", "library_id", lib.ID, "error", err)
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusInternalServerError,
			CodeInternal, "Failed to retrieve face status.")
		return
	}
	writeJSON(w, s.logger, http.StatusOK, st)
}

// runFacePass runs a face pass detached from the request so a slow pass is
// not cancelled when the handler returns; bound with a generous timeout.
func (s *Server) runFacePass(w http.ResponseWriter, r *http.Request, lib *library.Library, phase string) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
		defer cancel()
		if strings.Contains(phase, "cluster") {
			if _, err := s.faces.ClusterPass(ctx, lib.Root); err != nil && !errors.Is(err, ml.ErrFacesDisabled) {
				s.logger.Error("face clustering pass", "library_id", lib.ID, "error", err)
			}
			return
		}
		if _, err := s.faces.Pass(ctx, lib.Root); err != nil && !errors.Is(err, ml.ErrFacesDisabled) {
			s.logger.Error("face detection pass", "library_id", lib.ID, "error", err)
			return
		}
		// New faces are only useful once grouped into people.
		if _, err := s.faces.ClusterPass(ctx, lib.Root); err != nil && !errors.Is(err, ml.ErrFacesDisabled) {
			s.logger.Error("face clustering pass", "library_id", lib.ID, "error", err)
		}
	}()
	writeJSON(w, s.logger, http.StatusAccepted, map[string]any{
		"library_id": lib.ID,
		"status":     phase + " pass started",
	})
}

// handleFacePass — POST /api/v1/libraries/{id}/ml/faces/pass
func (s *Server) handleFacePass(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok {
		return
	}
	s.runFacePass(w, r, lib, "face detection")
}

// handleFaceCluster — POST /api/v1/libraries/{id}/ml/faces/cluster
func (s *Server) handleFaceCluster(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok {
		return
	}
	s.runFacePass(w, r, lib, "face clustering")
}

// handleFacePurge — POST /api/v1/libraries/{id}/ml/faces/purge
// Deletes every derived face and assignment. Originals and names survive.
func (s *Server) handleFacePurge(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok {
		return
	}
	n, err := s.faces.Purge(r.Context(), lib.Root)
	if err != nil {
		s.logger.Error("faces purge", "library_id", lib.ID, "error", err)
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusInternalServerError,
			CodeInternal, "Failed to purge face data.")
		return
	}
	_ = os.RemoveAll(ml.FaceCropsDir(lib.Root))
	writeJSON(w, s.logger, http.StatusOK, map[string]any{
		"library_id":    lib.ID,
		"faces_removed": n,
	})
}

// faceSummary trims a face to its API shape (no descriptor blob).
func faceSummary(f ml.FaceRecord) map[string]any {
	return map[string]any{
		"id":         f.ID,
		"file_id":    f.FileID,
		"file_path":  f.RelPath,
		"x":          f.Box.X,
		"y":          f.Box.Y,
		"width":      f.Box.Width,
		"height":     f.Box.Height,
		"confidence": f.Box.Confidence,
	}
}

// handleListPeople — GET /api/v1/libraries/{id}/people
func (s *Server) handleListPeople(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapRead) {
		return
	}
	people, err := s.faces.People(r.Context(), lib.Root)
	if err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"people": people})
}

// handleCreatePerson — POST /api/v1/libraries/{id}/people
func (s *Server) handleCreatePerson(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapCreate) {
		return
	}
	var body struct {
		Name string `json:"name"`
	}
	if err := readJSON(w, r, &body); err != nil {
		writeDomainError(w, s.logger, requestIDOrEmpty(r), err)
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusBadRequest,
			CodeBadRequest, "Person name is required.")
		return
	}
	p, err := s.faces.CreatePerson(r.Context(), lib.Root, name)
	if err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	writeJSON(w, s.logger, http.StatusCreated, map[string]any{"person": p})
}

// handleGetPerson — GET /api/v1/libraries/{id}/people/{personID}
func (s *Server) handleGetPerson(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapRead) {
		return
	}
	personID := r.PathValue("personID")
	people, err := s.faces.People(r.Context(), lib.Root)
	if err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	var found *ml.Person
	for i := range people {
		if people[i].ID == personID {
			found = &people[i]
			break
		}
	}
	if found == nil {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusNotFound,
			CodeNotFound, "Person not found.")
		return
	}
	faces, err := s.faces.PersonFaces(r.Context(), lib.Root, personID)
	if err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	summaries := make([]map[string]any, 0, len(faces))
	for _, f := range faces {
		summaries = append(summaries, faceSummary(f))
	}
	writeJSON(w, s.logger, http.StatusOK, map[string]any{
		"person": found,
		"faces":  summaries,
	})
}

// handleRenamePerson — POST /api/v1/libraries/{id}/people/{personID}/rename
func (s *Server) handleRenamePerson(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapEdit) {
		return
	}
	var body struct {
		Name string `json:"name"`
	}
	if err := readJSON(w, r, &body); err != nil {
		writeDomainError(w, s.logger, requestIDOrEmpty(r), err)
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusBadRequest,
			CodeBadRequest, "Person name is required.")
		return
	}
	if err := s.faces.RenamePerson(r.Context(), lib.Root, r.PathValue("personID"), name); err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"renamed": true})
}

// handleDeletePerson — DELETE /api/v1/libraries/{id}/people/{personID}
func (s *Server) handleDeletePerson(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapDelete) {
		return
	}
	personID := r.PathValue("personID")
	// ?faces=delete removes the person's faces too; otherwise they return to
	// the pool and are grouped again.
	if r.URL.Query().Get("faces") == "delete" {
		n, err := s.faces.DeletePersonAndFaces(r.Context(), lib.Root, personID)
		if err != nil {
			s.writeFaceError(w, r, err)
			return
		}
		writeJSON(w, s.logger, http.StatusOK, map[string]any{"deleted": true, "faces_removed": n})
		return
	}
	if err := s.faces.DeletePerson(r.Context(), lib.Root, personID); err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	s.faces.RegroupSoon(lib.Root)
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"deleted": true})
}

// handleDeletePeople — POST /api/v1/libraries/{id}/people/delete
// Body {"person_ids": [...], "delete_faces": bool}: removes several people in
// one transaction, optionally with their faces.
func (s *Server) handleDeletePeople(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapDelete) {
		return
	}
	var body struct {
		PersonIDs   []string `json:"person_ids"`
		DeleteFaces bool     `json:"delete_faces"`
	}
	if err := readJSON(w, r, &body); err != nil {
		writeDomainError(w, s.logger, requestIDOrEmpty(r), err)
		return
	}
	if len(body.PersonIDs) == 0 || len(body.PersonIDs) > maxBulkFaces {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusBadRequest,
			CodeBadRequest, fmt.Sprintf("Send between 1 and %d person ids.", maxBulkFaces))
		return
	}
	people, faces, err := s.faces.DeletePeople(r.Context(), lib.Root, body.PersonIDs, body.DeleteFaces)
	if err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	if !body.DeleteFaces {
		s.faces.RegroupSoon(lib.Root)
	}
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"deleted": people, "faces_removed": faces})
}

// handleDeleteFace — DELETE /api/v1/libraries/{id}/faces/{faceID}
// Removes one face for good: it is not detected again.
func (s *Server) handleDeleteFace(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapDelete) {
		return
	}
	if err := s.faces.DeleteFace(r.Context(), lib.Root, r.PathValue("faceID")); err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"deleted": true})
}

// maxBulkFaces caps one bulk request; the page sends larger selections in parts.
const maxBulkFaces = 5000

// handleDeleteFaces — POST /api/v1/libraries/{id}/faces/delete
// Body {"face_ids": [...]}: removes those faces for good, in one transaction.
func (s *Server) handleDeleteFaces(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapDelete) {
		return
	}
	ids, ok := s.readFaceIDs(w, r)
	if !ok {
		return
	}
	n, err := s.faces.DeleteFaces(r.Context(), lib.Root, ids)
	if err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"deleted": n})
}

// readFaceIDs reads {"face_ids": [...]} and checks its size, answering 400
// itself when it is wrong.
func (s *Server) readFaceIDs(w http.ResponseWriter, r *http.Request) ([]string, bool) {
	var body struct {
		FaceIDs []string `json:"face_ids"`
	}
	if err := readJSON(w, r, &body); err != nil {
		writeDomainError(w, s.logger, requestIDOrEmpty(r), err)
		return nil, false
	}
	if len(body.FaceIDs) == 0 || len(body.FaceIDs) > maxBulkFaces {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusBadRequest,
			CodeBadRequest, fmt.Sprintf("Send between 1 and %d face ids.", maxBulkFaces))
		return nil, false
	}
	return body.FaceIDs, true
}

// handleAssignFaces — POST /api/v1/libraries/{id}/people/{personID}/faces
// Body {"face_ids": [...]}: places them all on the person in one transaction.
func (s *Server) handleAssignFaces(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapEdit) {
		return
	}
	ids, ok := s.readFaceIDs(w, r)
	if !ok {
		return
	}
	if err := s.faces.AssignFaces(r.Context(), lib.Root, r.PathValue("personID"), ids); err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	s.faces.RegroupSoon(lib.Root)
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"assigned": len(ids)})
}

// handleUnassignFaces — POST /api/v1/libraries/{id}/people/{personID}/faces/remove
// Body {"face_ids": [...]}: "not this person" for each, in one transaction.
func (s *Server) handleUnassignFaces(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapEdit) {
		return
	}
	ids, ok := s.readFaceIDs(w, r)
	if !ok {
		return
	}
	if err := s.faces.UnassignFaces(r.Context(), lib.Root, r.PathValue("personID"), ids); err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	s.faces.RegroupSoon(lib.Root)
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"unassigned": len(ids)})
}

// handleSetPersonCover — POST /api/v1/libraries/{id}/people/{personID}/cover
func (s *Server) handleSetPersonCover(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapEdit) {
		return
	}
	var body struct {
		FaceID string `json:"face_id"`
	}
	if err := readJSON(w, r, &body); err != nil {
		writeDomainError(w, s.logger, requestIDOrEmpty(r), err)
		return
	}
	if body.FaceID == "" {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusBadRequest,
			CodeBadRequest, "face_id is required.")
		return
	}
	if err := s.faces.SetCover(r.Context(), lib.Root, r.PathValue("personID"), body.FaceID); err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"cover_set": true})
}

// handleMergePeople — POST /api/v1/libraries/{id}/people/{personID}/merge
func (s *Server) handleMergePeople(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapEdit) {
		return
	}
	var body struct {
		SourcePersonID  string   `json:"source_person_id"`
		SourcePersonIDs []string `json:"source_person_ids"`
	}
	if err := readJSON(w, r, &body); err != nil {
		writeDomainError(w, s.logger, requestIDOrEmpty(r), err)
		return
	}
	sources := body.SourcePersonIDs
	if body.SourcePersonID != "" {
		sources = append(sources, body.SourcePersonID)
	}
	if len(sources) == 0 || len(sources) > maxBulkFaces {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusBadRequest,
			CodeBadRequest, "source_person_id or source_person_ids is required.")
		return
	}
	if slices.Contains(sources, r.PathValue("personID")) {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusBadRequest,
			CodeBadRequest, "Cannot merge a person into itself.")
		return
	}
	joined, err := s.faces.MergePeople(r.Context(), lib.Root, r.PathValue("personID"), sources)
	if err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	s.faces.RegroupSoon(lib.Root)
	// "consolidated" counts other unnamed groups that were so similar they were
	// folded in too.
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"merged": true, "consolidated": joined})
}

// handleListFaces — GET /api/v1/libraries/{id}/faces
// Lists unassigned faces (the pool the UI shows when clustering).
func (s *Server) handleListFaces(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapRead) {
		return
	}
	faces, err := s.faces.Unassigned(r.Context(), lib.Root)
	if err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	summaries := make([]map[string]any, 0, len(faces))
	for _, f := range faces {
		summaries = append(summaries, faceSummary(f))
	}
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"faces": summaries})
}

// handleAssignFace — POST /api/v1/libraries/{id}/people/{personID}/faces/{faceID}
func (s *Server) handleAssignFace(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapEdit) {
		return
	}
	if err := s.faces.AssignFace(r.Context(), lib.Root, r.PathValue("personID"), r.PathValue("faceID")); err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	// The person now has a hand-placed face: let matching use it right away.
	s.faces.RegroupSoon(lib.Root)
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"assigned": true})
}

// handleUnassignFace — DELETE /api/v1/libraries/{id}/people/{personID}/faces/{faceID}
func (s *Server) handleUnassignFace(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok || !s.requireCap(w, r, u, authz.LibraryKey(lib.ID), authz.CapEdit) {
		return
	}
	if err := s.faces.UnassignFace(r.Context(), lib.Root, r.PathValue("personID"), r.PathValue("faceID")); err != nil {
		s.writeFaceError(w, r, err)
		return
	}
	writeJSON(w, s.logger, http.StatusOK, map[string]any{"unassigned": true})
}

// handleFaceImage — GET /api/v1/libraries/{id}/faces/{faceID}/image
// Serves a derived JPEG crop of the face, gated on read access to the owning
// file like a thumbnail.
func (s *Server) handleFaceImage(w http.ResponseWriter, r *http.Request, u *auth.User) {
	lib, ok := s.facesLib(w, r, u, true)
	if !ok {
		return
	}
	faceID := r.PathValue("faceID")

	db, release, err := librarydb.Acquire(filepath.Join(lib.Root, ".cairn"))
	if err != nil {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusInternalServerError,
			CodeInternal, "Failed to open library database.")
		return
	}
	defer release()

	face, err := ml.NewFaceStore(db).FaceByID(r.Context(), faceID)
	if err != nil || face == nil || face.ID == "" {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusNotFound,
			CodeNotFound, "Face not found.")
		return
	}
	fs := media.NewFileStore(db, lib.ID)
	f, err := fs.GetByID(r.Context(), face.FileID)
	if err != nil {
		s.writeMediaError(w, r, err)
		return
	}
	if !s.requireCap(w, r, u, authz.FileKey(lib.ID, f.RelPath), authz.CapRead) {
		return
	}

	// Crops are cached (the face pass writes them while the photo is decoded
	// anyway); only faces found before that need the original read again.
	cachePath := ml.FaceCropPath(lib.Root, face.ID)
	if data, err := os.ReadFile(cachePath); err == nil && len(data) > 0 {
		writeFaceJPEG(w, data)
		return
	}
	// Decoding is bounded so a page of faces cannot pile full-size photos
	// into memory, and a request waiting its turn gets more than the server's
	// usual write timeout instead of being cut off (seen as a 502 behind the
	// dev proxy).
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(10 * time.Minute))
	select {
	case faceCropSlots <- struct{}{}:
		defer func() { <-faceCropSlots }()
	case <-r.Context().Done():
		return
	}
	// Another request may have cached it while this one waited.
	if data, err := os.ReadFile(cachePath); err == nil && len(data) > 0 {
		writeFaceJPEG(w, data)
		return
	}

	// Decoded the way the face pass saw it, so the box lines up (oversized
	// photos are scaled down there).
	img, err := ml.OpenImage(filepath.Join(lib.Root, filepath.FromSlash(f.RelPath)))
	if err != nil {
		s.logger.Info("open face source", "library_id", lib.ID, "file", f.RelPath, "error", err)
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusNotFound,
			CodeNotFound, "Source image for this face is unavailable.")
		return
	}
	data, err := ml.WriteFaceCrop(lib.Root, face.ID, img, face.Box)
	if data == nil {
		s.logger.Error("face crop", "library_id", lib.ID, "face_id", faceID, "error", err)
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusInternalServerError,
			CodeInternal, "Failed to render face crop.")
		return
	}
	// The photo is decoded: cache the other faces in it too, so a group photo
	// is read once rather than once per face.
	if others, err := ml.NewFaceStore(db).FacesInFile(r.Context(), face.FileID); err == nil {
		for _, o := range others {
			if o.ID == face.ID {
				continue
			}
			if _, err := os.Stat(ml.FaceCropPath(lib.Root, o.ID)); err == nil {
				continue
			}
			_, _ = ml.WriteFaceCrop(lib.Root, o.ID, img, o.Box)
		}
	}
	writeFaceJPEG(w, data)
}

// faceCropSlots bounds how many face crops decode their original at once.
var faceCropSlots = make(chan struct{}, 2)

func writeFaceJPEG(w http.ResponseWriter, data []byte) {
	w.Header().Set("Content-Type", "image/jpeg")
	// A face never changes under its id (detecting again makes new ids), so
	// the browser need not ask for its picture twice.
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	_, _ = w.Write(data)
}

// writeFaceError maps face-layer errors onto API responses.
func (s *Server) writeFaceError(w http.ResponseWriter, r *http.Request, err error) {
	if err == ml.ErrFacesDisabled {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusServiceUnavailable,
			CodeServiceUnavailable, "Face recognition is disabled.")
		return
	}
	if errors.Is(err, ml.ErrPersonNotFound) {
		writeError(w, s.logger, requestIDOrEmpty(r), http.StatusNotFound,
			CodeNotFound, "Person not found.")
		return
	}
	s.logger.Error("faces", "error", err)
	writeError(w, s.logger, requestIDOrEmpty(r), http.StatusInternalServerError,
		CodeInternal, "Face operation failed.")
}
