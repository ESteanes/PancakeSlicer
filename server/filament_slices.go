package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type filamentEstimate struct {
	Slot  int     `json:"slot"`
	Grams float64 `json:"grams"`
}

type filamentSlice struct {
	Requirements []printSpoolRequirement `json:"requirements,omitempty"`
	ID           string                  `json:"id"`
	Usage        []filamentEstimate      `json:"usage"`
}

var errInvalidFilamentSlice = errors.New("A completed plate slice with valid filament weight estimates is required.")

func filamentSliceFromView(view JobView) (*filamentSlice, error) {
	if view.State != StateDone || view.Request.Calib != "" {
		return nil, errInvalidFilamentSlice
	}
	var record struct {
		Statistics struct {
			Extruders []struct {
				Slot  *int     `json:"extruder_id"`
				Grams *float64 `json:"used_filament_g"`
			} `json:"per_extruder"`
		} `json:"statistics"`
	}
	if json.Unmarshal(view.Slice, &record) != nil || len(record.Statistics.Extruders) == 0 || len(record.Statistics.Extruders) > 256 {
		return nil, errInvalidFilamentSlice
	}
	id := view.SliceID
	if id == "" {
		id = view.ID
	}
	if !workspaceID(id) {
		return nil, errInvalidFilamentSlice
	}
	slice := &filamentSlice{Requirements: view.Request.SpoolRequirements, ID: id, Usage: []filamentEstimate{}}
	seen := map[int]bool{}
	for _, row := range record.Statistics.Extruders {
		if row.Slot == nil || row.Grams == nil || *row.Slot < 0 || *row.Slot > 255 || seen[*row.Slot] || math.IsNaN(*row.Grams) || math.IsInf(*row.Grams, 0) || *row.Grams < 0 || *row.Grams > 1000000 {
			return nil, errInvalidFilamentSlice
		}
		seen[*row.Slot] = true
		if *row.Grams > 0 {
			slice.Usage = append(slice.Usage, filamentEstimate{*row.Slot, *row.Grams})
		}
	}
	if len(slice.Usage) == 0 {
		return nil, errInvalidFilamentSlice
	}
	return slice, nil
}

func keepFilamentSlice(root, job string, slice *filamentSlice) error {
	if !workspaceID(job) || !workspaceID(slice.ID) {
		return errors.New("Invalid slice identity.")
	}
	raw, err := json.Marshal(slice)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(root, 0700); err != nil {
		return err
	}
	for id := range map[string]bool{job: true, slice.ID: true} {
		path := filepath.Join(root, id+".json")
		prior, err := os.ReadFile(path)
		if err == nil && bytes.Equal(prior, raw) {
			continue
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if err := atomicJobFile(path, raw); err != nil {
			return err
		}
	}
	return syncWorkspaceDirectory(root)
}

func readFilamentSlice(root, id string) (*filamentSlice, error) {
	if !workspaceID(id) {
		return nil, os.ErrNotExist
	}
	raw, err := os.ReadFile(filepath.Join(root, id+".json"))
	if err != nil {
		return nil, err
	}
	var slice filamentSlice
	if json.Unmarshal(raw, &slice) != nil || !workspaceID(slice.ID) || len(slice.Usage) == 0 || len(slice.Usage) > 256 {
		return nil, errors.New("Saved filament estimates could not be read.")
	}
	seen := map[int]bool{}
	for _, row := range slice.Usage {
		if row.Slot < 0 || row.Slot > 255 || seen[row.Slot] || math.IsNaN(row.Grams) || math.IsInf(row.Grams, 0) || row.Grams <= 0 || row.Grams > 1000000 {
			return nil, errors.New("Saved filament estimates are invalid.")
		}
		seen[row.Slot] = true
	}
	return &slice, nil
}

func (m *JobManager) keepFilamentSlice(j *Job) error {
	if !m.keepSlices.Load() {
		return nil
	}
	slice, err := filamentSliceFromView(j.View())
	if err != nil {
		return nil
	}
	return keepFilamentSlice(filepath.Join(m.cfg.DataDir, "workspace", "filament-slices"), j.ID, slice)
}

const filamentSliceRetention = 30 * 24 * time.Hour
const filamentSliceKeep = 500

func (m *JobManager) pruneFilamentSlices(now time.Time) {
	refs := m.sliceRefs.Load()
	if refs == nil {
		return
	}
	keep, err := (*refs)()
	if err != nil {
		log.Printf("filament estimates: %v", err)
		return
	}
	m.mu.Lock()
	for id, j := range m.jobs {
		keep[id] = true
		if j.SliceID != "" {
			keep[j.SliceID] = true
		}
	}
	m.mu.Unlock()
	root := filepath.Join(m.cfg.DataDir, "workspace", "filament-slices")
	entries, err := os.ReadDir(root)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			log.Printf("filament estimates: %v", err)
		}
		return
	}
	type candidate struct {
		name string
		at   time.Time
	}
	candidates := []candidate{}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".json") || keep[strings.TrimSuffix(name, ".json")] {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		candidates = append(candidates, candidate{name, info.ModTime()})
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].at.After(candidates[j].at) })
	removed := 0
	for i, c := range candidates {
		if i < filamentSliceKeep && now.Sub(c.at) < filamentSliceRetention {
			continue
		}
		if err := os.Remove(filepath.Join(root, c.name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			log.Printf("filament estimates: %v", err)
			continue
		}
		removed++
	}
	if removed > 0 {
		if err := syncWorkspaceDirectory(root); err != nil {
			log.Printf("filament estimates: %v", err)
		}
	}
}

