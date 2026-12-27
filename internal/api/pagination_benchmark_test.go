//go:build dashboardbench

package api

import (
	"fmt"
	"net/http"
	"reflect"
	"runtime"
	"slices"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

// GOMAXPROCS=4 go test -tags dashboardbench -run '^TestPaginationProfile$' -v -count=1 -timeout=45m ./internal/api
func TestPaginationProfile(t *testing.T) {
	for _, size := range []int{10000, 100000, 1000000} {
		t.Run(fmt.Sprintf("rows=%d", size), func(t *testing.T) {
			h := newSignedInHarness(t)
			h.client.Timeout = 3 * time.Minute
			for i := range 10 {
				h.seedMachine(fmt.Sprintf("fixture-%02d", i))
			}
			end := time.Date(2026, 11, 6, 0, 0, 0, 0, time.UTC)
			if err := h.store.SeedDashboardRows(size, end); err != nil {
				t.Fatal(err)
			}
			probe, err := h.store.ProfileDashboard(h.databasePath)
			if err != nil {
				t.Fatal(err)
			}
			t.Logf("rows=%d go=%s GOMAXPROCS=%d machines=1..10 window=90d per_page=50", size, runtime.Version(), runtime.GOMAXPROCS(0))
			const path = "/api/attackers?machines=1,2,3,4,5,6,7,8,9,10&window=90d&as_of=2026-11-06T00:00:00Z&sort=trapped_seconds&order=desc&per_page=50&page="
			const limit = 50
			deep := 1 + size*3/4/limit
			type sample struct {
				total, count, rows time.Duration
			}
			read := func(page int, mode string, choice *store.PageProbe) (attackerPageResponse, sample) {
				t.Helper()
				probe.ComparePage(choice)
				probe.Take()
				before := h.store.DB().Stats()
				start := time.Now()
				answer := h.request(http.MethodGet, fmt.Sprintf("%s%d", path, page), nil)
				assertStatus(t, mode, answer, 200)
				received := time.Now()
				var body attackerPageResponse
				answer.decode(t, &body)
				elapsed := time.Since(start)
				stats := h.store.DB().Stats()
				sql := probe.Take()
				if len(sql) < 3 || len(sql) > 4 || len(body.Rows) != limit || body.Page != page || body.PerPage != limit || body.Total <= body.DistinctIPs || body.DistinctIPs <= 0 {
					t.Fatalf("%s: page=%d len=%d total=%d distinct=%d queries=%v", mode, body.Page, len(body.Rows), body.Total, body.DistinctIPs, sql)
				}
				s := sample{elapsed, sql[len(sql)-2], sql[len(sql)-1]}
				t.Logf("rows=%d page=%d mode=%s total_us=%d decode_us=%d bytes=%d selects=%d sql=%v wait=%v total_rows=%d distinct=%d", size, page, mode, elapsed.Microseconds(), (elapsed - received.Sub(start)).Microseconds(), len(answer.body), len(sql), sql, stats.WaitDuration-before.WaitDuration, body.Total, body.DistinctIPs)
				body.Activity.EvaluatedAt = time.Time{} // per-request clock
				return body, s
			}

			// Acquire the actual boundary from the previous full page once. Its
			// independent timing is charged to discovery, not each adjacent click.
			prev, _ := read(deep-1, "discovery", nil)
			last := prev.Rows[limit-1]
			forward := &store.PageProbe{Offset: (deep - 1) * limit}
			seek := &store.PageProbe{AfterIP: last.IPAddress, AfterMachine: last.MachineID, AfterSeconds: last.TrappedSeconds}
			type strategy struct {
				page  int
				name  string
				probe *store.PageProbe
			}
			cases := []strategy{{1, "first", nil}, {deep, "forward", forward}, {deep, "nearest", nil}, {deep, "seek", seek}}
			var reference attackerPageResponse
			timings := map[string][]sample{}
			// Rotate the starting strategy. Each first-page query is identical
			// in all strategies since it needs neither a cursor nor an offset.
			for round := range 20 {
				for i := range cases {
					c := cases[(round+i)%len(cases)]
					body, s := read(c.page, c.name, c.probe)
					if c.page == deep {
						if reference.Rows == nil {
							reference = body
						}
						if !reflect.DeepEqual(body, reference) {
							t.Fatalf("response differs on %s (round %d)", c.name, round)
						}
					}
					timings[c.name] = append(timings[c.name], s)
				}
			}
			for _, c := range cases {
				samples := timings[c.name]
				for i, name := range []string{"complete", "count", "detail"} {
					var a []time.Duration
					for _, s := range samples {
						a = append(a, []time.Duration{s.total, s.count, s.rows}[i])
					}
					slices.Sort(a)
					t.Logf("summary rows=%d mode=%s stage=%s n=%d p50_us=%d p95_us=%d", size, c.name, name, len(a), a[(len(a)-1)/2].Microseconds(), a[(len(a)*95+99)/100-1].Microseconds())
				}
			}
		})
	}
}
