package api

import (
	"context"
	"math"
	"net/http"
	"slices"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

func TestGeographyAggregateOverflow(t *testing.T) {
	for _, tc := range []struct {
		name        string
		connections int64
		seconds     float64
	}{
		{"connections", math.MaxInt64, 1},
		{"seconds", 2, math.MaxFloat64},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newSignedInHarness(t)
			m := h.seedMachine("geography")
			berlinLat, berlinLon := at(52.5, 13.4)
			tokyoLat, tokyoLon := at(35.7, 139.7)
			// Each retained row fits the storage type. Only the Berlin group
			// overflows, and only when the two addresses are added together.
			err := h.store.ApplyScrape(context.Background(), store.ScrapeDelta{
				MachineID: m.ID, At: time.Now().UTC().Add(-time.Minute),
				Attackers: []store.AttackerDelta{
					{IPAddress: "192.0.2.1", Country: "Germany", CountryCode: "DE", Latitude: berlinLat, Longitude: berlinLon, Connections: tc.connections, TrappedSeconds: tc.seconds},
					{IPAddress: "192.0.2.2", Country: "Germany", CountryCode: "DE", Latitude: berlinLat, Longitude: berlinLon, Connections: 1, TrappedSeconds: tc.seconds},
					{IPAddress: "192.0.2.3", Country: "Japan", CountryCode: "JP", Latitude: tokyoLat, Longitude: tokyoLon, Connections: 7, TrappedSeconds: 1.25},
				},
			})
			if err != nil {
				t.Fatal(err)
			}

			wantCountries := []geoCountryResponse{{CountryKey: "code:JP", Country: "Japan", CountryCode: "JP", Attackers: 1, Connections: 7}}
			wantChips := []countryCountResponse{{CountryKey: "code:JP", Country: "Japan", CountryCode: "JP", Count: 1}}
			if tc.name == "seconds" {
				// Country summaries do not aggregate connection time.
				wantCountries = append([]geoCountryResponse{{CountryKey: "code:DE", Country: "Germany", CountryCode: "DE", Attackers: 2, Connections: 3}}, wantCountries...)
				wantChips = append([]countryCountResponse{{CountryKey: "code:DE", Country: "Germany", CountryCode: "DE", Count: 2}}, wantChips...)
			}

			t.Run("points", func(t *testing.T) {
				r := h.request(http.MethodGet, "/api/geo/points", nil)
				assertStatus(t, "points", r, http.StatusOK)
				var points []geoPointResponse
				r.decode(t, &points)
				want := geoPointResponse{CountryKey: "code:JP", Country: "Japan", CountryCode: "JP", Latitude: 35.7, Longitude: 139.7, Attackers: 1, Connections: 7, TrappedSeconds: 1.25}
				if len(points) != 1 || points[0] != want {
					t.Fatalf("map = %+v, want only %+v", points, want)
				}
			})
			t.Run("countries", func(t *testing.T) {
				r := h.request(http.MethodGet, "/api/geo/countries", nil)
				assertStatus(t, "countries", r, http.StatusOK)
				var countries []geoCountryResponse
				r.decode(t, &countries)
				if !slices.Equal(countries, wantCountries) {
					t.Fatalf("countries = %+v, want %+v", countries, wantCountries)
				}
			})
			t.Run("chips", func(t *testing.T) {
				r := h.request(http.MethodGet, "/api/attackers/countries", nil)
				assertStatus(t, "chips", r, http.StatusOK)
				var chips []countryCountResponse
				r.decode(t, &chips)
				if !slices.Equal(chips, wantChips) {
					t.Fatalf("chips = %+v, want %+v", chips, wantChips)
				}
			})
		})
	}
}
