package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf16"
)

type spoolFilament struct {
	Brand           string   `json:"brand"`
	Material        string   `json:"material"`
	Colour          string   `json:"colour"`
	ColourName      string   `json:"colourName"`
	ProfileID       string   `json:"profileId,omitempty"`
	DiameterMM      *float64 `json:"diameterMm,omitempty"`
	DensityGramsCM3 *float64 `json:"densityGramsCm3,omitempty"`
}

type filamentSpool struct {
	ID             string         `json:"id"`
	Name           string         `json:"name"`
	CapacityGrams  *float64       `json:"capacityGrams"`
	RemainingGrams *float64       `json:"remainingGrams"`
	Location       *string        `json:"location"`
	Filament       *spoolFilament `json:"filament,omitempty"`
}

func inventoryType(t reflect.Type) string {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.String:
		return "a string"
	case reflect.Float64:
		return "a number"
	case reflect.Slice:
		return "a list"
	default:
		return "an object"
	}
}

var inventoryColour = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

type filamentInventory struct {
	Spools []filamentSpool `json:"spools"`
}

func spoolReferenceID(id string) bool {
	return id != "" && len(id) <= 200 && strings.Trim(id, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-:") == "" && id != "." && id != ".."
}

func inventorySpace(r rune) bool {
	return r == '\uFEFF' || r != '\u0085' && unicode.IsSpace(r)
}

func inventoryText(value string, required bool, limit int) bool {
	return (!required || strings.TrimFunc(value, inventorySpace) != "") && len(utf16.Encode([]rune(value))) <= limit
}

func filamentInventoryDocument(raw json.RawMessage) (json.RawMessage, error) {
	var doc filamentInventory
	if err := json.Unmarshal(raw, &doc); err != nil {
		var typed *json.UnmarshalTypeError
		if errors.As(err, &typed) && typed.Field != "" {
			return nil, fmt.Errorf("Inventory field %s must be %s.", typed.Field, inventoryType(typed.Type))
		}
		return nil, errors.New("Inventory must be a JSON object with a spools list.")
	}
	if doc.Spools == nil {
		return nil, errors.New("Inventory must contain a spools list.")
	}
	if len(doc.Spools) > 10000 {
		return nil, errors.New("Inventory can hold up to 10,000 spools.")
	}
	ids := make(map[string]bool, len(doc.Spools))
	for _, spool := range doc.Spools {
		if !workspaceID(spool.ID) || ids[spool.ID] || !inventoryText(spool.Name, true, 100) {
			return nil, errors.New("Each spool must have a unique, valid ID and a name of up to 100 characters.")
		}
		ids[spool.ID] = true
		if spool.Location == nil || !inventoryText(*spool.Location, false, 200) {
			return nil, errors.New("Provide a location of up to 200 characters.")
		}
		if spool.CapacityGrams == nil || spool.RemainingGrams == nil {
			return nil, errors.New("Spool capacity and remaining weight are required.")
		}
		capacity, remaining := *spool.CapacityGrams, *spool.RemainingGrams
		if math.IsNaN(capacity) || math.IsInf(capacity, 0) || math.IsNaN(remaining) || math.IsInf(remaining, 0) || capacity <= 0 || capacity > 1000000 || remaining < 0 || remaining > capacity {
			return nil, errors.New("Capacity must be greater than zero and no more than 1,000,000 g, and remaining weight must be between zero and capacity.")
		}
		f := spool.Filament
		if f == nil {
			continue
		}
		if !inventoryText(f.Material, true, 100) || !inventoryText(f.ColourName, true, 100) || !inventoryText(f.Brand, false, 100) || !inventoryColour.MatchString(f.Colour) || f.ProfileID != "" && !spoolReferenceID(f.ProfileID) {
			return nil, errors.New("Attached filament needs a material, colour name, valid HEX colour and optional valid profile ID.")
		}
		if diameter := f.DiameterMM; diameter != nil && (math.IsNaN(*diameter) || math.IsInf(*diameter, 0) || *diameter <= 0 || *diameter > 10) {
			return nil, errors.New("Diameter must be greater than zero and no more than 10 mm.")
		}
		if density := f.DensityGramsCM3; density != nil && (math.IsNaN(*density) || math.IsInf(*density, 0) || *density <= 0 || *density > 30) {
			return nil, errors.New("Density must be greater than zero and no more than 30 g/cm³.")
		}
	}
	return json.Marshal(doc)
}
