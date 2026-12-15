package main

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
)

type spoolPrintPlan struct {
	ID        string               `json:"id"`
	JobID     string               `json:"jobId"`
	SliceID   string               `json:"sliceId"`
	Printer   string               `json:"printer"`
	Name      string               `json:"name"`
	Usage     []filamentPrintUsage `json:"usage"`
	Completed bool                 `json:"completed"`
	Error     string               `json:"error,omitempty"`
}

func readSpoolPrintPlans(d *workspaceData) (map[string]spoolPrintPlan, error) {
	plans := map[string]spoolPrintPlan{}
	if raw := d.Values["spool-print-plans"].Document; raw != nil {
		if json.Unmarshal(raw, &plans) != nil || plans == nil {
			return nil, errors.New("Saved print spool assignments could not be read.")
		}
	}
	return plans, nil
}

func putSpoolPrintPlan(d *workspaceData, plans map[string]spoolPrintPlan, plan spoolPrintPlan) {
	plans[plan.ID] = plan
	raw, _ := json.Marshal(plans)
	d.Values["spool-print-plans"] = workspaceValue{Revision: d.Values["spool-print-plans"].Revision + 1, Document: raw}
}

func (s *Server) captureSpoolPrintPlan(j *Job, t *Transfer, check *spoolCheck) error {
	d, err := s.workspace.read()
	if err != nil {
		return err
	}
	plans, err := readSpoolPrintPlans(d)
	if err != nil {
		return err
	}
	plan := spoolPrintPlan{ID: t.ID, JobID: j.ID, SliceID: j.SliceID, Printer: t.Printer, Name: t.Filename, Usage: []filamentPrintUsage{}}
	if plan.SliceID == "" {
		plan.SliceID = j.ID
	}
	for _, row := range check.Slots {
		plan.Usage = append(plan.Usage, filamentPrintUsage{row.SpoolID, row.Name, row.Grams})
	}
	putSpoolPrintPlan(d, plans, plan)
	return s.workspace.save(d)
}

func accountSpoolPrintPlan(d *workspaceData, plan spoolPrintPlan) (filamentPrintRecord, workspaceValue, error) {
	quantities := map[string]float64{}
	for _, row := range plan.Usage {
		quantities[row.SpoolID] += row.Grams
	}
	digest := workspaceDigest([]any{"sent-print", plan.ID, plan.JobID, plan.SliceID, quantities})
	return recordSpoolPrint(d, plan.ID, digest, plan.JobID, plan.SliceID, plan.Name, nil, quantities)
}

func (s *Server) accountFinishedSpoolPrints(printer string) {
	h := s.sends.history
	if h == nil {
		return
	}
	h.mu.Lock()
	finished := []Transfer{}
	for _, row := range h.list {
		if row.SpoolTracking && row.Start && row.JobEnd == "finished" && row.Running && (printer == "" || row.Printer == printer) {
			finished = append(finished, row)
		}
	}
	h.mu.Unlock()
	for _, transfer := range finished {
		s.workspace.mu.Lock()
		d, err := s.workspace.read()
		if err == nil {
			plans, readErr := readSpoolPrintPlans(d)
			err = readErr
			if err == nil {
				if plan, ok := plans[transfer.ID]; ok {
					ledger, readErr := readFilamentPrintLedger(d)
					err = readErr
					if err == nil {
						if _, recorded := ledger.Prints[plan.ID]; !recorded {
							plan.Completed = true
							_, _, err = accountSpoolPrintPlan(d, plan)
							if err != nil {
								plan.Error = err.Error()
							} else {
								plan.Error = ""
							}
							putSpoolPrintPlan(d, plans, plan)
							if saveErr := s.workspace.save(d); saveErr != nil {
								err = saveErr
							}
						}
					}
				}
			}
		}
		s.workspace.mu.Unlock()
		if err != nil {
			log.Printf("print %s spool accounting: %v", transfer.ID, err)
		}
	}
}

