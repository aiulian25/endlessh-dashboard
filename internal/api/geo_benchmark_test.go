//go:build dashboardbench

package api

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"sync"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

// GOMAXPROCS=4 go test -tags dashboardbench -run '^TestGeographyReadProfile$' -v -count=1 -timeout=30m ./internal/api
// Each viewer opens both panels concurrently with the same authenticated account.
// Use two of the smaller machines so even the uncached 20-viewer run is practical.
// Vary raw cutoffs and ID order within one effective 24h window.
func TestGeographyReadProfile(t *testing.T) {
	for _, size := range []int{10000, 100000, 1000000} {
		t.Run(fmt.Sprintf("rows=%d", size), func(t *testing.T) {
			h := newSignedInHarness(t)
			h.client.Timeout = 2 * time.Minute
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
			var sqlite string
			if err := h.store.DB().QueryRow("SELECT sqlite_version()").Scan(&sqlite); err != nil {
				t.Fatal(err)
			}
			t.Logf("rows=%d machines=2,3 go=%s sqlite=%s GOMAXPROCS=%d max_entries=%d max_bytes=%d max_flights=%d",
				size, runtime.Version(), sqlite, runtime.GOMAXPROCS(0), maxReadEntries, maxReadBytes, maxReadFlights)
			paths := [2]string{"countries", "points"}
			path := func(panel, index int) string {
				cutoff := end.Add(-time.Duration(index%60000) * time.Millisecond)
				ids := [2]string{"2,3", "3,2"}[index%2]
				return "/api/geo/" + paths[panel] + "?machines=" + ids + "&window=24h&as_of=" + cutoff.Format(time.RFC3339Nano)
			}
			var want [2]response
			for panel := range paths {
				want[panel] = h.request(http.MethodGet, path(panel, 0), nil)
				assertStatus(t, paths[panel], want[panel], http.StatusOK)
				if len(bytes.TrimSpace(want[panel].body)) <= 2 {
					t.Fatal("expected visible geography")
				}
			}

			// Same DB and session, separate servers. Never switch a running handler's cache.
			baseline := *h.server
			baseline.reads = nil
			off := httptest.NewServer(baseline.Handler())
			defer off.Close()
			delta := store.ScrapeDelta{MachineID: 2, At: end, Opens: 100, TrappedSeconds: 100}
			for n := range 100 {
				delta.Attackers = append(delta.Attackers, store.AttackerDelta{
					IPAddress: fmt.Sprintf("2001:db8:1::%x", n+1), Connections: 1, TrappedSeconds: 1, Active: true,
				})
			}
			if err := h.store.ApplyScrape(t.Context(), delta); err != nil {
				t.Fatal(err)
			}
			for _, viewers := range []int{1, 5, 20} {
				t.Run(fmt.Sprintf("viewers=%d", viewers), func(t *testing.T) {
					enabled := *h.server
					enabled.reads = newReadCache()
					on := httptest.NewServer(enabled.Handler())
					defer on.Close()
					type sample struct {
						elapsed time.Duration
						cache   string
						err     error
					}
					fetch := func(mode, panel, index int) sample {
						start := time.Now()
						resp, err := h.client.Get([2]string{off.URL, on.URL}[mode] + path(panel, index))
						if err != nil {
							return sample{err: err}
						}
						body, err := io.ReadAll(resp.Body)
						resp.Body.Close()
						if err == nil && (resp.StatusCode != http.StatusOK || !bytes.Equal(body, want[panel].body) ||
							resp.Header.Get("X-Geo-Places-Truncated") != want[panel].header.Get("X-Geo-Places-Truncated")) {
							err = fmt.Errorf("%s returned different results, status %s", paths[panel], resp.Status)
						}
						return sample{time.Since(start), resp.Header.Get("X-Geo-Cache"), err}
					}
					var times [2][2][]time.Duration
					var queries [2]int
					var waits [2]time.Duration
					counts := map[string]int{}
					// First burst is cold, then immediate refreshes. Interleave
					// the two modes with at least 20 samples per endpoint.
					for round := range max(2, 20/viewers) {
						for j := range 2 {
							mode := (round + j) % 2
							probe.Take()
							before := h.store.DB().Stats()
							results := make([]sample, viewers*2)
							launch := make(chan struct{})
							var group sync.WaitGroup
							for i := range results {
								group.Go(func() {
									<-launch
									results[i] = fetch(mode, i%2, round*viewers+i/2)
								})
							}
							close(launch)
							group.Wait()
							elapsed := h.store.DB().Stats().WaitDuration - before.WaitDuration
							sql := probe.Take()
							waits[mode] += elapsed
							queries[mode] += len(sql)
							for i, r := range results {
								if r.err != nil {
									t.Fatal(r.err)
								}
								if mode == 1 {
									counts[r.cache]++
								}
								times[mode][i%2] = append(times[mode][i%2], r.elapsed)
							}
							t.Logf("rows=%d viewers=%d enabled=%t round=%d pool_wait_us=%d selects=%d query_times=%v http_samples_ns=%v",
								size, viewers, mode == 1, round, elapsed.Microseconds(), len(sql), sql, results)
						}
					}
					label := fmt.Sprintf("viewers=%d enabled", viewers)
					for mode, pair := range times {
						for panel, samples := range pair {
							reportProfile(t, size, mode, label, paths[panel], samples)
						}
					}
					n := float64(len(times[1][0]) * 2)
					entries, retained, _ := enabled.reads.usage()
					t.Logf("summary rows=%d viewers=%d selects_off_on=%v pool_wait_off_on=%v counts=%v hit_pct=%.1f shared_pct=%.1f entries=%d bytes=%d country_bytes=%d map_bytes=%d",
						size, viewers, queries, waits, counts, 100*float64(counts["hit"])/n, 100*float64(counts["shared"])/n, entries, retained, len(want[0].body), len(want[1].body))
					if queries[1] >= queries[0] || counts["hit"] == 0 {
						t.Fatal("repeated reads did not reuse geography")
					}

					// Separate pressure phase. Each continuous reader alternates
					// endpoints. Scrapes commit beyond the window and invalidate
					// cached geography without changing expected historical totals.
					for mode := range 2 {
						stop := make(chan struct{})
						var group sync.WaitGroup
						before := h.store.DB().Stats()
						completed := make([]int, viewers)
						for v := range viewers {
							group.Go(func() {
								for i := v; ; i++ {
									select {
									case <-stop:
										return
									default:
									}
									if r := fetch(mode, i%2, i); r.err != nil {
										t.Error(r.err)
										return
									}
									completed[v]++
								}
							})
						}
						var writes []time.Duration
						for range 20 {
							delta.At = delta.At.Add(time.Second)
							start := time.Now()
							err = h.store.ApplyScrape(t.Context(), delta)
							if err != nil {
								break
							}
							writes = append(writes, time.Since(start))
						}
						close(stop)
						group.Wait()
						if err != nil {
							t.Fatal(err)
						}
						t.Logf("rows=%d viewers=%d enabled=%t pool_wait=%v reads=%v writes=%v", size, viewers, mode == 1,
							h.store.DB().Stats().WaitDuration-before.WaitDuration, completed, writes)
						reportProfile(t, size, mode, label, "scrape100", writes)
					}
					if entries, size, flights := enabled.reads.usage(); entries > maxReadEntries || size > maxReadBytes || flights != 0 {
						t.Fatalf("entries=%d retained=%d flights=%d", entries, size, flights)
					}
				})
			}
		})
	}
}
