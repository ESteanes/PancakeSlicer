package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"

	"github.com/OrcaSlicer/OrcaSlicer/server/resolve"
)

type printSpoolRequirement struct {
	SlotID    string `json:"slotId"`
	ProfileID string `json:"profileId"`
	Material  string `json:"material"`
	Colour    string `json:"colour"`
}

type spoolCheckSlot struct {
	Tray     string        `json:"tray,omitempty"`
	Filament int           `json:"filament"`
	SlotID   string        `json:"slotId"`
	SpoolID  string        `json:"spoolId,omitempty"`
	Name     string        `json:"name,omitempty"`
	Grams    float64       `json:"grams"`
	Expected sendMaterial  `json:"expected"`
	Loaded   *sendMaterial `json:"loaded,omitempty"`
	Message  string        `json:"message,omitempty"`
}

type spoolCheck struct {
	Ready              bool             `json:"ready"`
	Revision           uint64           `json:"revision"`
	AssignmentRevision uint64           `json:"assignmentRevision"`
	Slots              []spoolCheckSlot `json:"slots"`
}

func normalizedSpoolColour(value string) string {
	text := strings.TrimPrefix(strings.TrimSpace(value), "#")
	if len(text) == 8 {
		text = text[:6]
	}
	if len(text) != 6 {
		return ""
	}
	if _, err := hex.DecodeString(text); err != nil {
		return ""
	}
	return "#" + strings.ToUpper(text)
}

func spoolRequirementsOf(req *resolve.Request, config map[string]json.RawMessage) []printSpoolRequirement {
	if req == nil {
		return nil
	}
	types, colours := resolve.ConfigList(config["filament_type"]), resolve.ConfigList(config["filament_colour"])
	if len(colours) == 0 {
		colours = resolve.ConfigList(config["default_filament_colour"])
	}
	rows := make([]printSpoolRequirement, len(req.Slots))
	for i, slot := range req.Slots {
		row := printSpoolRequirement{SlotID: slot}
		if i < len(req.Filaments) {
			row.ProfileID = req.Filaments[i]
		}
		if i < len(types) {
			row.Material = types[i]
		}
		if i < len(colours) {
			row.Colour = normalizedSpoolColour(colours[i])
		}
		rows[i] = row
	}
	return rows
}

func slicedSpoolWeights(raw json.RawMessage) (map[int]float64, error) {
	var record struct {
		Statistics struct {
			Extruders []struct {
				Slot  *int     `json:"extruder_id"`
				Grams *float64 `json:"used_filament_g"`
			} `json:"per_extruder"`
		} `json:"statistics"`
	}
	if json.Unmarshal(raw, &record) != nil || len(record.Statistics.Extruders) == 0 || len(record.Statistics.Extruders) > 256 {
		return nil, errors.New("Slice this plate again to capture its filament requirements and estimates.")
	}
	used, seen := map[int]float64{}, map[int]bool{}
	for _, row := range record.Statistics.Extruders {
		if row.Slot == nil || row.Grams == nil || *row.Slot < 0 || *row.Slot > 255 || seen[*row.Slot] || math.IsNaN(*row.Grams) || math.IsInf(*row.Grams, 0) || *row.Grams < 0 || *row.Grams > 1000000 {
			return nil, errors.New("The slice has invalid filament estimates. Slice the plate again.")
		}
		seen[*row.Slot] = true
		if *row.Grams > 0 {
			used[*row.Slot] = *row.Grams
		}
	}
	if len(used) == 0 {
		return nil, errors.New("The slice has no filament estimates. Slice the plate again.")
	}
	return used, nil
}

