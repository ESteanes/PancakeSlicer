package main

import (
	"cmp"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/OrcaSlicer/OrcaSlicer/server/resolve"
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
			return doc, &spoolUsageFailure{500, "spool_assignments_unreadable", "Loaded spool assignments could not be read."}
		}
	}
	seenSlots, seenSpools := map[string]bool{}, map[string]bool{}
	for _, row := range doc.Assignments {
		key := row.PrinterID + "\x00" + row.SlotID
		if !spoolReferenceID(row.PrinterID) || !spoolReferenceID(row.SlotID) || !workspaceID(row.SpoolID) || seenSlots[key] || seenSpools[row.SpoolID] {
			return doc, &spoolUsageFailure{500, "spool_assignments_unreadable", "Loaded spool assignments contain invalid or duplicate entries."}
		}
		seenSlots[key], seenSpools[row.SpoolID] = true, true
	}
	return doc, nil
}

func spoolAssignmentLive(lib *resolve.Library, row printerSpoolAssignment) bool {
	if lib == nil {
		return true
	}
	printer := lib.Printers[row.PrinterID]
	return printer != nil && printer.Live() && printer.SlotIndex(row.SlotID) >= 0
}

func liveSpoolAssignments(lib *resolve.Library, rows []printerSpoolAssignment) []printerSpoolAssignment {
	kept := make([]printerSpoolAssignment, 0, len(rows))
	for _, row := range rows {
		if spoolAssignmentLive(lib, row) {
			kept = append(kept, row)
		}
	}
	return kept
}

func spoolSlotsRemoved(previous, next *resolve.Library) bool {
	if previous == nil || next == nil {
		return true
	}
	for id, before := range previous.Printers {
		if !before.Live() {
			continue
		}
		after := next.Printers[id]
		if after == nil || !after.Live() {
			return true
		}
		for _, slot := range before.Slots {
			if after.SlotIndex(slot.ID) < 0 {
				return true
			}
		}
	}
	return false
}

