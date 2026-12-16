package main

import (
	"encoding/json"
	"log"
	"math"
	"net/http"
	"sort"
	"time"
)

type spoolPrintPlan struct {
	ID            string               `json:"id"`
	JobID         string               `json:"jobId"`
	SliceID       string               `json:"sliceId"`
	Printer       string               `json:"printer"`
	Name          string               `json:"name"`
	At            int64                `json:"at,omitempty"`
	Usage         []filamentPrintUsage `json:"usage"`
	Completed     bool                 `json:"completed"`
	Error         string               `json:"error,omitempty"`
	ErrorRevision uint64               `json:"errorRevision,omitempty"`
}

const (
	spoolPrintRecorded    = "recorded"
	spoolPrintVoid        = "void"
	spoolPrintSending     = "sending"
	spoolPrintRunning     = "printing"
	spoolPrintWaiting     = "waiting"
	spoolPrintFinished    = "finished"
	spoolPrintUnaccounted = "unaccounted"
	spoolPrintReview      = "review"
)

const spoolPlanOrphanAge = 24 * time.Hour

func readSpoolPrintPlans(d *workspaceData) (map[string]spoolPrintPlan, error) {
	plans := map[string]spoolPrintPlan{}
	if raw := d.Values["spool-print-plans"].Document; raw != nil {
		if json.Unmarshal(raw, &plans) != nil || plans == nil {
			return nil, &spoolUsageFailure{500, "spool_print_plans_unreadable", "Saved print spool assignments could not be read."}
		}
	}
	return plans, nil
}

func writeSpoolPrintPlans(d *workspaceData, plans map[string]spoolPrintPlan) {
	raw, _ := json.Marshal(plans)
	d.Values["spool-print-plans"] = workspaceValue{Revision: d.Values["spool-print-plans"].Revision + 1, Document: raw}
}

func (s *Server) captureSpoolPrintPlan(d *workspaceData, j *Job, id string, p *PrinterConfig, filename string, check *spoolCheck) (bool, error) {
	plan := spoolPrintPlan{ID: id, JobID: j.ID, SliceID: j.SliceID, Printer: p.Printer, Name: filename, At: time.Now().UnixMilli(), Usage: []filamentPrintUsage{}}
	if plan.SliceID == "" {
		plan.SliceID = j.ID
	}
	for _, row := range check.Slots {
		if row.Tracked && row.SpoolID != "" && row.Grams > 0 {
			plan.Usage = append(plan.Usage, filamentPrintUsage{SpoolID: row.SpoolID, Name: row.Name, Grams: row.Grams})
		}
	}
	if len(plan.Usage) == 0 {
		return false, nil
	}
	plans, err := readSpoolPrintPlans(d)
	if err != nil {
		return false, err
	}
	plans[plan.ID] = plan
	writeSpoolPrintPlans(d, plans)
	return true, s.workspace.save(d)
}

func accountSpoolPrintPlan(d *workspaceData, plan spoolPrintPlan) (filamentPrintRecord, workspaceValue, error) {
	quantities := map[string]float64{}
	for _, row := range plan.Usage {
		quantities[row.SpoolID] += row.Grams
	}
	digest := workspaceDigest([]any{"sent-print", plan.ID, plan.JobID, plan.SliceID, quantities})
	return recordSpoolPrint(d, plan.ID, digest, plan.JobID, plan.SliceID, plan.Name, nil, plan.Usage, "completed", true)
}

type sendSnapshot struct {
	transfers map[string]Transfer
	latest    map[string]string
	oldest    time.Time
	count     int
}

func (s *Server) sendSnapshot() sendSnapshot {
	out := sendSnapshot{transfers: map[string]Transfer{}, latest: map[string]string{}}
	if s.sends == nil || s.sends.history == nil {
		return out
	}
	h := s.sends.history
	h.mu.Lock()
	defer h.mu.Unlock()
	out.count = len(h.list)
	if out.count > 0 {
		out.oldest = h.list[0].Started
	}
	for _, row := range h.list {
		if row.Start {
			out.latest[row.Printer] = row.ID
		}
		if row.SpoolTracking {
			out.transfers[row.ID] = row
		}
	}
	return out
}

func (snap sendSnapshot) expired(plan spoolPrintPlan) bool {
	if _, ok := snap.transfers[plan.ID]; ok || snap.count == 0 {
		return false
	}
	return plan.At < snap.oldest.UnixMilli() || time.Since(time.UnixMilli(plan.At)) > spoolPlanOrphanAge
}

