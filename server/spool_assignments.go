package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
)

type printerSpoolAssignment struct {
	PrinterID string `json:"printerId"`
	SlotID    string `json:"slotId"`
	SpoolID   string `json:"spoolId"`
}

type spoolAssignments struct {
	Assignments []printerSpoolAssignment `json:"assignments"`
}

func readSpoolAssignments(d *workspaceData) (spoolAssignments, error) {
	doc := spoolAssignments{Assignments: []printerSpoolAssignment{}}
	if raw := d.Values["spool-assignments"].Document; raw != nil {
		if json.Unmarshal(raw, &doc) != nil || doc.Assignments == nil {
			return doc, errors.New("Loaded spool assignments could not be read.")
		}
	}
	seenSlots, seenSpools := map[string]bool{}, map[string]bool{}
	for _, row := range doc.Assignments {
		key := row.PrinterID + "\x00" + row.SlotID
		if !spoolReferenceID(row.PrinterID) || !spoolReferenceID(row.SlotID) || !workspaceID(row.SpoolID) || seenSlots[key] || seenSpools[row.SpoolID] {
			return doc, errors.New("Loaded spool assignments contain invalid or duplicate entries.")
		}
		seenSlots[key], seenSpools[row.SpoolID] = true, true
	}
	return doc, nil
}

func keepLoadedSpools(d *workspaceData, raw json.RawMessage) error {
	assignments, err := readSpoolAssignments(d)
	if err != nil {
		return err
	}
	var inventory filamentInventory
	if json.Unmarshal(raw, &inventory) != nil {
		return errors.New("Spool inventory could not be read.")
	}
	ids := map[string]bool{}
	for _, spool := range inventory.Spools {
		ids[spool.ID] = true
	}
	for _, row := range assignments.Assignments {
		if !ids[row.SpoolID] {
			return errors.New("Unload a spool from its printer before deleting it.")
		}
	}
	return nil
}

func (s *Server) spoolPrinterBusy(printer string) bool {
	s.sends.mu.Lock()
	busy := s.sends.busy[printer]
	s.sends.mu.Unlock()
	if status, ok := s.sends.hub.current(printer); ok && status.Online {
		busy = busy || status.State == "printing" || status.State == "paused" || status.State == "busy"
	}
	return busy
}

func (s *Server) spoolAssignmentRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/spool-assignments", func(w http.ResponseWriter, r *http.Request) {
		s.workspace.view(w, func(d *workspaceData) {
			doc, err := readSpoolAssignments(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			writeJSON(w, 200, map[string]any{"revision": d.Values["spool-assignments"].Revision, "document": doc})
		})
	})
	mux.HandleFunc("PUT /api/spool-assignments", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			OperationID      string  `json:"operationId"`
			ExpectedRevision *uint64 `json:"expectedRevision"`
			PrinterID        string  `json:"printerId"`
			SlotID           string  `json:"slotId"`
			SpoolID          string  `json:"spoolId"`
		}
		if !workspaceDecode(w, r, &in) {
			return
		}
		if !workspaceID(in.OperationID) || in.ExpectedRevision == nil || !spoolReferenceID(in.PrinterID) || !spoolReferenceID(in.SlotID) || in.SpoolID != "" && !workspaceID(in.SpoolID) {
			workspaceFailure(w, 400, "invalid_spool_assignment", "Provide a printer slot, optional spool, revision and operation ID.", "review_spool", 0)
			return
		}
		lib, err := s.libraryDocument()
		if err != nil {
			spoolUsageError(w, err)
			return
		}
		if in.SpoolID != "" {
			printer := lib.Printers[in.PrinterID]
			if printer == nil || !printer.Live() || printer.SlotIndex(in.SlotID) < 0 {
				workspaceFailure(w, 409, "spool_slot_missing", "The printer slot no longer exists. Refresh the printer.", "review_spool", 0)
				return
			}
		}
		digest := workspaceDigest([]any{"spool-assignments", in})
		s.workspace.locked(w, func(d *workspaceData) {
			if workspaceReplay(w, d, in.OperationID, digest) {
				return
			}
			value := d.Values["spool-assignments"]
			if value.Revision != *in.ExpectedRevision {
				workspaceFailure(w, 409, "revision_conflict", "Loaded spools changed. Refresh before changing this slot.", "reload_and_reapply", value.Revision)
				return
			}
			if s.spoolPrinterBusy(in.PrinterID) {
				workspaceFailure(w, 409, "spool_printer_busy", "Wait for the printer’s active transfer or print before changing loaded spools.", "wait_printer", value.Revision)
				return
			}
			doc, err := readSpoolAssignments(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			if in.SpoolID != "" {
				for _, row := range doc.Assignments {
					if row.SpoolID == in.SpoolID && (row.PrinterID != in.PrinterID || row.SlotID != in.SlotID) {
						workspaceFailure(w, 409, "spool_already_loaded", fmt.Sprintf("This spool is already loaded in printer %s. Unload it there before moving it.", row.PrinterID), "unload_spool", value.Revision)
						return
					}
				}
				var inventory filamentInventory
				if json.Unmarshal(d.Values["filament-inventory"].Document, &inventory) != nil {
					spoolUsageError(w, errors.New("Spool inventory could not be read."))
					return
				}
				found := false
				for _, spool := range inventory.Spools {
					if spool.ID == in.SpoolID {
						found = true
					}
				}
				if !found {
					workspaceFailure(w, 409, "inventory_spool_missing", "The selected spool no longer exists.", "review_spool", value.Revision)
					return
				}
			}
			rows := []printerSpoolAssignment{}
			for _, row := range doc.Assignments {
				if row.PrinterID != in.PrinterID || row.SlotID != in.SlotID {
					rows = append(rows, row)
				}
			}
			if in.SpoolID != "" {
				rows = append(rows, printerSpoolAssignment{in.PrinterID, in.SlotID, in.SpoolID})
			}
			doc.Assignments = rows
			raw, _ := json.Marshal(doc)
			value = workspaceValue{Revision: value.Revision + 1, Document: raw}
			d.Values["spool-assignments"] = value
			s.workspace.commit(w, d, in.OperationID, digest, map[string]any{"revision": value.Revision, "document": doc, "operationId": in.OperationID})
		})
	})
}