func (s *Server) checkPrintSpools(d *workspaceData, j *Job, p *PrinterConfig, lib *resolve.Library) (spoolCheck, error) {
	out := spoolCheck{Ready: true, Revision: d.Values["filament-inventory"].Revision, AssignmentRevision: d.Values["spool-assignments"].Revision, Slots: []spoolCheckSlot{}}
	req := j.Request
	if req.Library == nil || req.Library.Printer != p.Printer || len(req.SpoolRequirements) == 0 {
		return out, errors.New("Slice the plate for this printer again to capture its filament requirements.")
	}
	printer := lib.Printers[p.Printer]
	if printer == nil || !printer.Live() {
		return out, errors.New("This printer no longer exists. Choose a printer and slice again.")
	}
	used, err := slicedSpoolWeights(j.Record())
	if err != nil {
		return out, err
	}
	assignments, err := readSpoolAssignments(d)
	if err != nil {
		return out, err
	}
	inventory := filamentInventory{Spools: []filamentSpool{}}
	if raw := d.Values["filament-inventory"].Document; raw != nil {
		canonical, err := filamentInventoryDocument(raw)
		if err != nil || json.Unmarshal(canonical, &inventory) != nil {
			return out, errors.New("Spool inventory could not be read. Refresh inventory before printing.")
		}
	}
	spools := map[string]filamentSpool{}
	for _, spool := range inventory.Spools {
		spools[spool.ID] = spool
	}
	status, online := s.sends.hub.current(p.Printer)
	indices := make([]int, 0, len(used))
	for slot := range used {
		indices = append(indices, slot)
	}
	sort.Ints(indices)
	for _, slot := range indices {
		row := spoolCheckSlot{Filament: slot + 1, Grams: used[slot]}
		if slot >= len(req.SpoolRequirements) {
			return out, errors.New("The sliced filament slots do not match this job. Slice again.")
		}
		required := req.SpoolRequirements[slot]
		row.SlotID = required.SlotID
		row.Expected = sendMaterial{Type: required.Material, Color: required.Colour}
		at := printer.SlotIndex(required.SlotID)
		if at >= 0 {
			row.Tray = printer.Slots[at].Tray
		}
		for _, assignment := range assignments.Assignments {
			if assignment.PrinterID == p.Printer && assignment.SlotID == required.SlotID {
				row.SpoolID = assignment.SpoolID
			}
		}
		spool, exists := spools[row.SpoolID]
		switch {
		case at < 0:
			row.Message = fmt.Sprintf("Filament %d’s printer slot no longer exists. Slice again.", slot+1)
		case required.Material == "" || normalizedSpoolColour(required.Colour) == "":
			row.Message = fmt.Sprintf("Filament %d has no saved material or colour. Slice again.", slot+1)
		case row.SpoolID == "":
			row.Message = fmt.Sprintf("Load an inventory spool in filament slot %d before printing.", slot+1)
		case !exists:
			row.Message = fmt.Sprintf("The spool loaded in slot %d no longer exists.", slot+1)
		case spool.Filament == nil:
			row.Message = fmt.Sprintf("Attach filament properties to %s before printing.", spool.Name)
		default:
			row.Name = spool.Name
			row.Loaded = &sendMaterial{Type: spool.Filament.Material, Color: spool.Filament.Colour}
			switch {
			case !strings.EqualFold(strings.TrimSpace(spool.Filament.Material), strings.TrimSpace(required.Material)) || normalizedSpoolColour(spool.Filament.Colour) != normalizedSpoolColour(required.Colour):
				row.Message = fmt.Sprintf("Slot %d needs %s %s; %s contains %s %s. Load a matching spool before printing.", slot+1, required.Colour, required.Material, spool.Name, spool.Filament.Colour, spool.Filament.Material)
			case spool.Filament.ProfileID != "" && spool.Filament.ProfileID != required.ProfileID:
				row.Message = fmt.Sprintf("%s is linked to a different filament profile. Load a spool matching this print’s profile.", spool.Name)
			case math.Ceil(row.Grams*1000)/1000 > *spool.RemainingGrams:
				row.Message = fmt.Sprintf("%s does not have enough filament for this print.", spool.Name)
			}
		}
		if row.Message == "" && online && status.Online && status.Trays != nil && printer.Slots[at].Tray != "" {
			found := false
			for _, tray := range status.Trays {
				if slotID(tray) != printer.Slots[at].Tray {
					continue
				}
				found = true
				if !strings.EqualFold(strings.TrimSpace(tray.Type), strings.TrimSpace(required.Material)) || normalizedSpoolColour(tray.Color) == "" || normalizedSpoolColour(tray.Color) != normalizedSpoolColour(required.Colour) {
					row.Message = fmt.Sprintf("The printer reports %s %s in slot %d; this print needs %s %s. Check the loaded spool.", tray.Color, tray.Type, slot+1, required.Colour, required.Material)
				}
			}
			if !found {
				row.Message = fmt.Sprintf("The printer no longer reports the tray for filament %d. Check its loaded spool.", slot+1)
			}
		}
		out.Ready = out.Ready && row.Message == ""
		out.Slots = append(out.Slots, row)
	}
	return out, nil
}

