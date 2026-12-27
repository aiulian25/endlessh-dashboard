package api

import (
	"fmt"
	"maps"
	"net/http"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

func TestOverviewGeographyCoverage(t *testing.T) {
	h := newSignedInHarness(t)
	a, b := h.seedMachine("alpha"), h.seedMachine("beta")
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	end := start.Add(time.Hour)
	h.seedScrape(a.ID, start.Add(-time.Minute), "192.0.2.10", "Older", 1, 0)
	zeroLat, zeroLon := at(0, 0)
	lat, otherLon := at(48.8, 2.3)
	// .1 has two different countries and places. .2 has a country on
	// one machine and only coordinates on the other. .3 has neither.
	for _, delta := range []store.ScrapeDelta{
		{MachineID: a.ID, At: start, Attackers: []store.AttackerDelta{
			{IPAddress: "192.0.2.1", Connections: 1, CountryCode: "de", Latitude: zeroLat, Longitude: zeroLon},
			{IPAddress: "192.0.2.2", Connections: 1, Country: "Name only"},
			{IPAddress: "192.0.2.3", Connections: 1, Country: "  ", CountryCode: "???", Latitude: lat},
			{IPAddress: "192.0.2.4", Connections: 1, Country: "Name only"},
			{IPAddress: "192.0.2.5", Country: "Observed only", Latitude: lat, Longitude: otherLon},
		}},
		{MachineID: b.ID, At: end.Add(-time.Minute), Attackers: []store.AttackerDelta{
			{IPAddress: "192.0.2.1", Connections: 1, CountryCode: "FR", Latitude: lat, Longitude: otherLon},
			{IPAddress: "192.0.2.2", Connections: 1, Latitude: lat, Longitude: otherLon},
		}},
	} {
		if err := h.store.ApplyScrape(t.Context(), delta); err != nil {
			t.Fatal(err)
		}
	}
	h.seedScrape(b.ID, end, "192.0.2.11", "Later", 1, 0)

	for _, tc := range []struct {
		machines                      string
		ips, rows                     int64
		countryIPs, countryRows       int64
		coordinateIPs, coordinateRows int64
	}{
		{fmt.Sprintf("%d,%d", a.ID, b.ID), 4, 6, 3, 4, 2, 3},
		{fmt.Sprint(a.ID), 4, 4, 3, 3, 1, 1},
		{fmt.Sprint(b.ID), 2, 2, 1, 1, 2, 2},
		{"0", 0, 0, 0, 0, 0, 0},
	} {
		query := fmt.Sprintf("?machines=%s&from=%s&to=%s", tc.machines, start.Format(time.RFC3339), end.Format(time.RFC3339))
		answer := h.request(http.MethodGet, "/api/overview"+query, nil)
		assertStatus(t, query, answer, http.StatusOK)
		var got struct {
			IPs       int64            `json:"unique_attackers"`
			Geography map[string]int64 `json:"geography"`
		}
		answer.decode(t, &got)
		want := map[string]int64{
			"rows":            tc.rows,
			"country_ips":     tc.countryIPs,
			"country_rows":    tc.countryRows,
			"coordinate_ips":  tc.coordinateIPs,
			"coordinate_rows": tc.coordinateRows,
		}
		if got.IPs != tc.ips || !maps.Equal(got.Geography, want) {
			t.Errorf("machines %s: got %d distinct IPs, %v, want %d distinct IPs, %v", tc.machines, got.IPs, got.Geography, tc.ips, want)
		}
	}
}
