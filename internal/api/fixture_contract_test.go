package api

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"endlessh-dashboard/internal/store"
)

const (
	apiShapesFile      = "api-shapes.json"
	updateAPIShapesEnv = "UPDATE_API_SHAPES"
)

// The browser suite runs against a hand-written fake of this API. It once
// served a chart with "name" where the API sends "machine_name", and nothing
// noticed. The field names of every response the fake imitates are therefore
// written to a file the suite checks its own responses against.
func TestBrowserFixtureFieldNamesMatchTheAPI(t *testing.T) {
	responses := map[string][]any{
		"/api/session":             {sessionResponse{}},
		"/api/login":               {sessionResponse{}},
		"/api/machines":            {machineResponse{}, machineIdentityResponse{}},
		"/api/machines/test":       {probeResponse{}},
		"/api/settings":            {settingsResponse{}},
		"/api/overview":            {overviewResponse{}},
		"/api/timeseries":          {chartResponse{}},
		"/api/attackers":           {attackerPageResponse{}},
		"/api/attackers/countries": {countryCountResponse{}},
		"/api/ports":               {store.PortSummaryResponse{}},
		"/api/review":              {reviewResponse{}},
		"/api/geo/points":          {geoPointResponse{}},
		"/api/geo/countries":       {geoCountryResponse{}},
		"/api/backups":             {backupResponse{}},
		"/api/backups/previous":    {backupResponse{}},
	}
	// A port-scoped chart point is marshalled by hand with one extra field.
	extra := map[string][]string{"/api/timeseries": {"available"}}

	shapes := map[string][]string{}
	for path, values := range responses {
		names := map[string]bool{}
		for _, value := range values {
			collectJSONFields(reflect.TypeOf(value), names, map[reflect.Type]bool{})
		}
		for _, name := range extra[path] {
			names[name] = true
		}
		for name := range names {
			shapes[path] = append(shapes[path], name)
		}
		slices.Sort(shapes[path])
	}
	want, err := json.MarshalIndent(shapes, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	want = append(want, '\n')

	file := filepath.Join("..", "..", "e2e", apiShapesFile)
	if os.Getenv(updateAPIShapesEnv) != "" {
		if err := os.WriteFile(file, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(file)
	if err != nil || string(got) != string(want) {
		t.Fatalf("e2e/%s does not describe the API's responses (%v). Run: %s=1 go test ./internal/api -run %s",
			apiShapesFile, err, updateAPIShapesEnv, t.Name())
	}
}

func collectJSONFields(kind reflect.Type, names map[string]bool, seen map[reflect.Type]bool) {
	for kind.Kind() == reflect.Pointer || kind.Kind() == reflect.Slice || kind.Kind() == reflect.Array || kind.Kind() == reflect.Map {
		kind = kind.Elem()
	}
	if kind.Kind() != reflect.Struct || seen[kind] {
		return
	}
	seen[kind] = true
	for index := range kind.NumField() {
		field := kind.Field(index)
		tag := strings.Split(field.Tag.Get("json"), ",")[0]
		// An embedded unexported type still contributes its exported fields.
		if tag == "-" || (!field.IsExported() && !field.Anonymous) {
			continue
		}
		if tag == "" && !field.Anonymous {
			tag = field.Name
		}
		if tag != "" {
			names[tag] = true
		}
		collectJSONFields(field.Type, names, seen)
	}
}
