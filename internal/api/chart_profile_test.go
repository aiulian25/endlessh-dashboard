//go:build dashboardbench && browserbench && linux

package api

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"syscall"
	"testing"
	"time"

	"endlessh-dashboard/internal/config"
	"endlessh-dashboard/internal/store"
)

// GOMAXPROCS=4 go test -tags dashboardbench,browserbench -run '^TestChartRefreshProfile$' -count=1 -v -timeout=5m ./internal/api
// Run each revision in its own process. Peak RSS includes fixture setup.
// The dashboard, SQLite file and login are all created by the local harness.
func TestChartRefreshProfile(t *testing.T) {
	const fleet = 128
	end := time.Date(2026, 11, 7, 0, 0, 0, 0, time.UTC)
	// Keep the next automatic refresh outside the manual rounds.
	h := newHarness(t, func(c *config.Config) { c.ScrapeInterval = 5 * time.Minute })
	h.logIn(seedPassword)
	h.changePassword(seedPassword, replacementPassword)
	for i := range fleet {
		h.seedMachine(fmt.Sprintf("chart-%03d", i+1))
	}
	// One nonzero minute per day on every machine. Deliberately incomplete
	// coverage: no sample can establish the rest of that day's activity.
	for _, query := range []string{
		`WITH RECURSIVE days(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM days WHERE n<90)
		 INSERT INTO machine_rollups(machine_id,bucket,opens,bytes_sent,trapped_seconds)
		 SELECT id,?-n*86400,1,100,12 FROM machines CROSS JOIN days`,
		`INSERT INTO scrape_coverage(machine_id,bucket,covered_seconds,attempts,successes)
		 SELECT machine_id,bucket,60,4,4 FROM machine_rollups WHERE bucket < ?`,
	} {
		if _, err := h.store.DB().Exec(query, end.Unix()); err != nil {
			t.Fatal(err)
		}
	}
	probe, err := h.store.ProfileDashboard(h.databasePath)
	if err != nil {
		t.Fatal(err)
	}
	delta := store.ScrapeDelta{MachineID: 1, At: end.Add(-time.Hour), Opens: 100, TrappedSeconds: 100}
	for i := range 100 {
		delta.Attackers = append(delta.Attackers, store.AttackerDelta{IPAddress: fmt.Sprintf("2001:db8::%x", i+1), Connections: 1, TrappedSeconds: 1, Active: true})
	}
	// Prepare an ordinary test login over stdin, never in process arguments
	// or benchmark output. The browser uses the actual embedded assets.
	input, err := json.Marshal(map[string]any{"origin": h.httpServer.URL, "login": credentials(replacementPassword), "fleet": fleet, "end": end})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), "node", "../../e2e/chart-profile.mjs")
	cmd.Stdin = bytes.NewReader(input)
	cmd.Stderr = os.Stderr
	output, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	done := make(chan error, 1)
	var writes []int64
	go func() {
		for {
			start := time.Now()
			if err := h.store.ApplyScrape(t.Context(), delta); err != nil {
				done <- err
				return
			}
			writes = append(writes, time.Since(start).Microseconds())
			delta.At = delta.At.Add(time.Second)
			select {
			case <-stop:
				done <- nil
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}()
	// Go process only. Includes both requests and overlapping writes.
	usage := func() (int64, int64, int64) {
		var r syscall.Rusage
		if err := syscall.Getrusage(syscall.RUSAGE_SELF, &r); err != nil {
			t.Error(err)
		}
		var virtual, resident int64
		data, err := os.ReadFile("/proc/self/statm")
		if err != nil {
			t.Error(err)
		} else if _, err := fmt.Sscan(string(data), &virtual, &resident); err != nil {
			t.Error(err)
		}
		return (r.Utime.Nano() + r.Stime.Nano()) / 1000, int64(r.Maxrss), resident * int64(os.Getpagesize()) / 1024
	}
	lines := bufio.NewScanner(output)
	startCPU, _, _ := usage()
	start := time.Now()
	wait := h.store.DB().Stats().WaitDuration
	samples := 0
	for lines.Scan() {
		samples++
		cpu, peak, rss := usage()
		now := time.Now()
		pool := h.store.DB().Stats().WaitDuration
		reads := probe.Take()
		var sql time.Duration
		for _, elapsed := range reads {
			sql += elapsed
		}
		t.Logf("wall_us=%d cpu_us=%d rss_KiB=%d peak_KiB=%d selects=%d select_us=%d pool_wait_us=%d %s",
			now.Sub(start).Microseconds(), cpu-startCPU, rss, peak, len(reads), sql.Microseconds(), (pool - wait).Microseconds(), lines.Text())
		startCPU, start, wait = cpu, now, pool
	}
	close(stop)
	if err := <-done; err != nil {
		t.Error(err)
	}
	if err := lines.Err(); err != nil {
		t.Error(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	if samples != 21 || len(writes) == 0 {
		t.Fatalf("expected warmup and 20 refreshes alongside writes, observed %d samples and %d writes", samples, len(writes))
	}
	t.Logf("scrape100_us=%v", writes)
	slices.Sort(writes)
	t.Logf("writes=%d p50_us=%d p95_us=%d", len(writes), writes[(len(writes)-1)/2], writes[(len(writes)*95+99)/100-1])
}
