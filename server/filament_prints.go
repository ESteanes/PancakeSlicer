package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type filamentAssignment struct {
	Slot    int    `json:"slot"`
	SpoolID string `json:"spoolId"`
}
type filamentPrintUsage struct {
	SpoolID   string  `json:"spoolId"`
	Name      string  `json:"name"`
	Grams     float64 `json:"grams"`
	Shortfall float64 `json:"shortfallGrams,omitempty"`
}
type filamentPrintRecord struct {
	ID      string               `json:"id"`
	JobID   string               `json:"jobId"`
	SliceID string               `json:"sliceId,omitempty"`
	Name    string               `json:"name"`
	At      int64                `json:"at"`
	Outcome string               `json:"outcome,omitempty"`
	Usage   []filamentPrintUsage `json:"usage"`
	Missing []filamentPrintUsage `json:"missing,omitempty"`
	Digest  string               `json:"digest"`
}
type filamentPrintLedger struct {
	Prints map[string]filamentPrintRecord `json:"prints"`
}

func manualPrintKey(id string) string { return "manual." + id }

func readFilamentPrintLedger(d *workspaceData) (filamentPrintLedger, error) {
	ledger := filamentPrintLedger{Prints: map[string]filamentPrintRecord{}}
	if raw := d.Values["filament-prints"].Document; raw != nil {
		if json.Unmarshal(raw, &ledger) != nil || ledger.Prints == nil {
			return ledger, &spoolUsageFailure{500, "print_history_unreadable", "Print history could not be read. Keep the current inventory and retry."}
		}
	}
	return ledger, nil
}

func recordSpoolPrint(d *workspaceData, id, digest, job, slice, name string, revision *uint64, usage []filamentPrintUsage, outcome string, allowMissing bool) (filamentPrintRecord, workspaceValue, error) {
	value := d.Values["filament-inventory"]
	ledger, err := readFilamentPrintLedger(d)
	if err != nil {
		return filamentPrintRecord{}, value, err
	}
	if prior, exists := ledger.Prints[id]; exists {
		if prior.Digest != digest {
			return prior, value, &spoolUsageFailure{409, "inventory_print_conflict", "This print was already recorded with different spool assignments."}
		}
		return prior, value, nil
	}
	known := map[string]bool{}
	if value.Document != nil {
		var inventory filamentInventory
		raw, err := filamentInventoryDocument(value.Document)
		if err != nil || json.Unmarshal(raw, &inventory) != nil {
			return filamentPrintRecord{}, value, &spoolUsageFailure{500, "inventory_unreadable", "Saved spool inventory could not be read."}
		}
		for _, spool := range inventory.Spools {
			known[spool.ID] = true
		}
	}
	quantities, names, order := map[string]float64{}, map[string]string{}, []string{}
	for _, row := range usage {
		if _, seen := quantities[row.SpoolID]; !seen {
			order = append(order, row.SpoolID)
		}
		quantities[row.SpoolID] += row.Grams
		if names[row.SpoolID] == "" {
			names[row.SpoolID] = row.Name
		}
	}
	sort.Strings(order)
	present := map[string]float64{}
	row := filamentPrintRecord{ID: id, JobID: job, SliceID: slice, Name: name, At: time.Now().UnixMilli(), Outcome: outcome, Usage: []filamentPrintUsage{}, Digest: digest}
	missing := []spoolMovement{}
	for _, spool := range order {
		grams := math.Ceil(quantities[spool]*1000) / 1000
		if !known[spool] {
			if !allowMissing {
				return filamentPrintRecord{}, value, &spoolUsageFailure{409, "inventory_spool_missing", "A selected spool no longer exists. Reload inventory."}
			}
			if grams > 0 {
				label := names[spool]
				if label == "" {
					label = "Deleted spool"
				}
				row.Missing = append(row.Missing, filamentPrintUsage{SpoolID: spool, Name: label, Grams: grams})
				missing = append(missing, spoolMovement{SpoolID: spool, Name: label, Requested: grams})
			}
			continue
		}
		if grams > 0 {
			present[spool] = grams
		}
	}
	if len(present) > 0 {
		if len(missing) == 0 {
			missing = nil
		}
		batch, next, err := changeSpoolBalancesNoting(d, "print."+id, digest, revision, "print", name, present, missing)
		if err != nil {
			return filamentPrintRecord{}, next, err
		}
		value = next
		for _, change := range batch.Changes {
			row.Usage = append(row.Usage, filamentPrintUsage{SpoolID: change.SpoolID, Name: change.Name, Grams: present[change.SpoolID], Shortfall: change.Shortfall})
		}
	} else if revision != nil && value.Revision != *revision {
		return filamentPrintRecord{}, value, &spoolUsageFailure{409, "revision_conflict", "Inventory changed. Review the latest balance and save again."}
	}
	ledger.Prints[id] = row
	raw, _ := json.Marshal(ledger)
	d.Values["filament-prints"] = workspaceValue{Revision: d.Values["filament-prints"].Revision + 1, Document: raw}
	return row, value, nil
}