func (snap sendSnapshot) planState(plan spoolPrintPlan) (string, string) {
	if plan.Completed && plan.Error != "" {
		return spoolPrintUnaccounted, ""
	}
	t, ok := snap.transfers[plan.ID]
	switch {
	case !ok:
		return spoolPrintReview, "left_history"
	case t.active():
		return spoolPrintSending, ""
	case !t.Start || t.State != TransferDone:
		return spoolPrintVoid, ""
	case t.JobEnd == "finished":
		return spoolPrintFinished, ""
	case t.JobEnd == "failed" || t.JobEnd == "cancelled":
		return spoolPrintReview, t.JobEnd
	case snap.latest[t.Printer] != t.ID:
		return spoolPrintReview, "superseded"
	case t.Running:
		return spoolPrintRunning, ""
	}
	return spoolPrintWaiting, ""
}

func spoolPrintBlocks(state string) bool {
	switch state {
	case spoolPrintSending, spoolPrintRunning, spoolPrintWaiting, spoolPrintFinished, spoolPrintUnaccounted:
		return true
	}
	return false
}

func sortedSpoolPlans(plans map[string]spoolPrintPlan) []string {
	ids := make([]string, 0, len(plans))
	for id := range plans {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		a, b := plans[ids[i]], plans[ids[j]]
		if a.At != b.At {
			return a.At < b.At
		}
		return ids[i] < ids[j]
	})
	return ids
}

func (s *Server) accountFinishedSpoolPrints(printer string) {
	snap := s.sendSnapshot()
	s.workspace.mu.Lock()
	defer s.workspace.mu.Unlock()
	d, err := s.workspace.read()
	if err != nil {
		log.Printf("spool accounting: %v", err)
		return
	}
	plans, err := readSpoolPrintPlans(d)
	if err != nil {
		log.Printf("spool accounting: %v", err)
		return
	}
	if len(plans) == 0 {
		return
	}
	ledger, err := readFilamentPrintLedger(d)
	if err != nil {
		log.Printf("spool accounting: %v", err)
		return
	}
	revision := d.Values["filament-inventory"].Revision
	changed := false
	for _, id := range sortedSpoolPlans(plans) {
		plan := plans[id]
		if _, recorded := ledger.Prints[id]; recorded || snap.expired(plan) {
			delete(plans, id)
			changed = true
			continue
		}
		state, _ := snap.planState(plan)
		if state == spoolPrintVoid {
			delete(plans, id)
			changed = true
			continue
		}
		if state != spoolPrintFinished && state != spoolPrintUnaccounted || printer != "" && plan.Printer != printer {
			continue
		}
		if plan.Error != "" && plan.ErrorRevision == revision {
			continue
		}
		plan.Completed = true
		_, value, err := accountSpoolPrintPlan(d, plan)
		if err != nil {
			plan.Error, plan.ErrorRevision = err.Error(), revision
			plans[id] = plan
			changed = true
			log.Printf("print %s spool accounting: %v", id, err)
			continue
		}
		revision = value.Revision
		delete(plans, id)
		changed = true
	}
	if !changed {
		return
	}
	writeSpoolPrintPlans(d, plans)
	if err := s.workspace.save(d); err != nil {
		log.Printf("spool accounting: %v", err)
	}
}

type blockingSpoolPrint struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Printer string `json:"printer"`
	State   string `json:"state"`
}

func (s *Server) blockingSpoolPrints(d *workspaceData, slice string, ledger filamentPrintLedger) ([]blockingSpoolPrint, error) {
	plans, err := readSpoolPrintPlans(d)
	if err != nil {
		return nil, err
	}
	out := []blockingSpoolPrint{}
	var snap *sendSnapshot
	for _, id := range sortedSpoolPlans(plans) {
		plan := plans[id]
		if plan.SliceID != slice {
			continue
		}
		if _, recorded := ledger.Prints[id]; recorded {
			continue
		}
		if snap == nil {
			taken := s.sendSnapshot()
			snap = &taken
		}
		if state, _ := snap.planState(plan); spoolPrintBlocks(state) {
			out = append(out, blockingSpoolPrint{plan.ID, plan.Name, plan.Printer, state})
		}
	}
	return out, nil
}

