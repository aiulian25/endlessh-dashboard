package api

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

// Decode the public contract independently so these checks can also run
// against the pre-budget handler.
type chartReading struct {
	timeSeriesResponse
	Source       int `json:"source_bucket_seconds"`
	MachineCount int `json:"machine_count"`
	Port         string
	Grouped      bool
	Headline     headlineResponse
}

func readChart(t *testing.T, h *harness, query string) chartReading {
	t.Helper()
	answer := h.request(http.MethodGet, "/api/timeseries?"+query, nil)
	assertStatus(t, query, answer, http.StatusOK)
	if len(answer.body) > 1<<20 {
		t.Fatalf("chart is %d bytes", len(answer.body))
	}
	var result chartReading
	answer.decode(t, &result)
	points := 0
	for _, line := range result.Series {
		cursor := result.From
		for _, p := range line.Points {
			if !cursor.Equal(p.At) || !p.To.After(cursor) || p.Partial != (p.To.Sub(cursor) < time.Duration(result.BucketSeconds)*time.Second) {
				t.Fatalf("broken display interval at %v: %+v", cursor, p)
			}
			cursor = p.To
		}
		if !cursor.Equal(result.To) {
			t.Fatalf("last point ended at %v, want %v", cursor, result.To)
		}
		points += len(line.Points)
	}
	if len(result.Series) > 16 || points > 2048 {
		t.Fatalf("chart exceeded budget: %d series, %d points", len(result.Series), points)
	}
	return result
}

func TestChartBudgetRangeWidthAndScope(t *testing.T) {
	h := newSignedInHarness(t)
	var ids []string
	for i := range 16 {
		m := h.seedMachine(fmt.Sprintf("node-%02d", i))
		ids = append(ids, strconv.FormatInt(m.ID, 10))
	}
	const asOf = "as_of=2026-04-01T00:02:00Z"
	for _, width := range []string{"", "0", "-1", "1.5", "8193", "12&chart_width=12"} {
		answer := h.request(http.MethodGet, "/api/timeseries?chart_width="+width, nil)
		assertStatus(t, "invalid width "+width, answer, http.StatusBadRequest)
	}
	legacy := readChart(t, h, asOf)
	if len(legacy.Series) != 16 || legacy.BucketSeconds <= 300 {
		t.Fatal("large legacy request lost machines or stayed unbounded")
	}
	daily := readChart(t, h, asOf+"&window=90d&chart_width=8192")
	if daily.Grouped || daily.MachineCount != 16 || len(daily.Series) != 16 || daily.Source != 86400 || daily.BucketSeconds != 86400 || len(daily.Series[0].Points) != 91 {
		t.Fatal("90d should retain clipped daily bins")
	}
	narrow := readChart(t, h, asOf+"&window=90d&chart_width=80")
	if len(narrow.Series) != 16 || len(narrow.Series[0].Points) > 40 || narrow.BucketSeconds <= daily.BucketSeconds {
		t.Fatal("small display did not reduce resolution")
	}
	// A custom interval can span 90 days using the 24h preset's 5-minute
	// source resolution. The two machines must land in distinct batches.
	bounds := "from=2026-01-01T00:02:00Z&to=2026-04-01T00:02:00Z"
	h.seedScrape(daily.Series[1].MachineID, time.Date(2026, 4, 1, 0, 1, 0, 0, time.UTC), "192.0.2.2", "", 4.5, 23)
	custom := readChart(t, h, bounds+"&machines="+strings.Join(ids[:2], ",")+"&chart_width=8192")
	if len(custom.Series) != 2 || custom.Source != 300 || custom.BucketSeconds <= 300 || custom.Headline.Opens != 3 ||
		custom.Series[0].Points[0].Opens != 0 || custom.Series[1].Points[len(custom.Series[1].Points)-1].BytesSent != 23 {
		t.Fatalf("custom end or batch scope lost: %+v", custom.Headline)
	}
	for _, q := range []string{asOf + "&machines=0", "from=2026-04-01T00:00:00Z&to=2026-04-01T00:00:00Z"} {
		empty := readChart(t, h, q+"&chart_width=1")
		if !empty.Headline.Incomplete || empty.Headline.Comparable || empty.Headline.Opens != 0 || len(empty.Series) > 0 && len(empty.Series[0].Points) != 0 {
			t.Fatalf("empty selection or range: %+v", empty.Headline)
		}
	}
}