func (s *Server) checkSpoolsBeforeStart(j *Job, p *PrinterConfig, accepted *spoolCheck) error {
	lib, err := s.libraryDocument()
	if err != nil {
		return err
	}
	s.workspace.mu.Lock()
	defer s.workspace.mu.Unlock()
	d, err := s.workspace.read()
	if err != nil {
		return err
	}
	plan, err := s.checkPrintSpools(d, j, p, lib)
	if err != nil {
		return err
	}
	if accepted != nil {
		if len(accepted.Slots) != len(plan.Slots) {
			return errors.New("The loaded spool mapping changed during upload. Review the print again.")
		}
		for i, row := range plan.Slots {
			if row.SpoolID != accepted.Slots[i].SpoolID || row.SlotID != accepted.Slots[i].SlotID || row.Tray != accepted.Slots[i].Tray {
				return errors.New("A spool or tray assignment changed during upload. Review the print again.")
			}
		}
	}
	for _, row := range plan.Slots {
		if row.Message != "" {
			return errors.New(row.Message)
		}
	}
	return nil
}

func (s *Server) spoolValidationRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/jobs/{id}/spools", func(w http.ResponseWriter, r *http.Request) {
		j := s.job(w, r)
		if j == nil {
			return
		}
		p := s.sends.printer(r.URL.Query().Get("printer"))
		if p == nil {
			workspaceFailure(w, 404, "spool_printer_missing", "Choose a connected printer.", "review_spool", 0)
			return
		}
		if j.State() != StateDone {
			workspaceFailure(w, 409, "spool_slice_unavailable", "Wait for slicing to finish.", "slice_again", 0)
			return
		}
		lib, err := s.libraryDocument()
		if err != nil {
			spoolUsageError(w, err)
			return
		}
		s.workspace.view(w, func(d *workspaceData) {
			plan, err := s.checkPrintSpools(d, j, p, lib)
			if err != nil {
				workspaceFailure(w, 409, "spool_requirements_unavailable", err.Error(), "review_spool", 0)
				return
			}
			writeJSON(w, 200, plan)
		})
	})
}

func (st *workspaceStore) keepActiveSpoolProperties(d *workspaceData, raw json.RawMessage) error {
	if st.spoolBusy == nil {
		return nil
	}
	assignments, err := readSpoolAssignments(d)
	if err != nil {
		return err
	}
	var before, after filamentInventory
	if d.Values["filament-inventory"].Document == nil {
		return nil
	}
	if json.Unmarshal(d.Values["filament-inventory"].Document, &before) != nil || json.Unmarshal(raw, &after) != nil {
		return errors.New("Spool inventory could not be read.")
	}
	for _, assignment := range assignments.Assignments {
		if !st.spoolBusy(assignment.PrinterID) {
			continue
		}
		for _, old := range before.Spools {
			if old.ID == assignment.SpoolID {
				for _, next := range after.Spools {
					if next.ID == old.ID && workspaceDigest(old.Filament) != workspaceDigest(next.Filament) {
						return errors.New("Wait for this spool’s active print or transfer before changing its filament properties.")
					}
				}
			}
		}
	}
	return nil
}