func (s *Server) unrecordedSpoolPrint(d *workspaceData, slice string, ledger filamentPrintLedger) (bool, error) {
	plans, err := readSpoolPrintPlans(d)
	if err != nil {
		return false, err
	}
	for _, plan := range plans {
		if plan.SliceID != slice {
			continue
		}
		if _, recorded := ledger.Prints[plan.ID]; recorded {
			continue
		}
		if plan.Completed {
			return true, nil
		}
		if h := s.sends.history; h != nil {
			h.mu.Lock()
			pending := false
			for _, transfer := range h.list {
				if transfer.ID == plan.ID && transfer.State != TransferFailed && transfer.State != TransferCancelled && transfer.JobEnd != "failed" && transfer.JobEnd != "cancelled" {
					pending = true
					break
				}
			}
			h.mu.Unlock()
			if pending {
				return true, nil
			}
		}
	}
	return false, nil
}

func (s *Server) spoolWorkflowRoutes(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/printer-sends/{id}/usage", func(w http.ResponseWriter, r *http.Request) {
		s.workspace.view(w, func(d *workspaceData) {
			plans, err := readSpoolPrintPlans(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			plan, ok := plans[r.PathValue("id")]
			if !ok {
				workspaceFailure(w, 404, "inventory_print_untracked", "This print has no saved spool assignments.", "record_manual_usage", 0)
				return
			}
			ledger, err := readFilamentPrintLedger(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			row, recorded := ledger.Prints[plan.ID]
			writeJSON(w, 200, map[string]any{"plan": plan, "recorded": recorded, "print": row, "revision": d.Values["filament-inventory"].Revision})
		})
	})
	mux.HandleFunc("POST /api/printer-sends/{id}/usage", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			ConfirmCompleted bool `json:"confirmCompleted"`
		}
		if !workspaceDecode(w, r, &in) {
			return
		}
		var transfer *Transfer
		if h := s.sends.history; h != nil {
			h.mu.Lock()
			for _, row := range h.list {
				if row.ID == r.PathValue("id") {
					copy := row
					transfer = &copy
					break
				}
			}
			h.mu.Unlock()
		}
		s.workspace.locked(w, func(d *workspaceData) {
			plans, err := readSpoolPrintPlans(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			plan, ok := plans[r.PathValue("id")]
			if !ok {
				workspaceFailure(w, 404, "inventory_print_untracked", "This print has no saved spool assignments.", "record_manual_usage", 0)
				return
			}
			ledger, err := readFilamentPrintLedger(d)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			if prior, recorded := ledger.Prints[plan.ID]; recorded {
				value := d.Values["filament-inventory"]
				writeJSON(w, 200, map[string]any{"print": prior, "revision": value.Revision, "document": value.Document})
				return
			}
			if !plan.Completed {
				if !in.ConfirmCompleted || transfer == nil || !transfer.Start || transfer.State != TransferDone || (transfer.Outcome != "printing" && transfer.Outcome != "unconfirmed") || transfer.JobEnd == "failed" || transfer.JobEnd == "cancelled" || s.spoolPrinterBusy(plan.Printer) {
					workspaceFailure(w, 409, "inventory_print_not_complete", "Confirm the print has finished before recording its full estimated usage. Record failed-print waste manually.", "confirm_print_complete", 0)
					return
				}
			}
			plan.Completed = true
			plan.Error = ""
			row, value, err := accountSpoolPrintPlan(d, plan)
			if err != nil {
				spoolUsageError(w, err)
				return
			}
			putSpoolPrintPlan(d, plans, plan)
			if err = s.workspace.save(d); err != nil {
				workspaceFailure(w, storageStatus(err), "workspace_write_failed", "Print usage could not be saved. Retry this same print.", "retry_same_operation", value.Revision)
				return
			}
			writeJSON(w, 200, map[string]any{"print": row, "revision": value.Revision, "document": value.Document})
		})
	})
}