func (s *Server) filamentSliceReferences() (map[string]bool, error) {
	s.workspace.mu.Lock()
	defer s.workspace.mu.Unlock()
	d, err := s.workspace.read()
	if err != nil {
		return nil, err
	}
	plans, err := readSpoolPrintPlans(d)
	if err != nil {
		return nil, err
	}
	ledger, err := readFilamentPrintLedger(d)
	if err != nil {
		return nil, err
	}
	keep := map[string]bool{}
	for _, plan := range plans {
		keep[plan.JobID], keep[plan.SliceID] = true, true
	}
	for _, row := range ledger.Prints {
		keep[row.JobID] = true
		if row.SliceID != "" {
			keep[row.SliceID] = true
		}
	}
	return keep, nil
}

func (s *Server) filamentSlice(d *workspaceData, id string, persist bool) (*filamentSlice, error) {
	root := filepath.Join(s.workspace.root, "filament-slices")
	if slice, err := readFilamentSlice(root, id); !errors.Is(err, os.ErrNotExist) {
		return slice, err
	}
	remember := func(slice *filamentSlice) (*filamentSlice, error) {
		if !persist {
			return slice, nil
		}
		return slice, keepFilamentSlice(root, id, slice)
	}
	if job := s.jobs.Get(id); job != nil {
		slice, err := filamentSliceFromView(job.View())
		if err != nil {
			return nil, err
		}
		return remember(slice)
	}
	for project, p := range d.Projects {
		for _, version := range p.history().Versions {
			kept := version.Slice
			if kept == nil || kept.Job != id && kept.SourceJob != id {
				continue
			}
			dir := filepath.Join(s.workspace.versionDir(project), "slices", kept.Key)
			raw, err := os.ReadFile(filepath.Join(dir, "record.json"))
			if err != nil {
				return nil, err
			}
			request, err := os.ReadFile(filepath.Join(dir, "request.json"))
			if err != nil {
				return nil, err
			}
			view := JobView{ID: kept.Job, SliceID: kept.SourceJob, State: StateDone, Slice: raw}
			if err := json.Unmarshal(request, &view.Request); err != nil {
				return nil, err
			}
			slice, err := filamentSliceFromView(view)
			if err != nil {
				return nil, err
			}
			return remember(slice)
		}
	}
	return nil, os.ErrNotExist
}
