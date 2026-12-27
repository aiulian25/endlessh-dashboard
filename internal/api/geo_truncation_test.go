package api

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

func TestGeoPointsTruncation(t *testing.T) {
	h := newSignedInHarness(t)
	a, b := h.seedMachine("first"), h.seedMachine("second")
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	place := func(ip, country string, lon float64, connections int64) store.AttackerDelta {
		latitude, longitude := at(0, lon)
		return store.AttackerDelta{IPAddress: ip, Country: country, Latitude: latitude, Longitude: longitude, Connections: connections}
	}

	// Exactly 500 places survive grouping and overflow filtering. The extra
	// address at 0.01 rounds into the first place and raises its total to 2.
	var rows []store.AttackerDelta
	for i := range 500 {
		rows = append(rows, place(fmt.Sprintf("2001:db8::%x", i+1), "A", float64(i)/5, int64(i+1)))
	}
	rows = append(rows, place("192.0.2.1", "A", 0.01, 1),
		place("192.0.2.2", "A", -1, math.MaxInt64), place("192.0.2.3", "A", -1, 1))
	if err := h.store.ApplyScrape(context.Background(), store.ScrapeDelta{MachineID: a.ID, At: start, Attackers: rows}); err != nil {
		t.Fatal(err)
	}
	// A different country at the same coordinate is a separate place.
	if err := h.store.ApplyScrape(context.Background(), store.ScrapeDelta{
		MachineID: b.ID, At: start.Add(time.Minute),
		Attackers: []store.AttackerDelta{place("192.0.2.4", "B", 0, 501)},
	}); err != nil {
		t.Fatal(err)
	}

	const afterBoth = "as_of=2026-01-01T00:02:00Z"
	for _, tc := range []struct {
		name, filter, truncated string
		wantRows                int
		busiest                 int64
	}{
		{"exactly 500", afterBoth + fmt.Sprintf("&machines=%d", a.ID), "false", 500, 500},
		{"before extra place", "as_of=2026-01-01T00:01:00Z", "false", 500, 500},
		{"501 places", afterBoth, "true", 500, 501},
		{"none selected", afterBoth + "&machines=0", "false", 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := h.request(http.MethodGet, "/api/geo/points?"+tc.filter, nil)
			assertStatus(t, tc.name, r, http.StatusOK)
			var points []geoPointResponse
			r.decode(t, &points)
			if points == nil || len(points) != tc.wantRows || (len(points) > 0 && points[0].Connections != tc.busiest) {
				t.Fatalf("expected an array of %d places with busiest total %d, got %d places", tc.wantRows, tc.busiest, len(points))
			}
			if got := r.header.Get("X-Geo-Places-Truncated"); got != tc.truncated {
				t.Fatalf("X-Geo-Places-Truncated = %q, want %q", got, tc.truncated)
			}
		})
	}
}
