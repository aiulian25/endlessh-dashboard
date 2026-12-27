package api

import (
	"context"
	"net/http"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

func TestObservationOnlyAPIExposesUnknownImportTiming(t *testing.T) {
	h := newSignedInHarness(t)
	m := h.seedMachine("undated")
	ctx := context.Background()
	state, err := h.store.LoadScrapeState(ctx, m)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	err = h.store.ApplyScrape(ctx, store.ScrapeDelta{MachineID: m.ID, TargetGeneration: m.TargetGeneration, Revision: &state.Revision, At: now, Attackers: []store.AttackerDelta{{IPAddress: "192.0.2.1", Country: "Testland", Connections: 100, ImportedLifetime: true, FirstObservation: true}}})
	if err != nil {
		t.Fatal(err)
	}
	var activity attackerPageResponse
	answer := h.request(http.MethodGet, "/api/attackers", nil)
	assertStatus(t, "activity list", answer, http.StatusOK)
	answer.decode(t, &activity)
	if activity.Total != 0 {
		t.Fatal("import treated as recent activity")
	}
	var observed attackerPageResponse
	answer = h.request(http.MethodGet, "/api/attackers?basis=observed&status=unknown", nil)
	assertStatus(t, "observation list", answer, http.StatusOK)
	answer.decode(t, &observed)
	if observed.Total != 1 {
		t.Fatalf("missing observed import: %+v", observed)
	}
	row := observed.Rows[0]
	if row.LastMeasuredActivityAt != nil || !row.HasUndatedHistory || row.Status != "unknown" || !row.LastObservedAt.Equal(now) || !row.LastSeen.Equal(now) || !row.FirstObservationKnown {
		t.Fatalf("incorrect provenance: %+v", row)
	}
	var countries []countryCountResponse
	answer = h.request(http.MethodGet, "/api/attackers/countries?basis=observed", nil)
	assertStatus(t, "observation countries", answer, http.StatusOK)
	answer.decode(t, &countries)
	if len(countries) != 1 {
		t.Fatalf("observed countries: %+v", countries)
	}
}

func TestAttackersRecentActivityRanking(t *testing.T) {
	h := newSignedInHarness(t)
	m := h.seedMachine("ranking")
	ctx := context.Background()
	end := time.Date(2026, 11, 7, 12, 0, 0, 0, time.UTC)
	for i, ip := range []string{"192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4", "192.0.2.5"} {
		h.seedScrape(m.ID, end.Add(time.Duration(i-6)*time.Hour), ip, "Testland", float64(500-i), 0)
	}
	const recentIP = "2001:db8::9"
	recent := end.Add(-2 * time.Minute)
	h.seedScrape(m.ID, recent, recentIP, "Testland", 1, 0)

	// The exporter reports the old leader again, unchanged, and imports a
	// larger lifetime total. Neither is evidence of new measured growth.
	state, err := h.store.LoadScrapeState(ctx, m)
	if err != nil {
		t.Fatal(err)
	}
	err = h.store.ApplyScrape(ctx, store.ScrapeDelta{
		MachineID: m.ID, TargetGeneration: m.TargetGeneration, Revision: &state.Revision,
		At: end.Add(-time.Minute),
		Attackers: []store.AttackerDelta{
			{IPAddress: "192.0.2.1"},
			{IPAddress: "192.0.2.99", TrappedSeconds: 1000, ImportedLifetime: true, FirstObservation: true},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	top := func(sort string) []attackerResponse {
		t.Helper()
		path := "/api/attackers?window=24h&as_of=" + end.Format(time.RFC3339) + "&basis=activity&per_page=5&order=desc&sort=" + sort
		answer := h.request(http.MethodGet, path, nil)
		assertStatus(t, sort, answer, http.StatusOK)
		var page attackerPageResponse
		answer.decode(t, &page)
		if page.Total != 6 || len(page.Rows) != 5 {
			t.Fatalf("%s: expected five of six measured rows, got %+v", sort, page)
		}
		return page.Rows
	}
	cumulative := top("trapped_seconds")
	if cumulative[0].IPAddress != "192.0.2.1" || cumulative[4].TrappedSeconds != 496 {
		t.Fatalf("unexpected cumulative leaders: %+v", cumulative)
	}
	activity := top("last_activity")
	first := activity[0]
	if first.IPAddress != recentIP || first.TrappedSeconds != 1 || first.LastMeasuredActivityAt == nil || !first.LastMeasuredActivityAt.Equal(recent) {
		t.Fatalf("recent growth missing from first place: %+v", activity)
	}
	if activity[1].IPAddress != "192.0.2.5" || activity[4].IPAddress != "192.0.2.2" {
		t.Fatalf("unchanged observation displaced measured activity: %+v", activity)
	}
}
