//go:build dashboardbench

package api

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"runtime"
	"slices"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

// TestDashboardReadProfile is opt-in. Use go test -tags dashboardbench
// -run '^TestDashboardReadProfile$' -v -count=1 -timeout=45m ./internal/api.
// Test mode keeps the same database, authenticated HTTP client and handler
// for both contracts and avoids benchmark auto-calibration and repeated seeding.
func TestDashboardReadProfile(t *testing.T) {
	profileDashboard(t, false)
}

// TestDashboardStartupProfile measures the old and new prerequisites for
// first content. The full list still runs as enrichment after identity.
func TestDashboardStartupProfile(t *testing.T) {
	profileDashboard(t, true)
}

func profileDashboard(t *testing.T, startup bool) {
	const scope = "?machines=1,2,3,4,5,6,7,8,9,10&window=24h&as_of=2026-11-06T00:00:00Z"
	const summary = "/api/overview" + scope
	const top = "/api/attackers" + scope + "&page=1&per_page=5&sort=trapped_seconds&order=desc"
	paths := [2][2]string{{summary, top}, {summary + "&compact=1", top + "&counts=0"}}
	want := [2][2]int{{9, 4}, {6, 3}}
	key, labels := "compact", [2]string{"overview", "top"}
	if startup {
		const machines = "/api/machines"
		paths[0] = [2]string{summary + "&compact=1", machines}
		paths[1] = [2]string{summary + "&compact=1&headline=1", machines + "?view=identity"}
		want = [2][2]int{{6, 5}, {8, 2}}
		key, labels = "startup", [2]string{"overview", "selection"}
	}
	// Continuous readers cycle through these requests, without simulating
	// browser scheduling. Both startup modes still fetch the chart.
	readers := [2][]string{paths[0][:], paths[1][:]}
	if startup {
		readers[1] = append(readers[1], paths[0][1])
		for mode := range readers {
			readers[mode] = append(readers[mode], "/api/timeseries"+scope)
		}
	}
	for _, size := range []int{10000, 100000, 1000000} {
		t.Run(fmt.Sprintf("rows=%d", size), func(t *testing.T) {
			h := newSignedInHarness(t)
			// Preserve the R1/R2 per-endpoint SQL measurements independently of R3.
			standalone := *h.server
			standalone.reads = nil
			h.httpServer = httptest.NewServer(standalone.Handler())
			t.Cleanup(h.httpServer.Close)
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
			if err = h.store.DB().QueryRow("SELECT sqlite_version()").Scan(&sqlite); err != nil {
				t.Fatal(err)
			}
			t.Logf("rows=%d go=%s sqlite=%s platform=%s/%s GOMAXPROCS=%d", size, runtime.Version(), sqlite, runtime.GOOS, runtime.GOARCH, runtime.GOMAXPROCS(0))

			var timings [2][2][]time.Duration
			// One untimed warmup per path, then interleave modes.
			for i := -1; i < 20; i++ {
				for j := range 2 {
					mode := (i + 1 + j) % 2
					for k, path := range paths[mode] {
						probe.Take()
						stats := h.store.DB().Stats()
						start := time.Now()
						answer := h.request(http.MethodGet, path, nil)
						elapsed := time.Since(start)
						wait := h.store.DB().Stats().WaitDuration - stats.WaitDuration
						assertStatus(t, path, answer, http.StatusOK)
						queries := probe.Take()
						if len(queries) != want[mode][k] {
							t.Fatalf("queries=%v path=%s", queries, path)
						}
						if i < 0 {
							continue
						}
						timings[mode][k] = append(timings[mode][k], elapsed)
						t.Logf("rows=%d run=%d %s=%t path=%s http_us=%d bytes=%d pool_wait_us=%d selects=%d query_times=%v", size, i, key, mode == 1, labels[k], elapsed.Microseconds(), len(answer.body), wait.Microseconds(), len(queries), queries)
					}
				}
			}
			for mode, pair := range timings {
				for k, times := range pair {
					reportProfile(t, size, mode, key, labels[k], times)
				}
			}
			// Equal numbers of real 100-row transactions while two viewers
			// continuously request their endpoints. Keep writes outside
			// the frozen window. Alternate reader order between rounds.
			delta := store.ScrapeDelta{MachineID: 1, At: end, Opens: 100, TrappedSeconds: 100, CounterStates: map[string]float64{"total:opens": 100}}
			for n := range 100 {
				delta.Attackers = append(delta.Attackers, store.AttackerDelta{IPAddress: fmt.Sprintf("2001:db8:1::%x", n+1), Connections: 1, TrappedSeconds: 1, Active: true})
			}
			ctx := context.Background()
			if err := h.store.ApplyScrape(ctx, delta); err != nil {
				t.Fatal(err)
			}
			var writes [2][]time.Duration
			for round := range 2 {
				for j := range 2 {
					mode := (round + j) % 2
					probe.Take()
					stats := h.store.DB().Stats()
					stop := make(chan struct{})
					done := make(chan error, 2)
					for reader := range 2 {
						go func() {
							for i := reader; ; i++ {
								select {
								case <-stop:
									done <- nil
									return
								default:
								}
								resp, err := h.client.Get(h.httpServer.URL + readers[mode][i%len(readers[mode])])
								if err != nil {
									done <- err
									return
								}
								_, err = io.Copy(io.Discard, resp.Body)
								resp.Body.Close()
								if err != nil || resp.StatusCode != 200 {
									done <- fmt.Errorf("read %s: %v", resp.Status, err)
									return
								}
							}
						}()
					}
					for range 50 {
						delta.At = delta.At.Add(time.Second)
						start := time.Now()
						err = h.store.ApplyScrape(ctx, delta)
						if err != nil {
							break
						}
						writes[mode] = append(writes[mode], time.Since(start))
						time.Sleep(time.Millisecond)
					}
					close(stop)
					for range 2 {
						if e := <-done; e != nil {
							t.Error(e)
						}
					}
					if err != nil {
						t.Fatal(err)
					}
					t.Logf("rows=%d round=%d %s=%t pool_wait_us=%d latest_50_writes=%v", size, round, key, mode == 1, (h.store.DB().Stats().WaitDuration - stats.WaitDuration).Microseconds(), writes[mode][len(writes[mode])-50:])
				}
			}
			for mode, times := range writes {
				reportProfile(t, size, mode, key, "scrape100", times)
			}
		})
	}
}

func reportProfile(t *testing.T, size, mode int, key, label string, times []time.Duration) {
	slices.Sort(times)
	t.Logf("summary rows=%d %s=%t path=%s n=%d p50_us=%d p95_us=%d", size, key, mode == 1, label, len(times), times[(len(times)-1)/2].Microseconds(), times[(len(times)*95+99)/100-1].Microseconds())
}