func TestChartGroupingPreservesSourceReadings(t *testing.T) {
	h := newSignedInHarness(t)
	start := time.Date(2026, 3, 4, 12, 2, 0, 0, time.UTC)
	end := start.Add(6 * time.Minute)
	var last store.Machine
	for i := range 17 {
		last = h.seedMachine(fmt.Sprintf("node-%02d", i))
		h.seedScrape(last.ID, start.Add(-time.Minute), "192.0.2.1", "", 999, 999)
		h.seedScrape(last.ID, start, "192.0.2.1", "", 0.1, 10)
		h.seedScrape(last.ID, end.Add(-time.Minute), "192.0.2.1", "", 0.2, int64(i))
		if err := h.store.ApplyScrape(t.Context(), store.ScrapeDelta{
			MachineID: last.ID, TargetGeneration: last.TargetGeneration, At: end,
			Opens: 999, BytesSent: 999, TrappedSeconds: 999, Coverage: &store.ScrapeCoverage{From: &start, Complete: true},
		}); err != nil {
			t.Fatal(err)
		}
	}
	const q = "from=2026-03-04T12:01:30Z&to=2026-03-04T12:07:30Z"
	check := func(incomplete, uncertain bool) {
		t.Helper()
		response := h.request(http.MethodGet, "/api/overview?compact=1&headline=1&"+q, nil)
		assertStatus(t, "compact headline", response, 200)
		var overview compactOverviewResponse
		response.decode(t, &overview)
		chart := readChart(t, h, q+"&chart_width=1")
		if !chart.Grouped || chart.MachineCount != 17 || len(chart.Series) != 1 || chart.Series[0].MachineID != 0 || len(chart.Series[0].Points) != 1 {
			t.Fatalf("fleet shape: %d machines in %d series", chart.MachineCount, len(chart.Series))
		}
		totals := chart.Headline
		if !reflect.DeepEqual(&totals, overview.Headline) || len(totals.MachineIDs) != 17 || totals.Opens != 102 || totals.BytesSent != 306 ||
			totals.Incomplete != incomplete || totals.Uncertain != uncertain || totals.Comparable != (!incomplete && !uncertain) {
			t.Fatalf("fleet readings %+v, summary %+v", totals, overview.Headline)
		}
		p := chart.Series[0].Points[0]
		uncertainEnd := end
		if incomplete {
			uncertainEnd = start.Add(3 * time.Minute)
		}
		if !p.Partial || p.BytesSent != 306 || p.Opens != 102 || p.TrappedSeconds != totals.TrappedSeconds ||
			(p.Coverage == "complete") == incomplete || (p.UncertainFrom != nil) != uncertain ||
			uncertain && (!p.UncertainFrom.Equal(start) || p.UncertainTo == nil || !p.UncertainTo.Equal(uncertainEnd)) {
			t.Fatalf("grouped values %+v", p)
		}
	}
	check(false, false)
	if _, err := h.store.DB().Exec("UPDATE scrape_coverage SET uncertain_from=bucket, uncertain_to=bucket+60 WHERE machine_id=?", last.ID); err != nil {
		t.Fatal(err)
	}
	check(false, true)
	if _, err := h.store.DB().Exec("DELETE FROM scrape_coverage WHERE machine_id=? AND bucket>=?", last.ID, start.Add(3*time.Minute).Unix()); err != nil {
		t.Fatal(err)
	}
	check(true, true)
	single := readChart(t, h, fmt.Sprintf("%s&chart_width=1&machines=%d", q, last.ID))
	if single.Grouped || single.Series[0].MachineID != last.ID || single.Headline.Opens != 6 || single.Headline.BytesSent != 26 || single.Series[0].Points[0].Coverage != "incomplete" {
		t.Fatalf("drilldown %+v", single)
	}
	answer := h.request(http.MethodGet, "/api/timeseries?"+q, nil)
	assertStatus(t, "no implicit grouping for legacy clients", answer, http.StatusUnprocessableEntity)
}

