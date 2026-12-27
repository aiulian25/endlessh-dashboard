package api

import (
	"fmt"
	"net/http"
	"reflect"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

func TestCompactHeadlineMatchesChart(t *testing.T) {
	h := newSignedInHarness(t)
	a, b := h.seedMachine("enabled"), h.seedMachine("history")
	start := time.Date(2026, 3, 4, 12, 2, 0, 0, time.UTC)
	end := start.Add(6 * time.Minute)
	// Two clipped display buckets, one quiet machine and some out-of-range
	// history on both sides. The end sample covers the final minute but
	// contributes no deltas to the half-open interval.
	h.seedScrape(a.ID, start.Add(-time.Minute), "192.0.2.1", "", 99, 99)
	h.seedScrape(a.ID, start, "192.0.2.1", "", 0.1, 100)
	h.seedScrape(a.ID, end.Add(-time.Minute), "192.0.2.1", "", 0.2, 150)
	for _, machine := range []store.Machine{a, b} {
		if err := h.store.ApplyScrape(t.Context(), store.ScrapeDelta{
			MachineID: machine.ID, TargetGeneration: machine.TargetGeneration, At: end,
			Opens: 999, BytesSent: 999, TrappedSeconds: 999,
			Coverage: &store.ScrapeCoverage{From: &start, Complete: true},
		}); err != nil {
			t.Fatal(err)
		}
	}
	b.Enabled = false
	if err := h.store.UpdateMachine(t.Context(), b); err != nil {
		t.Fatal(err)
	}
	scope := fmt.Sprintf("&machines=%d,%d", a.ID, b.ID)
	bounds := "?window=24h&from=2026-03-04T12:01:30Z&to=2026-03-04T12:07:30Z"
	check := func(query string, count int, opens, bytes float64, incomplete, uncertain, comparable bool) {
		t.Helper()
		var summary struct {
			From, To     time.Time
			MachineCount int `json:"machine_count"`
			Headline     map[string]any
		}
		var chart timeSeriesResponse
		for endpoint, target := range map[string]any{"overview": &summary, "timeseries": &chart} {
			path := "/api/" + endpoint + query
			if endpoint == "overview" {
				path += "&compact=1&headline=1"
			}
			answer := h.request(http.MethodGet, path, nil)
			assertStatus(t, path, answer, http.StatusOK)
			answer.decode(t, target)
		}
		if !summary.From.Equal(chart.From) || !summary.To.Equal(chart.To) || summary.MachineCount != count || len(chart.Series) != count {
			t.Fatalf("%s: mismatched bounds or scope, summary %+v, chart %s to %s (%d machines)", query, summary, chart.From, chart.To, len(chart.Series))
		}
		ids := make([]any, 0, count)
		var gotOpens, gotBytes, seconds float64
		for _, series := range chart.Series {
			ids = append(ids, float64(series.MachineID))
			for _, point := range series.Points {
				gotOpens += float64(point.Opens)
				gotBytes += float64(point.BytesSent)
				seconds += point.TrappedSeconds
			}
		}
		want := map[string]any{"machine_ids": ids, "opens": opens, "bytes_sent": bytes, "trapped_seconds": seconds,
			"incomplete": incomplete, "uncertain": uncertain, "comparable": comparable}
		if gotOpens != opens || gotBytes != bytes || !reflect.DeepEqual(summary.Headline, want) {
			t.Fatalf("%s: got %v, want %v, chart opens %g bytes %g", query, summary.Headline, want, gotOpens, gotBytes)
		}
	}
	check(bounds+scope, 2, 6, 250, false, false, true)
	check(bounds, 1, 6, 250, false, false, true)
	check(bounds+fmt.Sprintf("&machines=%d", b.ID), 1, 0, 0, false, false, true)
	check(bounds+"&machines=0", 0, 0, 0, true, false, false)
	check("?window=7d&as_of=2026-03-04T12:07:30Z"+scope, 2, 9, 349, true, false, false)
	check("?from=2026-03-04T12:02:00Z&to=2026-03-04T12:02:00Z", 1, 0, 0, true, false, false)

	// A recovery marker must suppress comparison even if every second is covered.
	if _, err := h.store.DB().Exec("UPDATE scrape_coverage SET uncertain_from=?, uncertain_to=? WHERE machine_id=? AND bucket=?", start.Unix(), end.Unix(), a.ID, start.Unix()); err != nil {
		t.Fatal(err)
	}
	check(bounds+scope, 2, 6, 250, false, true, false)
	if _, err := h.store.DB().Exec("UPDATE scrape_coverage SET covered_seconds=0 WHERE machine_id=? AND bucket=?", b.ID, start.Unix()); err != nil {
		t.Fatal(err)
	}
	check(bounds+scope, 2, 6, 250, true, true, false)

	for _, option := range []string{"", "&compact=1", "&headline=1", "&compact=1&headline=0"} {
		answer := h.request(http.MethodGet, "/api/overview"+bounds+option, nil)
		assertStatus(t, "default response", answer, http.StatusOK)
		var fields map[string]any
		answer.decode(t, &fields)
		if _, present := fields["headline"]; present {
			t.Fatalf("unexpected headline for %q", option)
		}
	}
}
