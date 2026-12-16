package main

import (
	"cmp"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"

	"github.com/OrcaSlicer/OrcaSlicer/server/resolve"
)

type printSpoolRequirement struct {
	SlotID    string `json:"slotId"`
	ProfileID string `json:"profileId"`
	Material  string `json:"material"`
	Colour    string `json:"colour"`
}

type spoolCheckIssue struct {
	Code    string `json:"code"`
	Confirm bool   `json:"confirm,omitempty"`
	Message string `json:"message"`
	key     string
}

type spoolCheckSlot struct {
	Tray     string            `json:"tray,omitempty"`
	Place    string            `json:"place,omitempty"`
	Filament int               `json:"filament"`
	SlotID   string            `json:"slotId,omitempty"`
	SpoolID  string            `json:"spoolId,omitempty"`
	Name     string            `json:"name,omitempty"`
	Tracked  bool              `json:"tracked"`
	Grams    float64           `json:"grams"`
	Expected sendMaterial      `json:"expected"`
	Loaded   *sendMaterial     `json:"loaded,omitempty"`
	Issues   []spoolCheckIssue `json:"issues"`
}

type spoolCheck struct {
	Ready              bool             `json:"ready"`
	Checked            bool             `json:"checked"`
	Confirm            string           `json:"confirm,omitempty"`
	Revision           uint64           `json:"revision"`
	AssignmentRevision uint64           `json:"assignmentRevision"`
	Warnings           []string         `json:"warnings"`
	Slots              []spoolCheckSlot `json:"slots"`
	requested          []string
}

type spoolCheckUnavailable struct{ message string }

func (e *spoolCheckUnavailable) Error() string { return e.message }

func (row *spoolCheckSlot) flag(code string, confirm bool, detail, message string) {
	issue := spoolCheckIssue{Code: code, Confirm: confirm, Message: message}
	if confirm {
		issue.key = workspaceDigest([]any{row.Filament, row.SlotID, row.SpoolID, code, row.Expected, row.Loaded, detail})
	}
	row.Issues = append(row.Issues, issue)
}

func (c *spoolCheck) confirmKeys() map[string]bool {
	keys := map[string]bool{}
	for _, row := range c.Slots {
		for _, issue := range row.Issues {
			if issue.Confirm {
				keys[issue.key] = true
			}
		}
	}
	return keys
}

func (c *spoolCheck) settle() {
	keys := make([]string, 0)
	for key := range c.confirmKeys() {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	c.Ready, c.Confirm = len(keys) == 0, ""
	if !c.Ready {
		c.Confirm = workspaceDigest(keys)
	}
}

func requestedSpools(values []string) ([]string, bool) {
	if len(values) > 256 {
		return nil, false
	}
	for _, id := range values {
		if id != "" && !workspaceID(id) {
			return nil, false
		}
	}
	return values, true
}

func spoolGrams(value float64) string {
	return strconv.FormatFloat(math.Round(value*10)/10, 'f', -1, 64) + " g"
}

func spoolColourLabel(f *spoolFilament) string {
	colour := cmp.Or(normalizedSpoolColour(f.Colour), f.Colour)
	if name := strings.TrimSpace(f.ColourName); name != "" {
		return name + " (" + colour + ")"
	}
	return colour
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
		return nil, errors.New("This slice has no per-filament estimates, so loaded spools weren’t checked. Slice again to check them.")
	}
	used, seen := map[int]float64{}, map[int]bool{}
	for _, row := range record.Statistics.Extruders {
		if row.Slot == nil || row.Grams == nil || *row.Slot < 0 || *row.Slot > 255 || seen[*row.Slot] || math.IsNaN(*row.Grams) || math.IsInf(*row.Grams, 0) || *row.Grams < 0 || *row.Grams > 1000000 {
			return nil, errors.New("This slice’s filament estimates couldn’t be read, so loaded spools weren’t checked. Slice again to check them.")
		}
		seen[*row.Slot] = true
		if *row.Grams > 0 {
			used[*row.Slot] = *row.Grams
		}
	}
	if len(used) == 0 {
		return nil, errors.New("This slice reports no filament use, so loaded spools weren’t checked.")
	}
	return used, nil
}