func TestChartBudgetPortAvailability(t *testing.T) {
	h := newSignedInHarness(t)
	m := h.seedMachine("only")
	start := time.Date(2026, 3, 4, 12, 0, 0, 0, time.UTC)
	for _, port := range []string{"22", "23"} {
		if _, err := h.store.DB().Exec("INSERT INTO port_rollups(machine_id,generation,port,bucket,opens,attempts,successes,covered_seconds) VALUES(?,?,?,?,?,1,1,60)", m.ID, m.TargetGeneration, port, start.Unix(), 9); err != nil {
			t.Fatal(err)
		}
	}
	const q = "from=2026-03-04T12:00:00Z&to=2026-03-04T12:10:00Z&port=22"
	answer := h.request(http.MethodGet, "/api/timeseries?"+q+"&chart_width=500", nil)
	assertStatus(t, "port readings", answer, 200)
	var raw struct {
		Series []struct {
			Points []struct {
				Available bool
				Opens     *int64
			}
		}
	}
	answer.decode(t, &raw)
	pts := raw.Series[0].Points
	if len(pts) != 2 || !pts[0].Available || pts[0].Opens == nil || *pts[0].Opens != 9 || pts[1].Available || pts[1].Opens != nil {
		t.Fatalf("port with missing history %+v", pts)
	}
	chart := readChart(t, h, q+"&chart_width=1")
	if chart.Port != "22" || chart.Headline.Opens != 9 || !chart.Headline.Incomplete || chart.Headline.Comparable || chart.Series[0].Points[0].Coverage != "incomplete" {
		t.Fatalf("port totals or coverage %+v", chart)
	}

	// Two retained generations in the first five minutes add up to ten
	// observed minutes. Neither generation covers the second interval.
	for i := range 5 {
		for generation := range 2 {
			if i == 0 && generation == 0 {
				continue
			}
			if _, err := h.store.DB().Exec("INSERT INTO port_rollups(machine_id,generation,port,bucket,covered_seconds) VALUES(?,?,'22',?,60)",
				m.ID, m.TargetGeneration+int64(generation), start.Unix()+int64(60*i)); err != nil {
				t.Fatal(err)
			}
		}
	}
	overlap := readChart(t, h, q+"&chart_width=1")
	bin := overlap.Series[0].Points[0]
	if bin.ObservedSeconds != 600 || bin.Coverage != "incomplete" || !overlap.Headline.Incomplete || overlap.Headline.Comparable {
		t.Fatalf("overlap masked a gap: %+v, %+v", bin, overlap.Headline)
	}
}

func TestChartEncodedLimitIncludesNewline(t *testing.T) {
	for _, test := range []struct{ size, status int }{{(1 << 20) - 3, 200}, {(1 << 20) - 2, 422}} {
		w := httptest.NewRecorder()
		writeJSONLimit(w, 200, strings.Repeat("x", test.size), maxChartBytes)
		if w.Code != test.status || w.Body.Len() > 1<<20 {
			t.Fatalf("encoded %d bytes status %d", w.Body.Len(), w.Code)
		}
	}
}

// The review's own case: forty machines with no history over ninety days used
// to mean 25,920 five-minute points each, over a million in one response.
func TestEmptyMultimonthFleetStaysWithinTheChartBudget(t *testing.T) {
	h := newSignedInHarness(t)
	var ids []string
	for i := range 40 {
		ids = append(ids, strconv.FormatInt(h.seedMachine(fmt.Sprintf("idle-%02d", i)).ID, 10))
	}
	// Neither bound sits on a five-minute or daily boundary.
	const misaligned = "from=2026-01-01T00:07:43Z&to=2026-04-01T00:02:17Z"

	fleet := readChart(t, h, misaligned+"&chart_width=8192")
	if !fleet.Grouped || fleet.MachineCount != 40 || len(fleet.Series) != 1 || fleet.Headline.Opens != 0 {
		t.Fatalf("empty fleet shape: grouped=%v machines=%d series=%d", fleet.Grouped, fleet.MachineCount, len(fleet.Series))
	}
	sixteen := readChart(t, h, misaligned+"&machines="+strings.Join(ids[:16], ","))
	if len(sixteen.Series) != 16 || sixteen.BucketSeconds <= 300 {
		t.Fatalf("sixteen empty machines: %d series at %d s", len(sixteen.Series), sixteen.BucketSeconds)
	}
	// Without a width there is no combined chart to fall back to.
	assertStatus(t, "forty machines, no width", h.request(http.MethodGet, "/api/timeseries?"+misaligned, nil), http.StatusUnprocessableEntity)
}
