package api

import (
	"fmt"
	"net/http"
	"testing"
	"time"
)

func TestYearReviewSummarisesOneCalendarYear(t *testing.T) {
	h := newSignedInHarness(t)
	machine := h.seedMachine("review")
	busy := time.Date(2026, 10, 19, 20, 5, 0, 0, time.UTC)
	quiet := time.Date(2026, 12, 14, 3, 0, 0, 0, time.UTC)
	// seedScrape records three opens per call. Scrapes are applied in time order.
	h.seedScrape(machine.ID, time.Date(2025, 12, 31, 23, 59, 0, 0, time.UTC), "192.0.2.9", "Spain", 900, 100)
	h.seedScrape(machine.ID, busy, "192.0.2.1", "Germany", 50, 100)
	h.seedScrape(machine.ID, busy.Add(time.Minute), "192.0.2.2", "France", 20, 100)
	h.seedScrape(machine.ID, quiet, "192.0.2.1", "Germany", 5, 100)

	var review reviewResponse
	path := fmt.Sprintf("/api/review?year=2026&machines=%d", machine.ID)
	answer := h.request(http.MethodGet, path, nil)
	assertStatus(t, path, answer, http.StatusOK)
	answer.decode(t, &review)

	if review.Year != 2026 || review.Opens != 9 || review.BytesSent != 300 || review.TrappedSeconds != 75 {
		t.Fatalf("totals = year %d opens %d bytes %d seconds %g", review.Year, review.Opens, review.BytesSent, review.TrappedSeconds)
	}
	if review.DistinctIPs != 2 || review.CountryCount != 2 || len(review.Days) != 2 {
		t.Fatalf("population = %d IPs, %d countries, %d days", review.DistinctIPs, review.CountryCount, len(review.Days))
	}
	if review.BusiestDay == nil || review.BusiestDay.Day != "2026-10-19" || review.BusiestDay.Opens != 6 {
		t.Fatalf("busiest day = %+v", review.BusiestDay)
	}
	if review.QuietestDay == nil || review.QuietestDay.Day != "2026-12-14" || review.QuietestDay.Opens != 3 {
		t.Fatalf("quietest day = %+v", review.QuietestDay)
	}
	if review.Months[9] != 6 || review.Months[11] != 3 || review.Hours[20] != 6 || review.Hours[3] != 3 {
		t.Fatalf("months %v hours %v", review.Months, review.Hours)
	}
	if len(review.Addresses) != 2 || review.Addresses[0].IPAddress != "192.0.2.1" || review.Addresses[0].TrappedSeconds != 55 {
		t.Fatalf("top addresses = %+v", review.Addresses)
	}
	if len(review.Machines) != 1 || review.Machines[0].Name != machine.Name || review.Machines[0].Opens != 9 {
		t.Fatalf("machines = %+v", review.Machines)
	}
	if len(review.Networks) != 0 || len(review.Ports) != 0 {
		t.Fatalf("no network names or port history were seeded: %+v %+v", review.Networks, review.Ports)
	}

	for _, query := range []string{"?year=26x", "?year=02026", "?year=1969", "?year=2026&year=2025"} {
		assertStatus(t, query, h.request(http.MethodGet, "/api/review"+query, nil), http.StatusBadRequest)
	}

	var none reviewResponse
	answer = h.request(http.MethodGet, "/api/review?year=2026&machines=0", nil)
	assertStatus(t, "no machines", answer, http.StatusOK)
	answer.decode(t, &none)
	if none.Opens != 0 || none.BusiestDay != nil || len(none.Days) != 0 || len(none.Hours) != 24 {
		t.Fatalf("empty selection = %+v", none)
	}
}
