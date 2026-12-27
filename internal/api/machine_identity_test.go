package api

import (
	"net/http"
	"reflect"
	"testing"
	"time"
)

func TestMachineIdentityWithoutHistory(t *testing.T) {
	h := newSignedInHarness(t)
	ctx := t.Context()
	const identity = "/api/machines?view=identity"
	read := func(path string) []map[string]any {
		t.Helper()
		answer := h.request(http.MethodGet, path, nil)
		assertStatus(t, path, answer, http.StatusOK)
		var rows []map[string]any
		answer.decode(t, &rows)
		return rows
	}
	if rows := read(identity); rows == nil || len(rows) != 0 {
		t.Fatalf("empty identity list should be [], got %#v", rows)
	}

	a, b := h.seedMachine("alpha"), h.seedMachine("beta")
	h.seedScrape(a.ID, time.Now().UTC(), "192.0.2.1", "France", 20, 100)
	b.Enabled, b.MetricsPath = false, "/replacement"
	if err := h.store.UpdateMachine(ctx, b); err != nil {
		t.Fatal(err)
	}
	if err := h.store.SetMachineOrder(ctx, []int64{b.ID, a.ID}); err != nil {
		t.Fatal(err)
	}
	want := read("/api/machines")
	if len(want) != 2 || want[0]["name"] != b.Name || want[0]["status"] != statusDisabled ||
		want[0]["target_changed_at"] == nil || want[1]["name"] != a.Name {
		t.Fatalf("unexpected machine order or disabled history: %v", want)
	}
	for _, row := range want {
		for _, key := range []string{"trapped_now", "activity", "activity_coverage", "collection"} {
			if row[key] == nil {
				t.Fatalf("default machine list missing %s", key)
			}
			delete(row, key)
		}
	}
	if got := read(identity); !reflect.DeepEqual(got, want) {
		t.Fatalf("identity list = %v, want %v", got, want)
	}

	// Make each sidebar query unavailable in this temporary database. Selection
	// must still work even if the full list cannot be assembled.
	for _, table := range []string{"counter_states", "attackers", "machine_rollups", "scrape_coverage"} {
		if _, err := h.store.DB().ExecContext(ctx, "ALTER TABLE "+table+" RENAME TO unavailable_"+table); err != nil {
			t.Fatal(err)
		}
	}
	// Force a cold registry read so a warm identity cannot hide a history dependency.
	if err := h.store.SetMachineOrder(ctx, []int64{b.ID, a.ID}); err != nil {
		t.Fatal(err)
	}
	if got := read(identity); !reflect.DeepEqual(got, want) {
		t.Fatalf("identity changed without history: %v, want %v", got, want)
	}
}