func (s *Server) pruneSpoolAssignments(lib *resolve.Library) error {
	st := s.workspace
	if st == nil || lib == nil {
		return nil
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	d, err := st.read()
	if err != nil {
		return err
	}
	doc, err := readSpoolAssignments(d)
	if err != nil {
		log.Printf("spool assignments: not pruned: %v", err)
		return nil
	}
	kept := liveSpoolAssignments(lib, doc.Assignments)
	if len(kept) == len(doc.Assignments) {
		return nil
	}
	doc.Assignments = kept
	raw, _ := json.Marshal(doc)
	d.Values["spool-assignments"] = workspaceValue{Revision: d.Values["spool-assignments"].Revision + 1, Document: raw}
	return st.save(d)
}

func (s *Server) pruneSpoolAssignmentsAtStartup() {
	if _, err := os.Stat(filepath.Join(s.cfg.DataDir, libraryFile)); err != nil {
		return
	}
	s.withLibrary(func(lib *resolve.Library, err error) {
		if err != nil {
			return
		}
		if err := s.pruneSpoolAssignments(lib); err != nil {
			log.Printf("spool assignments: not pruned at startup: %v", err)
		}
	})
}

var amsTray = regexp.MustCompile(`^ams(\d+)\.(\d+)$`)

func spoolSlotLabel(printer *resolve.Printer, slotID string) string {
	at := printer.SlotIndex(slotID)
	if at < 0 {
		return "a removed slot"
	}
	tray := printer.Slots[at].Tray
	if strings.HasPrefix(tray, "ext") {
		return "the external spool holder"
	}
	match := amsTray.FindStringSubmatch(tray)
	if match == nil {
		return fmt.Sprintf("slot %d", at+1)
	}
	type position struct{ unit, slot int }
	parse := func(m []string) position {
		unit, _ := strconv.Atoi(m[1])
		slot, _ := strconv.Atoi(m[2])
		return position{unit, slot}
	}
	positions := []position{}
	for _, slot := range printer.Slots {
		if m := amsTray.FindStringSubmatch(slot.Tray); m != nil {
			positions = append(positions, parse(m))
		}
	}
	sort.Slice(positions, func(i, j int) bool {
		return positions[i].unit < positions[j].unit || positions[i].unit == positions[j].unit && positions[i].slot < positions[j].slot
	})
	want := parse(match)
	for i, p := range positions {
		if p == want {
			return fmt.Sprintf("slot %d", i+1)
		}
	}
	return fmt.Sprintf("slot %d", at+1)
}

func spoolPlace(lib *resolve.Library, row printerSpoolAssignment) string {
	if lib == nil || lib.Printers[row.PrinterID] == nil {
		return "another printer"
	}
	printer := lib.Printers[row.PrinterID]
	return cmp.Or(printer.Name, "another printer") + ", " + spoolSlotLabel(printer, row.SlotID)
}

func keepLoadedSpools(d *workspaceData, lib *resolve.Library, raw json.RawMessage) *spoolUsageFailure {
	assignments, err := readSpoolAssignments(d)
	if err != nil {
		return &spoolUsageFailure{500, "spool_assignments_unreadable", "Loaded spool assignments could not be read, so spools can’t be deleted right now."}
	}
	var inventory, before filamentInventory
	if json.Unmarshal(raw, &inventory) != nil {
		return &spoolUsageFailure{400, "invalid_inventory", "Spool inventory could not be read."}
	}
	if old := d.Values["filament-inventory"].Document; old != nil {
		_ = json.Unmarshal(old, &before)
	}
	ids := map[string]bool{}
	for _, spool := range inventory.Spools {
		ids[spool.ID] = true
	}
	for _, row := range assignments.Assignments {
		if ids[row.SpoolID] || !spoolAssignmentLive(lib, row) {
			continue
		}
		name := "This spool"
		for _, spool := range before.Spools {
			if spool.ID == row.SpoolID {
				name = spool.Name
			}
		}
		return &spoolUsageFailure{409, "spool_is_loaded", fmt.Sprintf("%s is loaded in %s. Unload it there before deleting it.", name, spoolPlace(lib, row))}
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
		s.withLibrary(func(lib *resolve.Library, err error) {
			if err != nil {
				lib = nil
			}
			s.workspace.view(w, func(d *workspaceData) {
				doc, err := readSpoolAssignments(d)
				if err != nil {
					spoolUsageError(w, err)
					return
				}
				doc.Assignments = liveSpoolAssignments(lib, doc.Assignments)
				writeJSON(w, 200, map[string]any{"revision": d.Values["spool-assignments"].Revision, "document": doc})
			})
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
		digest := workspaceDigest([]any{"spool-assignments", in})
		apply := func(lib *resolve.Library, libErr error) {
			s.workspace.locked(w, func(d *workspaceData) {
				if workspaceReplay(w, d, in.OperationID, digest) {
					return
				}
				value := d.Values["spool-assignments"]
				if value.Revision != *in.ExpectedRevision {
					workspaceFailure(w, 409, "revision_conflict", "Loaded spools changed. Refresh before changing this slot.", "reload_and_reapply", value.Revision)
					return
				}
				doc, err := readSpoolAssignments(d)
				if err != nil {
					spoolUsageErrorAt(w, err, value.Revision)
					return
				}
				loaded := false
				for _, row := range doc.Assignments {
					loaded = loaded || row.PrinterID == in.PrinterID && row.SlotID == in.SlotID
				}
				if in.SpoolID == "" && !loaded {
					writeJSON(w, 200, map[string]any{"revision": value.Revision, "document": doc, "operationId": in.OperationID, "changed": false})
					return
				}
				if s.spoolPrinterBusy(in.PrinterID) {
					workspaceFailure(w, 409, "spool_printer_busy", "Wait for the printer’s active transfer or print before changing loaded spools.", "wait_printer", value.Revision)
					return
				}
				rows := []printerSpoolAssignment{}
				if in.SpoolID != "" {
					if libErr != nil || lib == nil {
						workspaceFailure(w, 503, "library_unavailable", "Printer profiles couldn’t be read, so the spool wasn’t loaded. Try again.", "retry_storage", value.Revision)
						return
					}
					printer := lib.Printers[in.PrinterID]
					if printer == nil || !printer.Live() || printer.SlotIndex(in.SlotID) < 0 {
						workspaceFailure(w, 409, "spool_slot_missing", "This printer slot no longer exists. Refresh the printer.", "review_spool", value.Revision)
						return
					}
					for _, row := range doc.Assignments {
						if row.SpoolID == in.SpoolID && (row.PrinterID != in.PrinterID || row.SlotID != in.SlotID) && spoolAssignmentLive(lib, row) {
							workspaceFailure(w, 409, "spool_already_loaded", fmt.Sprintf("This spool is already loaded in %s. Unload it there before moving it.", spoolPlace(lib, row)), "unload_spool", value.Revision)
							return
						}
					}
					raw := d.Values["filament-inventory"].Document
					if raw == nil {
						workspaceFailure(w, 409, "inventory_spool_missing", "The selected spool no longer exists.", "reload_and_reapply", value.Revision)
						return
					}
					var inventory filamentInventory
					if json.Unmarshal(raw, &inventory) != nil {
						workspaceFailure(w, 500, "inventory_unreadable", "Saved spool inventory could not be read.", "export_and_repair", value.Revision)
						return
					}
					found := false
					for _, spool := range inventory.Spools {
						found = found || spool.ID == in.SpoolID
					}
					if !found {
						workspaceFailure(w, 409, "inventory_spool_missing", "The selected spool no longer exists.", "reload_and_reapply", value.Revision)
						return
					}
					doc.Assignments = liveSpoolAssignments(lib, doc.Assignments)
				}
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
				s.workspace.commit(w, d, in.OperationID, digest, map[string]any{"revision": value.Revision, "document": doc, "operationId": in.OperationID, "changed": true})
			})
		}
		if in.SpoolID == "" {
			apply(nil, nil)
			return
		}
		s.withLibrary(apply)
	})
}