func (s *Server) filamentPrintRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/filament-inventory/prints", func(w http.ResponseWriter, r *http.Request) {
		s.workspace.view(w, func(d *workspaceData) {
			ledger, err := readFilamentPrintLedger(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			job := r.URL.Query().Get("jobId")
			identity := job
			if job != "" {
				if slice, err := s.filamentSlice(d, job, false); err == nil {
					identity = slice.ID
				} else if !errors.Is(err, os.ErrNotExist) {
					spoolUsageError(w, err)
					return
				}
			}
			rows := []filamentPrintRecord{}
			for _, row := range ledger.Prints {
				rowIdentity := row.SliceID
				if rowIdentity == "" {
					rowIdentity = row.JobID
					if kept, err := readFilamentSlice(filepath.Join(s.workspace.root, "filament-slices"), row.JobID); err == nil {
						rowIdentity = kept.ID
					}
				}
				if job == "" || row.JobID == job || rowIdentity == identity {
					rows = append(rows, row)
				}
			}
			sort.Slice(rows, func(i, j int) bool { return rows[i].At > rows[j].At })
			writeJSON(w, 200, rows)
		})
	})
	mux.HandleFunc("POST /api/filament-inventory/prints", s.recordFilamentPrint)
}

func (s *Server) recordFilamentPrint(w http.ResponseWriter, r *http.Request) {
	var in struct {
		PrintID          string               `json:"printId"`
		JobID            string               `json:"jobId"`
		Name             string               `json:"name"`
		ExpectedRevision *uint64              `json:"expectedRevision"`
		Assignments      []filamentAssignment `json:"assignments"`
	}
	if !workspaceDecode(w, r, &in) {
		return
	}
	if !workspaceID(in.PrintID) || !workspaceID(in.JobID) || in.ExpectedRevision == nil || !inventoryText(in.Name, true, 200) || len(in.Assignments) == 0 || len(in.Assignments) > 256 {
		workspaceFailure(w, 400, "invalid_inventory_print", "Provide a print ID, slice, name, inventory revision and spool assignments.", "review_print", 0)
		return
	}
	assignments := map[int]string{}
	for _, assignment := range in.Assignments {
		if assignment.Slot < 0 || assignment.Slot > 255 || !workspaceID(assignment.SpoolID) || assignments[assignment.Slot] != "" {
			workspaceFailure(w, 400, "invalid_inventory_print", "Each used filament must have one inventory spool.", "review_print", 0)
			return
		}
		assignments[assignment.Slot] = assignment.SpoolID
	}
	digest := workspaceDigest([]any{in.JobID, in.Name, assignments})
	key := manualPrintKey(in.PrintID)
	s.workspace.locked(w, func(d *workspaceData) {
		ledger, err := readFilamentPrintLedger(d)
		if err != nil {
			spoolUsageError(w, err)
			return
		}
		value := d.Values["filament-inventory"]
		respond := func(row filamentPrintRecord) {
			writeJSON(w, 200, map[string]any{"print": row, "revision": value.Revision, "document": value.Document})
		}
		if prior, exists := ledger.Prints[key]; exists {
			if prior.Digest != digest {
				spoolUsageError(w, &spoolUsageFailure{409, "inventory_print_conflict", "This print was already recorded with different spool assignments."})
				return
			}
			respond(prior)
			return
		}
		slice, err := s.filamentSlice(d, in.JobID, true)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) || errors.Is(err, errInvalidFilamentSlice) {
				workspaceFailure(w, 410, "inventory_slice_unavailable", "Open the saved slice or slice the plate again before recording this print.", "open_saved_slice", value.Revision)
			} else {
				spoolUsageError(w, err)
			}
			return
		}
		if blocking, err := s.blockingSpoolPrints(d, slice.ID, ledger); err != nil {
			spoolUsageError(w, err)
			return
		} else if len(blocking) > 0 {
			failure := workspaceError("inventory_print_tracked", "This slice has a connected print whose filament use isn’t recorded yet. Resolve it before recording another copy.", "resolve_tracked_print", value.Revision)
			failure["prints"] = blocking
			writeJSON(w, 409, failure)
			return
		}
		var inventory filamentInventory
		if value.Document == nil {
			spoolUsageErrorAt(w, &spoolUsageFailure{409, "inventory_spool_missing", "A selected spool no longer exists. Reload inventory."}, value.Revision)
			return
		}
		raw, err := filamentInventoryDocument(value.Document)
		if err != nil || json.Unmarshal(raw, &inventory) != nil {
			spoolUsageErrorAt(w, &spoolUsageFailure{500, "inventory_unreadable", "Saved spool inventory could not be read."}, value.Revision)
			return
		}
		byID := map[string]filamentSpool{}
		for _, spool := range inventory.Spools {
			byID[spool.ID] = spool
		}
		usage := []filamentPrintUsage{}
		for _, estimate := range slice.Usage {
			id := assignments[estimate.Slot]
			if id == "" {
				workspaceFailure(w, 400, "invalid_inventory_print", "Choose a spool for every filament used by the slice.", "review_print", value.Revision)
				return
			}
			spool, exists := byID[id]
			if !exists {
				spoolUsageErrorAt(w, &spoolUsageFailure{409, "inventory_spool_missing", "A selected spool no longer exists. Reload inventory."}, value.Revision)
				return
			}
			if len(slice.Requirements) > estimate.Slot {
				expected := slice.Requirements[estimate.Slot]
				if spool.Filament == nil || !strings.EqualFold(strings.TrimSpace(spool.Filament.Material), strings.TrimSpace(expected.Material)) || normalizedSpoolColour(spool.Filament.Colour) != normalizedSpoolColour(expected.Colour) || spool.Filament.ProfileID != "" && spool.Filament.ProfileID != expected.ProfileID {
					workspaceFailure(w, 409, "invalid_inventory_print", fmt.Sprintf("The spool for filament %d does not match the saved slice’s material, colour and profile.", estimate.Slot+1), "review_print", value.Revision)
					return
				}
			}
			usage = append(usage, filamentPrintUsage{SpoolID: id, Name: spool.Name, Grams: estimate.Grams})
			delete(assignments, estimate.Slot)
		}
		if len(assignments) != 0 {
			workspaceFailure(w, 400, "invalid_inventory_print", "Spool assignments must match the slice’s used filaments.", "review_print", value.Revision)
			return
		}
		row, next, err := recordSpoolPrint(d, key, digest, in.JobID, slice.ID, in.Name, in.ExpectedRevision, usage, "completed", false)
		if err != nil {
			spoolUsageErrorAt(w, err, next.Revision)
			return
		}
		value = next
		if err = s.workspace.save(d); err != nil {
			workspaceFailure(w, storageStatus(err), "workspace_write_failed", "Print usage could not be saved ("+storageCause(err)+"). Retry the same print recording.", "retry_same_operation", value.Revision)
			return
		}
		respond(row)
	})
}
