package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"time"
)

type spoolMovement struct {
	SpoolID string  `json:"spoolId"`
	Name    string  `json:"name"`
	Before  float64 `json:"beforeGrams"`
	After   float64 `json:"afterGrams"`
}

type spoolMovementBatch struct {
	ID      string          `json:"id"`
	Kind    string          `json:"kind"`
	Note    string          `json:"note"`
	At      int64           `json:"at"`
	Changes []spoolMovement `json:"changes"`
}

type savedSpoolMovement struct {
	spoolMovementBatch
	Digest string `json:"digest"`
}

type spoolUsageFailure struct {
	status        int
	code, message string
}

func (e *spoolUsageFailure) Error() string { return e.message }

func readSpoolMovements(d *workspaceData) (map[string]savedSpoolMovement, error) {
	rows := map[string]savedSpoolMovement{}
	if raw := d.Values["spool-usage"].Document; raw != nil {
		if json.Unmarshal(raw, &rows) != nil || rows == nil {
			return nil, errors.New("Spool usage history could not be read.")
		}
	}
	return rows, nil
}

func changeSpoolBalances(d *workspaceData, id, digest string, revision *uint64, kind, note string, quantities map[string]float64) (spoolMovementBatch, workspaceValue, error) {
	value := d.Values["filament-inventory"]
	rows, err := readSpoolMovements(d)
	if err != nil {
		return spoolMovementBatch{}, value, err
	}
	if prior, ok := rows[id]; ok {
		if prior.Digest != digest {
			return spoolMovementBatch{}, value, &spoolUsageFailure{409, "spool_usage_conflict", "This usage ID was already recorded with different details."}
		}
		return prior.spoolMovementBatch, value, nil
	}
	if revision != nil && value.Revision != *revision {
		return spoolMovementBatch{}, value, &spoolUsageFailure{409, "revision_conflict", "Inventory changed. Reload the latest balance before recording usage."}
	}
	var inventory filamentInventory
	raw, err := filamentInventoryDocument(value.Document)
	if err != nil || json.Unmarshal(raw, &inventory) != nil {
		return spoolMovementBatch{}, value, errors.New("Saved spool inventory could not be read.")
	}
	batch := spoolMovementBatch{ID: id, Kind: kind, Note: note, At: time.Now().UnixMilli(), Changes: []spoolMovement{}}
	for _, spool := range inventory.Spools {
		quantity, ok := quantities[spool.ID]
		if !ok {
			continue
		}
		if math.IsNaN(quantity) || math.IsInf(quantity, 0) || quantity < 0 || quantity > 1000000 {
			return batch, value, &spoolUsageFailure{400, "invalid_spool_usage", "Enter a valid filament amount in grams."}
		}
		after := quantity
		if kind != "correction" {
			after = *spool.RemainingGrams - quantity
		}
		after = math.Round(after*1000000) / 1000000
		if after < 0 || after > *spool.CapacityGrams {
			return batch, value, &spoolUsageFailure{409, "insufficient_filament", fmt.Sprintf("The remaining amount on %s must be between zero and its capacity.", spool.Name)}
		}
		batch.Changes = append(batch.Changes, spoolMovement{spool.ID, spool.Name, *spool.RemainingGrams, after})
		*spool.RemainingGrams = after
	}
	if len(batch.Changes) != len(quantities) || len(quantities) == 0 {
		return batch, value, &spoolUsageFailure{409, "inventory_spool_missing", "A selected spool no longer exists. Reload inventory."}
	}
	value.Document, _ = json.Marshal(inventory)
	value.Revision++
	d.Values["filament-inventory"] = value
	rows[id] = savedSpoolMovement{batch, digest}
	document, _ := json.Marshal(rows)
	d.Values["spool-usage"] = workspaceValue{Revision: d.Values["spool-usage"].Revision + 1, Document: document}
	return batch, value, nil
}

func spoolUsageError(w http.ResponseWriter, err error) {
	var failure *spoolUsageFailure
	if errors.As(err, &failure) {
		workspaceFailure(w, failure.status, failure.code, failure.message, "review_spool", 0)
		return
	}
	workspaceFailure(w, 503, "spool_usage_unavailable", err.Error(), "retry_storage", 0)
}

func (s *Server) spoolUsageRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/filament-inventory/usage", func(w http.ResponseWriter, r *http.Request) {
		s.workspace.view(w, func(d *workspaceData) {
			rows, err := readSpoolMovements(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			out := []spoolMovementBatch{}
			for _, row := range rows {
				for _, change := range row.Changes {
					if r.URL.Query().Get("spoolId") == "" || r.URL.Query().Get("spoolId") == change.SpoolID {
						out = append(out, row.spoolMovementBatch)
						break
					}
				}
			}
			sort.Slice(out, func(i, j int) bool { return out[i].At > out[j].At })
			writeJSON(w, 200, out)
		})
	})
	mux.HandleFunc("POST /api/filament-inventory/usage", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			OperationID      string   `json:"operationId"`
			ExpectedRevision *uint64  `json:"expectedRevision"`
			SpoolID          string   `json:"spoolId"`
			Kind             string   `json:"kind"`
			Grams            *float64 `json:"grams"`
			Note             string   `json:"note"`
		}
		if !workspaceDecode(w, r, &in) {
			return
		}
		if !workspaceID(in.OperationID) || !workspaceID(in.SpoolID) || in.ExpectedRevision == nil || in.Grams == nil || !inventoryText(in.Note, false, 500) || (in.Kind != "usage" && in.Kind != "correction") || *in.Grams < 0 || in.Kind == "usage" && *in.Grams == 0 || *in.Grams > 1000000 {
			workspaceFailure(w, 400, "invalid_spool_usage", "Provide a spool, amount, usage or correction, inventory revision and operation ID.", "review_spool", 0)
			return
		}
		digest := workspaceDigest([]any{in.SpoolID, in.Kind, *in.Grams, in.Note})
		s.workspace.locked(w, func(d *workspaceData) {
			batch, value, err := changeSpoolBalances(d, in.OperationID, digest, in.ExpectedRevision, in.Kind, in.Note, map[string]float64{in.SpoolID: *in.Grams})
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			if err = s.workspace.save(d); err != nil {
				workspaceFailure(w, storageStatus(err), "workspace_write_failed", "Spool usage could not be saved. Retry the same operation.", "retry_same_operation", value.Revision)
				return
			}
			writeJSON(w, 200, map[string]any{"usage": batch, "revision": value.Revision, "document": value.Document})
		})
	})
}

func unchangedSpoolBalances(before, after json.RawMessage) error {
	if before == nil {
		return nil
	}
	var old, next filamentInventory
	if json.Unmarshal(before, &old) != nil || json.Unmarshal(after, &next) != nil {
		return errors.New("Saved inventory could not be read.")
	}
	balances := map[string]*float64{}
	for _, spool := range old.Spools {
		balances[spool.ID] = spool.RemainingGrams
	}
	for _, spool := range next.Spools {
		if previous, exists := balances[spool.ID]; exists && (previous == nil || spool.RemainingGrams == nil || *previous != *spool.RemainingGrams) {
			return errors.New("Use Record usage or Correct remaining to change an existing spool’s balance.")
		}
	}
	return nil
}