func (s *Server) checkPrintSpools(d *workspaceData, j *Job, p *PrinterConfig, lib *resolve.Library, requested []string) spoolCheck {
	out := spoolCheck{Ready: true, Revision: d.Values["filament-inventory"].Revision, AssignmentRevision: d.Values["spool-assignments"].Revision, Warnings: []string{}, Slots: []spoolCheckSlot{}, requested: requested}
	skip := func(message string) spoolCheck {
		out.Warnings = append(out.Warnings, message)
		out.settle()
		return out
	}
	req := j.Request
	if req.Library == nil || len(req.SpoolRequirements) == 0 {
		return skip("This slice was made before spool checks, so loaded spools weren’t checked. Slice again to check them.")
	}
	printer := lib.Printers[p.Printer]
	if printer == nil || !printer.Live() {
		return skip(cmp.Or(p.Name, "This printer") + " isn’t in your printer library, so its loaded spools weren’t checked.")
	}
	if req.Library.Printer != p.Printer {
		sliced := "another printer"
		if other := lib.Printers[req.Library.Printer]; other != nil && other.Name != "" {
			sliced = other.Name
		}
		return skip(fmt.Sprintf("This plate was sliced for %s, so %s’s loaded spools weren’t checked.", sliced, cmp.Or(printer.Name, p.Name)))
	}
	used, err := slicedSpoolWeights(j.Record())
	if err != nil {
		return skip(err.Error())
	}
	assignments, err := readSpoolAssignments(d)
	if err != nil {
		return skip("Loaded spool assignments couldn’t be read, so loaded spools weren’t checked.")
	}
	inventory := filamentInventory{Spools: []filamentSpool{}}
	if raw := d.Values["filament-inventory"].Document; raw != nil {
		canonical, err := filamentInventoryDocument(raw)
		if err != nil || json.Unmarshal(canonical, &inventory) != nil {
			return skip("Spool inventory couldn’t be read, so loaded spools weren’t checked.")
		}
	}
	out.Checked = true
	spools := map[string]filamentSpool{}
	for _, spool := range inventory.Spools {
		spools[spool.ID] = spool
	}
	spoolName := func(id string) string {
		if spool, ok := spools[id]; ok && spool.Name != "" {
			return spool.Name
		}
		return "a spool that’s no longer in your inventory"
	}
	loaded := map[string]string{}
	for _, row := range liveSpoolAssignments(lib, assignments.Assignments) {
		if row.PrinterID == p.Printer {
			loaded[row.SlotID] = row.SpoolID
		}
	}
	status, online := s.sends.hub.current(p.Printer)
	indices := make([]int, 0, len(used))
	for slot := range used {
		indices = append(indices, slot)
	}
	sort.Ints(indices)
	for _, slot := range indices {
		row := spoolCheckSlot{Filament: slot + 1, Grams: used[slot], Issues: []spoolCheckIssue{}}
		if slot >= len(req.SpoolRequirements) {
			row.flag("slot_unchecked", false, "", fmt.Sprintf("Filament %d isn’t one of this printer’s slots, so its spool wasn’t checked.", slot+1))
			out.Slots = append(out.Slots, row)
			continue
		}
		required := req.SpoolRequirements[slot]
		row.SlotID = required.SlotID
		row.Expected = sendMaterial{Type: required.Material, Color: required.Colour}
		at := printer.SlotIndex(required.SlotID)
		if at < 0 {
			if printer.MixByID(required.SlotID) != nil {
				row.flag("slot_unchecked", false, "", fmt.Sprintf("Filament %d mixes several slots, so its spools weren’t checked.", slot+1))
			} else {
				row.flag("slot_unchecked", false, "", fmt.Sprintf("Filament %d’s slot is no longer on %s, so its spool wasn’t checked.", slot+1, cmp.Or(printer.Name, p.Name)))
			}
			out.Slots = append(out.Slots, row)
			continue
		}
		row.Tray = printer.Slots[at].Tray
		row.Place = spoolSlotLabel(printer, required.SlotID)
		row.SpoolID = loaded[required.SlotID]
		want := ""
		if slot < len(requested) {
			want = requested[slot]
		}
		spool, exists := spools[row.SpoolID]
		switch {
		case row.SpoolID == "" && want != "":
			row.flag("spool_unassigned", false, "", fmt.Sprintf("You picked %s for filament %d, but no inventory spool is loaded in %s, so its use won’t be tracked.", spoolName(want), slot+1, row.Place))
		case row.SpoolID == "":
			row.flag("spool_unassigned", false, "", fmt.Sprintf("No inventory spool is loaded in %s, so filament %d’s use won’t be tracked.", row.Place, slot+1))
		case !exists:
			row.flag("spool_missing", true, "", fmt.Sprintf("The spool loaded in %s is no longer in your inventory.", row.Place))
		default:
			row.Name, row.Tracked = spool.Name, true
			if want != "" && want != row.SpoolID {
				row.flag("requested_spool_mismatch", true, want, fmt.Sprintf("You picked %s for filament %d, but %s is loaded in %s.", spoolName(want), slot+1, spool.Name, row.Place))
			}
			if spool.Filament == nil {
				row.flag("spool_filament_unknown", false, "", fmt.Sprintf("%s has no filament details, so its material and colour weren’t checked.", spool.Name))
			} else {
				row.Loaded = &sendMaterial{Type: spool.Filament.Material, Color: spool.Filament.Colour}
				switch {
				case strings.TrimSpace(required.Material) == "":
					row.flag("material_unchecked", false, "", fmt.Sprintf("Filament %d has no saved material, so %s’s material wasn’t checked.", slot+1, spool.Name))
				case !strings.EqualFold(strings.TrimSpace(spool.Filament.Material), strings.TrimSpace(required.Material)):
					row.flag("material_mismatch", true, "", fmt.Sprintf("Filament %d needs %s, but %s in %s is %s.", slot+1, required.Material, spool.Name, row.Place, spool.Filament.Material))
				}
				switch {
				case normalizedSpoolColour(required.Colour) == "":
					row.flag("colour_unchecked", false, "", fmt.Sprintf("Filament %d has no saved colour, so %s’s colour wasn’t checked.", slot+1, spool.Name))
				case normalizedSpoolColour(spool.Filament.Colour) != normalizedSpoolColour(required.Colour):
					row.flag("colour_mismatch", true, "", fmt.Sprintf("Filament %d is %s, but %s in %s is %s.", slot+1, normalizedSpoolColour(required.Colour), spool.Name, row.Place, spoolColourLabel(spool.Filament)))
				}
				if spool.Filament.ProfileID != "" && required.ProfileID != "" && spool.Filament.ProfileID != required.ProfileID {
					row.flag("profile_mismatch", true, "", fmt.Sprintf("%s is linked to a different filament profile than filament %d uses.", spool.Name, slot+1))
				}
			}
			if spool.RemainingGrams != nil && math.Ceil(row.Grams*1000)/1000 > *spool.RemainingGrams {
				row.flag("insufficient_filament", true, "", fmt.Sprintf("%s has about %s left; this print needs about %s.", spool.Name, spoolGrams(*spool.RemainingGrams), spoolGrams(row.Grams)))
			}
		}
		if expected := normalizedSpoolColour(required.Colour); online && status.Online && status.Trays != nil && row.Tray != "" && expected != "" {
			for _, tray := range status.Trays {
				reported := normalizedSpoolColour(tray.Color)
				if slotID(tray) != row.Tray || tray.Type == "" || reported == "" || reported == expected || !strings.EqualFold(strings.TrimSpace(tray.Type), strings.TrimSpace(required.Material)) {
					continue
				}
				row.flag("tray_colour_mismatch", row.Tracked, reported, fmt.Sprintf("The printer reports %s %s in %s; filament %d is %s.", reported, tray.Type, row.Place, slot+1, expected))
			}
		}
		out.Slots = append(out.Slots, row)
	}
	out.settle()
	return out
}

