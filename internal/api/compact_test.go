package api

import (
	"fmt"
	"net/http"
	"reflect"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

func TestCompactDashboardMatchesFullResponses(t *testing.T) {
	h := newSignedInHarness(t)
	a, b := h.seedMachine("alpha"), h.seedMachine("beta")
	end := time.Date(2024, 10, 27, 1, 31, 0, 0, time.UTC)
	start := end.Add(-24 * time.Hour)
	h.seedScrape(a.ID, start, "192.0.2.1", "Germany", 300, 25)
	h.seedScrape(a.ID, start.Add(time.Hour), "2001:db8::1", "", 20, 5)
	h.seedScrape(a.ID, start.Add(2*time.Hour), "192.0.2.2", "", 15, 1)
	h.seedScrape(b.ID, start.Add(3*time.Hour), "192.0.2.1", "France", 10, 2)
	h.seedScrape(b.ID, start.Add(4*time.Hour), "2001:db8::1", "", 5, 3)
	h.seedScrape(b.ID, end.Add(-time.Minute), "2001:db8::2", "France", 1, 4)
	// A lifetime import inside the range has no measured activity date.
	state, err := h.store.LoadScrapeState(t.Context(), a)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.store.ApplyScrape(t.Context(), store.ScrapeDelta{
		MachineID: a.ID, At: end.Add(-time.Minute), Revision: &state.Revision,
		Attackers: []store.AttackerDelta{{IPAddress: "192.0.2.3", TrappedSeconds: 900, ImportedLifetime: true, FirstObservation: true}},
	}); err != nil {
		t.Fatal(err)
	}
	// Latest activity is unwindowed. This row must stay off the leaderboard.
	h.seedScrape(b.ID, end, "192.0.2.4", "Germany", 999, 100)

	read := func(path string) map[string]any {
		t.Helper()
		answer := h.request(http.MethodGet, path, nil)
		assertStatus(t, path, answer, http.StatusOK)
		var fields map[string]any
		answer.decode(t, &fields)
		if fields["from"] != start.Format(time.RFC3339) || fields["to"] != end.Format(time.RFC3339) {
			t.Fatalf("%s: unexpected bounds %v to %v", path, fields["from"], fields["to"])
		}
		activity, ok := fields["activity"].(map[string]any)
		if !ok || activity["evaluated_at"] == nil {
			t.Fatalf("%s: missing activity metadata", path)
		}
		delete(activity, "evaluated_at") // Per-request wall clock.
		return fields
	}
	compare := func(path, option string, omitted ...string) (map[string]any, map[string]any) {
		t.Helper()
		full, compact := read(path), read(path+option)
		original := make(map[string]any)
		for _, key := range omitted {
			if full[key] == nil {
				t.Fatalf("%s: missing default field %s", path, key)
			}
			original[key] = full[key]
			delete(full, key)
			if _, exists := compact[key]; exists {
				t.Errorf("%s%s still includes %s", path, option, key)
				delete(compact, key)
			}
		}
		if !reflect.DeepEqual(full, compact) {
			t.Fatalf("%s%s: got %v, want %v", path, option, compact, full)
		}
		return compact, original
	}

	for _, machines := range []string{fmt.Sprintf("%d,%d", a.ID, b.ID), "0"} {
		query := "?machines=" + machines + "&window=24h&as_of=" + end.Add(-30*time.Second).Format(time.RFC3339)
		overview, omitted := compare("/api/overview"+query, "&compact=1",
			"attackers_trapped", "attackers_trapped_delta", "time_wasted_delta_seconds", "bytes_sent_delta")
		geo, _ := overview["geography"].(map[string]any)
		if machines != "0" {
			latest, _ := overview["latest_attacker"].(map[string]any)
			if geo["rows"] != 6.0 || overview["unique_attackers"] != 4.0 ||
				latest["ip"] != "192.0.2.4" ||
				omitted["attackers_trapped"] != 6.0 || omitted["attackers_trapped_delta"] != 5.0 ||
				omitted["time_wasted_delta_seconds"] != 351.0 || overview["time_wasted_seconds"] != 1350.0 ||
				omitted["bytes_sent_delta"] != 40.0 || overview["bytes_sent"] != 140.0 {
				t.Fatalf("unexpected summary: %v, full fields %v", overview, omitted)
			}
		} else if geo["rows"] != 0.0 || overview["unique_attackers"] != 0.0 || overview["latest_attacker"] != nil {
			t.Fatalf("empty selection widened: %v", overview)
		}
		for sort, first := range map[string]string{"trapped_seconds": "192.0.2.1", "last_activity": "2001:db8::2"} {
			page, counts := compare("/api/attackers"+query+"&per_page=5&order=desc&sort="+sort, "&counts=0", "total", "distinct_ips")
			if counts["total"] != geo["rows"] || counts["distinct_ips"] != overview["unique_attackers"] {
				t.Fatalf("%s: summary and full counts disagree: %v, %v", sort, overview, counts)
			}
			rows, ok := page["rows"].([]any)
			if !ok {
				t.Fatalf("%s: expected a row array", sort)
			}
			if machines == "0" {
				if len(rows) != 0 {
					t.Fatalf("empty selection returned rows: %v", rows)
				}
			} else if len(rows) != 5 || rows[0].(map[string]any)["ip"] != first {
				t.Fatalf("%s: unexpected top five %v", sort, rows)
			}
		}
	}
}
