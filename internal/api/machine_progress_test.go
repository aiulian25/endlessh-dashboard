package api

import (
	"net/http"
	"testing"
	"time"

	"endlessh-dashboard/internal/scrape"
	"endlessh-dashboard/internal/store"
)

func TestMachineCollectionProgress(t *testing.T) {
	h := newSignedInHarness(t)
	m := h.seedMachine("onboarding")
	ctx := t.Context()
	start := time.Now().UTC().Truncate(time.Minute).Add(-2 * time.Minute)
	at := func(second int) time.Time { return start.Add(time.Duration(second) * time.Second) }
	check := func(label string, baseline, sampled, imported, growth bool) {
		t.Helper()
		r := h.request(http.MethodGet, "/api/machines", nil)
		assertStatus(t, label, r, http.StatusOK)
		var rows []struct {
			Collection map[string]bool `json:"collection"`
		}
		r.decode(t, &rows)
		if len(rows) != 1 {
			t.Fatalf("%s: got %d machines", label, len(rows))
		}
		for field, want := range map[string]bool{
			"baseline": baseline, "sampled": sampled, "undated_ips": imported, "measured_growth": growth,
		} {
			if got, ok := rows[0].Collection[field]; !ok || got != want {
				t.Fatalf("%s: want %s=%t, got %+v", label, field, want, rows[0].Collection)
			}
		}
	}
	observe := func(second int, delta store.ScrapeDelta) {
		t.Helper()
		state, err := h.store.LoadScrapeState(ctx, m)
		if err != nil {
			t.Fatal(err)
		}
		delta.MachineID, delta.TargetGeneration = m.ID, m.TargetGeneration
		delta.Revision, delta.At = &state.Revision, at(second)
		if err = h.store.ApplyScrape(ctx, delta); err != nil {
			t.Fatal(err)
		}
		if err = h.store.RecordScrapeSuccess(ctx, m.ID, delta.At, m.TargetGeneration); err != nil {
			t.Fatal(err)
		}
	}
	bytes := func(reading float64, change int64) store.ScrapeDelta {
		return store.ScrapeDelta{
			CounterStates: map[string]float64{scrape.TotalSeriesKey(scrape.MetricSentBytesTotal, "22"): reading},
			BytesSent:     change, Ports: []store.PortDelta{{Port: "22", BytesSent: change}},
		}
	}

	check("saved", false, false, false, false)
	observe(-60, store.ScrapeDelta{Ports: []store.PortDelta{}})
	check("valid scrape without supported counters", false, false, false, false)
	observe(-45, bytes(0, 0))
	check("zero is a baseline", true, true, false, false)
	observe(-30, store.ScrapeDelta{Ports: []store.PortDelta{}})
	check("missing samples retain baseline", true, false, false, false)

	const ip = "192.0.2.40"
	client := scrape.RawClientSeriesKey(scrape.MetricClientOpenCount, ip, "22")
	observe(-15, store.ScrapeDelta{
		CounterStates: map[string]float64{client: 80},
		Attackers:     []store.AttackerDelta{{IPAddress: ip, Connections: 80, ImportedLifetime: true, FirstObservation: true}},
	})
	check("undated import", true, true, true, false)
	observe(0, store.ScrapeDelta{
		CounterStates: map[string]float64{client: 81},
		Attackers:     []store.AttackerDelta{{IPAddress: ip, Connections: 1, Active: true}},
	})
	check("client growth outside recent activity", true, true, false, true)
	observe(5, bytes(3, 3))
	if err := h.store.RecordScrapeFailure(ctx, m.ID, at(10), "timeout"); err != nil {
		t.Fatal(err)
	}
	check("failed attempt retains last success", true, true, false, true)

	// Fix the edit inside the same rollup minute as both endpoints' readings.
	m.MetricsPath = "/replacement"
	if err := h.store.UpdateMachine(ctx, m); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.DB().Exec("UPDATE machines SET target_changed_at_ns=? WHERE id=?", at(15).UnixNano(), m.ID); err != nil {
		t.Fatal(err)
	}
	m.TargetGeneration++
	check("target changed", false, false, false, false)
	observe(20, bytes(400, 0))
	check("new target baseline excludes old history", true, true, false, false)
	observe(35, bytes(405, 5))
	check("bytes alone prove growth on new target", true, true, false, true)
}