func (s *Server) checkSpoolsBeforeStart(j *Job, p *PrinterConfig, accepted *spoolCheck) error {
	lib, err := s.libraryDocument()
	if err != nil {
		return &spoolCheckUnavailable{"Printer profiles couldn’t be read to recheck its loaded spools (" + storageCause(err) + ")."}
	}
	s.workspace.mu.Lock()
	defer s.workspace.mu.Unlock()
	d, err := s.workspace.read()
	if err != nil {
		return &spoolCheckUnavailable{"Saved spools couldn’t be read to recheck them (" + storageCause(err) + ")."}
	}
	var requested []string
	if accepted != nil {
		requested = accepted.requested
	}
	plan := s.checkPrintSpools(d, j, p, lib, requested)
	if accepted == nil {
		return nil
	}
	before := map[int]spoolCheckSlot{}
	for _, row := range accepted.Slots {
		before[row.Filament] = row
	}
	for _, row := range plan.Slots {
		if old, ok := before[row.Filament]; ok && (old.SpoolID != row.SpoolID || old.SlotID != row.SlotID || old.Tray != row.Tray) {
			return fmt.Errorf("The spool loaded for filament %d changed during the upload.", row.Filament)
		}
	}
	acknowledged := accepted.confirmKeys()
	for _, row := range plan.Slots {
		for _, issue := range row.Issues {
			if issue.Confirm && !acknowledged[issue.key] {
				return errors.New(issue.Message)
			}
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
		query := r.URL.Query()
		p := s.sends.printer(query.Get("printer"))
		if p == nil {
			workspaceFailure(w, 404, "spool_printer_missing", "Choose a connected printer.", "review_spool", 0)
			return
		}
		requested, ok := requestedSpools(query["spool"])
		if !ok {
			workspaceFailure(w, 400, "invalid_spool_request", "The picked spools couldn’t be read.", "review_spool", 0)
			return
		}
		if j.State() != StateDone {
			workspaceFailure(w, 409, "spool_slice_unavailable", "Wait for slicing to finish.", "slice_again", 0)
			return
		}
		lib, err := s.libraryDocument()
		if err != nil {
			libraryFailure(w, 503, "library_unavailable", "Printer profiles couldn’t be read, so loaded spools weren’t checked.", "retry_storage", 0)
			return
		}
		s.workspace.view(w, func(d *workspaceData) {
			writeJSON(w, 200, s.checkPrintSpools(d, j, p, lib, requested))
		})
	})
}