func (s *Server) spoolWorkflowRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/printer-sends/{id}/usage", func(w http.ResponseWriter, r *http.Request) {
		s.workspace.view(w, func(d *workspaceData) {
			ledger, err := readFilamentPrintLedger(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			revision := d.Values["filament-inventory"].Revision
			id := r.PathValue("id")
			if row, recorded := ledger.Prints[id]; recorded {
				writeJSON(w, 200, map[string]any{"state": spoolPrintRecorded, "recorded": true, "print": row, "revision": revision})
				return
			}
			plans, err := readSpoolPrintPlans(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			plan, ok := plans[id]
			if !ok {
				workspaceFailure(w, 404, "inventory_print_untracked", "This print has no saved spool assignments.", "record_manual_usage", revision)
				return
			}
			state, reason := s.sendSnapshot().planState(plan)
			writeJSON(w, 200, map[string]any{"state": state, "reason": reason, "plan": plan, "recorded": false, "revision": revision})
		})
	})
	mux.HandleFunc("POST /api/printer-sends/{id}/usage", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			ConfirmCompleted bool `json:"confirmCompleted"`
			Abandon          bool `json:"abandon"`
			Usage            []struct {
				SpoolID string   `json:"spoolId"`
				Grams   *float64 `json:"grams"`
			} `json:"usage"`
		}
		if !workspaceDecode(w, r, &in) {
			return
		}
		if in.Abandon && in.ConfirmCompleted || len(in.Usage) > 256 || !in.Abandon && len(in.Usage) > 0 {
			workspaceFailure(w, 400, "invalid_print_usage", "Choose either to confirm the print completed or to record how much of it printed.", "review_print", 0)
			return
		}
		partial := map[string]float64{}
		for _, row := range in.Usage {
			if !workspaceID(row.SpoolID) || row.Grams == nil || math.IsNaN(*row.Grams) || math.IsInf(*row.Grams, 0) || *row.Grams < 0 || *row.Grams > 1000000 {
				workspaceFailure(w, 400, "invalid_print_usage", "Enter a filament amount between 0 and 1,000,000 g for each spool.", "review_print", 0)
				return
			}
			if _, seen := partial[row.SpoolID]; seen {
				workspaceFailure(w, 400, "invalid_print_usage", "List each spool once.", "review_print", 0)
				return
			}
			partial[row.SpoolID] = *row.Grams
		}
		id := r.PathValue("id")
		s.workspace.locked(w, func(d *workspaceData) {
			ledger, err := readFilamentPrintLedger(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			plans, err := readSpoolPrintPlans(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			value := d.Values["filament-inventory"]
			plan, planned := plans[id]
			digest := workspaceDigest([]any{"abandoned-print", id, partial})
			usage := []filamentPrintUsage{}
			if in.Abandon && planned {
				names := map[string]string{}
				for _, row := range plan.Usage {
					names[row.SpoolID] = row.Name
				}
				for spool, grams := range partial {
					name, ok := names[spool]
					if !ok {
						workspaceFailure(w, 400, "invalid_print_usage", "Only the spools loaded for this print can be charged.", "review_print", value.Revision)
						return
					}
					usage = append(usage, filamentPrintUsage{SpoolID: spool, Name: name, Grams: grams})
				}
				sort.Slice(usage, func(i, j int) bool { return usage[i].SpoolID < usage[j].SpoolID })
			}
			if prior, recorded := ledger.Prints[id]; recorded {
				if in.Abandon && prior.Digest != digest {
					spoolUsageErrorAt(w, &spoolUsageFailure{409, "inventory_print_conflict", "This print’s usage was already recorded."}, value.Revision)
					return
				}
				writeJSON(w, 200, map[string]any{"print": prior, "revision": value.Revision, "document": value.Document})
				return
			}
			if !planned {
				workspaceFailure(w, 404, "inventory_print_untracked", "This print has no saved spool assignments.", "record_manual_usage", value.Revision)
				return
			}
			state, _ := s.sendSnapshot().planState(plan)
			var row filamentPrintRecord
			if in.Abandon {
				switch state {
				case spoolPrintSending:
					workspaceFailure(w, 409, "inventory_print_sending", "Wait for the upload to finish before recording this print.", "wait_printer", value.Revision)
					return
				case spoolPrintVoid:
					workspaceFailure(w, 409, "inventory_print_not_started", "This print never started, so there is nothing to record.", "review_print", value.Revision)
					return
				}
				row, value, err = recordSpoolPrint(d, plan.ID, digest, plan.JobID, plan.SliceID, plan.Name, nil, usage, "partial", true)
			} else {
				allowed := state == spoolPrintFinished || state == spoolPrintUnaccounted || state == spoolPrintRunning && in.ConfirmCompleted && !s.spoolPrinterBusy(plan.Printer)
				if !allowed {
					message := "Confirm completion once the printer has finished this print."
					switch state {
					case spoolPrintWaiting:
						message = "The printer hasn’t reported this print running yet. Record how much of it printed instead."
					case spoolPrintReview:
						message = "This print didn’t report finishing. Record how much of it printed instead."
					case spoolPrintVoid:
						message = "This print never started, so there is nothing to record."
					}
					workspaceFailure(w, 409, "inventory_print_not_complete", message, "confirm_print_complete", value.Revision)
					return
				}
				plan.Completed, plan.Error, plan.ErrorRevision = true, "", 0
				row, value, err = accountSpoolPrintPlan(d, plan)
			}
			if err != nil {
				spoolUsageErrorAt(w, err, value.Revision)
				return
			}
			delete(plans, id)
			writeSpoolPrintPlans(d, plans)
			if err = s.workspace.save(d); err != nil {
				workspaceFailure(w, storageStatus(err), "workspace_write_failed", "Print usage could not be saved ("+storageCause(err)+"). Retry this same print.", "retry_same_operation", value.Revision)
				return
			}
			writeJSON(w, 200, map[string]any{"print": row, "revision": value.Revision, "document": value.Document})
		})
	})
}
