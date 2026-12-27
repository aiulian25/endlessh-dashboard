//go:build dashboardbench

package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

// Copy this test unchanged to the previous checkout for a paired comparison.
// Two authenticated HTTP readers repeatedly request the same 90d deep page.
// The 100-IP writes fall just beyond the cutoff so every response can be
// checked against the same exact population during the timed transactions.
func TestPaginationWriterProfile(t *testing.T) {
	h := newSignedInHarness(t)
	h.client.Timeout = 2 * time.Minute
	for i := range 10 {
		h.seedMachine(fmt.Sprintf("fixture-%02d", i))
	}
	end := time.Date(2026, 11, 6, 0, 0, 0, 0, time.UTC)
	if err := h.store.SeedDashboardRows(100000, end); err != nil {
		t.Fatal(err)
	}
	const path = "/api/attackers?window=90d&as_of=2026-11-06T00:00:00Z&page=1501&per_page=50"
	ref := h.request(http.MethodGet, path, nil)
	assertStatus(t, path, ref, http.StatusOK)
	var want attackerPageResponse
	ref.decode(t, &want)
	if len(want.Rows) != 50 || want.Total != 97297 {
		t.Fatal("unexpected fixture population")
	}
	delta := store.ScrapeDelta{MachineID: 1, At: end, Opens: 100, TrappedSeconds: 100, CounterStates: map[string]float64{"total:opens": 100}}
	for i := range 100 {
		delta.Attackers = append(delta.Attackers, store.AttackerDelta{IPAddress: fmt.Sprintf("2001:db8:1::%x", i+1), Connections: 1, TrappedSeconds: 1, Active: true})
	}
	if err := h.store.ApplyScrape(t.Context(), delta); err != nil {
		t.Fatal(err)
	}
	var readers sync.WaitGroup
	stop := make(chan struct{})
	var reads [2][]time.Duration
	defer func() {
		close(stop)
		readers.Wait()
		t.Logf("complete reads=%v", reads)
	}()
	for i := range reads {
		readers.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
				}
				start := time.Now()
				resp, err := h.client.Get(h.httpServer.URL + path)
				if err != nil {
					t.Error(err)
					return
				}
				var body attackerPageResponse
				err = json.NewDecoder(resp.Body).Decode(&body)
				resp.Body.Close()
				if err != nil || resp.StatusCode != 200 || body.Total != want.Total || body.DistinctIPs != want.DistinctIPs || !reflect.DeepEqual(body.Rows, want.Rows) || body.Page != 1501 {
					t.Errorf("reader %d status=%d count=%d err=%v", i, resp.StatusCode, body.Total, err)
					return
				}
				reads[i] = append(reads[i], time.Since(start))
			}
		})
	}
	// Wait for both readers to hold SQLite connections before timing writes.
	deadline := time.Now().Add(10 * time.Second)
	for h.store.DB().Stats().InUse < 2 {
		if time.Now().After(deadline) {
			t.Fatal("readers did not overlap")
		}
		time.Sleep(time.Millisecond)
	}
	before := h.store.DB().Stats()
	var writes []time.Duration
	for range 40 {
		delta.At = delta.At.Add(time.Second)
		start := time.Now()
		if err := h.store.ApplyScrape(t.Context(), delta); err != nil {
			t.Fatal(err)
		}
		writes = append(writes, time.Since(start))
	}
	wait := h.store.DB().Stats().WaitDuration - before.WaitDuration
	t.Logf("rows=100000 page=1501 viewers=2 writes=%v pool_wait=%v", writes, wait)
	slices.Sort(writes)
	t.Logf("write100 n=%d p50_us=%d p95_us=%d", len(writes), writes[19].Microseconds(), writes[37].Microseconds())
}