func (st *workspaceStore) keepActiveSpoolProperties(d *workspaceData, lib *resolve.Library, raw json.RawMessage) *spoolUsageFailure {
	if st.spoolBusy == nil || d.Values["filament-inventory"].Document == nil {
		return nil
	}
	assignments, err := readSpoolAssignments(d)
	if err != nil {
		return &spoolUsageFailure{500, "spool_assignments_unreadable", "Loaded spool assignments could not be read, so the inventory wasn’t saved."}
	}
	var before, after filamentInventory
	if json.Unmarshal(d.Values["filament-inventory"].Document, &before) != nil {
		return &spoolUsageFailure{500, "inventory_unreadable", "Saved spool inventory could not be read."}
	}
	if json.Unmarshal(raw, &after) != nil {
		return &spoolUsageFailure{400, "invalid_inventory", "Spool inventory could not be read."}
	}
	for _, assignment := range liveSpoolAssignments(lib, assignments.Assignments) {
		if !st.spoolBusy(assignment.PrinterID) {
			continue
		}
		for _, old := range before.Spools {
			if old.ID != assignment.SpoolID {
				continue
			}
			for _, next := range after.Spools {
				if next.ID == old.ID && workspaceDigest(old.Filament) != workspaceDigest(next.Filament) {
					return &spoolUsageFailure{409, "spool_printer_busy", fmt.Sprintf("Wait for %s’s active print or transfer before changing %s’s filament details.", spoolPlace(lib, assignment), cmp.Or(old.Name, "this spool"))}
				}
			}
		}
	}
	return nil
}
