package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"time"
)

type spoolMovement struct {
	SpoolID   string  `json:"spoolId"`
	Name      string  `json:"name"`
	Before    float64 `json:"beforeGrams"`
	After     float64 `json:"afterGrams"`
	Requested float64 `json:"requestedGrams"`
	Shortfall float64 `json:"shortfallGrams,omitempty"`
}

type spoolMovementBatch struct {
	ID       string          `json:"id"`
	Kind     string          `json:"kind"`
	Note     string          `json:"note"`
	At       int64           `json:"at"`
	Sequence uint64          `json:"sequence"`
	Changes  []spoolMovement `json:"changes"`
	Missing  []spoolMovement `json:"missing,omitempty"`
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
			return nil, &spoolUsageFailure{500, "spool_usage_unreadable", "Saved spool usage history could not be read."}
		}
	}
	return rows, nil
}

func changeSpoolBalances(d *workspaceData, id, digest string, revision *uint64, kind, note string, quantities map[string]float64) (spoolMovementBatch, workspaceValue, error) {
	return changeSpoolBalancesNoting(d, id, digest, revision, kind, note, quantities, nil)
}

func changeSpoolBalancesNoting(d *workspaceData, id, digest string, revision *uint64, kind, note string, quantities map[string]float64, missing []spoolMovement) (spoolMovementBatch, workspaceValue, error) {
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
		return spoolMovementBatch{}, value, &spoolUsageFailure{409, "revision_conflict", "Inventory changed. Review the latest balance and save again."}
	}
	if value.Document == nil {
		return spoolMovementBatch{}, value, &spoolUsageFailure{409, "inventory_spool_missing", "A selected spool no longer exists. Reload inventory."}
	}
	var inventory filamentInventory
	raw, err := filamentInventoryDocument(value.Document)
	if err != nil || json.Unmarshal(raw, &inventory) != nil {
		return spoolMovementBatch{}, value, &spoolUsageFailure{500, "inventory_unreadable", "Saved spool inventory could not be read."}
	}
	batch := spoolMovementBatch{ID: id, Kind: kind, Note: note, At: time.Now().UnixMilli(), Sequence: d.Values["spool-usage"].Revision + 1, Changes: []spoolMovement{}, Missing: missing}
	for _, spool := range inventory.Spools {
		quantity, ok := quantities[spool.ID]
		if !ok {
			continue
		}
		if math.IsNaN(quantity) || math.IsInf(quantity, 0) || quantity < 0 || quantity > 1000000 {
			return batch, value, &spoolUsageFailure{400, "invalid_spool_usage", "Enter a valid filament amount in grams."}
		}
		before := *spool.RemainingGrams
		movement := spoolMovement{SpoolID: spool.ID, Name: spool.Name, Before: before, Requested: quantity}
		if kind == "correction" {
			movement.After = math.Round(quantity*1000000) / 1000000
			if movement.After > *spool.CapacityGrams {
				return batch, value, &spoolUsageFailure{409, "remaining_exceeds_capacity", fmt.Sprintf("Measured remaining filament can’t exceed %s’s capacity of %s g.", spool.Name, strconv.FormatFloat(*spool.CapacityGrams, 'f', -1, 64))}
			}
		} else {
			movement.After = math.Round((before-quantity)*1000000) / 1000000
			if movement.After < 0 {
				movement.Shortfall = math.Round(-movement.After*1000000) / 1000000
				movement.After = 0
			}
		}
		batch.Changes = append(batch.Changes, movement)
		*spool.RemainingGrams = movement.After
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
	spoolUsageErrorAt(w, err, 0)
}

func spoolUsageErrorAt(w http.ResponseWriter, err error, revision uint64) {
	var failure *spoolUsageFailure
	if errors.As(err, &failure) {
		recovery := "review_spool"
		if failure.status >= 500 {
			recovery = "export_and_repair"
		} else if failure.code == "revision_conflict" || failure.code == "inventory_spool_missing" {
			recovery = "reload_and_reapply"
		}
		workspaceFailure(w, failure.status, failure.code, failure.message, recovery, revision)
		return
	}
	workspaceFailure(w, 500, "spool_data_unavailable", err.Error(), "retry_storage", revision)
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
			sort.Slice(out, func(i, j int) bool {
				if out[i].Sequence != out[j].Sequence {
					return out[i].Sequence > out[j].Sequence
				}
				if out[i].At != out[j].At {
					return out[i].At > out[j].At
				}
				return out[i].ID > out[j].ID
			})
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
		if !workspaceID(in.OperationID) || !workspaceID(in.SpoolID) || in.Kind == "correction" && in.ExpectedRevision == nil || in.Grams == nil || !inventoryText(in.Note, false, 500) || (in.Kind != "usage" && in.Kind != "correction") || *in.Grams < 0 || in.Kind == "usage" && *in.Grams == 0 || *in.Grams > 1000000 {
			workspaceFailure(w, 400, "invalid_spool_usage", "Provide a spool, amount, usage or correction, inventory revision and operation ID.", "review_spool", 0)
			return
		}
		digest := workspaceDigest([]any{in.SpoolID, in.Kind, *in.Grams, in.Note})
		revision := in.ExpectedRevision
		if in.Kind != "correction" {
			revision = nil
		}
		s.workspace.locked(w, func(d *workspaceData) {
			prior := d.Values["filament-inventory"].Revision
			batch, value, err := changeSpoolBalances(d, in.OperationID, digest, revision, in.Kind, in.Note, map[string]float64{in.SpoolID: *in.Grams})
			if err != nil {
				spoolUsageErrorAt(w, err, value.Revision)
				return
			}
			if value.Revision == prior {
				writeJSON(w, 200, map[string]any{"usage": batch, "revision": value.Revision, "document": value.Document})
				return
			}
			if err = s.workspace.save(d); err != nil {
				workspaceFailure(w, storageStatus(err), "workspace_write_failed", "Spool usage could not be saved. Retry the same operation.", "retry_same_operation", prior)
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
