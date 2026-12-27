//go:build dashboardbench

package store

import (
	"fmt"
	"io"
	"os"
	"runtime"
	"slices"
	"testing"
	"time"
)

// GOMAXPROCS=4 go test -tags dashboardbench -run '^TestPaginationIndexProfile$' -v -count=1 -timeout=30m ./internal/store
// The candidate exists only on a private copy of a checkpointed fixture. It
// follows the default ranking and covers the measured-activity time filter.
func TestPaginationIndexProfile(t *testing.T) {
	const candidate = `CREATE INDEX candidate_attacker_rank ON attackers
		(trapped_seconds DESC, ip_address ASC, machine_id ASC, last_measured_activity_at)`
	for _, size := range []int{10000, 100000, 1000000} {
		t.Run(fmt.Sprintf("rows=%d", size), func(t *testing.T) {
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			base, path := newStore(t)
			for i := range 10 {
				createMachine(t, base, fmt.Sprintf("fixture-%02d", i))
			}
			end := queryBenchmarkTime
			check(base.SeedDashboardRows(size, end))
			check(base.Close())
			src, err := os.Open(path)
			check(err)
			defer src.Close()
			dst, err := os.Create(path + ".candidate")
			check(err)
			defer dst.Close()
			_, err = io.Copy(dst, src)
			check(err)
			check(dst.Close())
			check(src.Close())

			var stores [2]*Store
			var bytes [2]int64
			t.Logf("rows=%d go=%s GOMAXPROCS=%d candidate=%s", size, runtime.Version(), runtime.GOMAXPROCS(0), candidate)
			for i, p := range []string{path, path + ".candidate"} {
				s, err := Open(p)
				check(err)
				defer s.Close()
				stores[i] = s
				if i == 1 {
					_, err = s.DB().Exec(candidate)
					check(err)
				}
				var busy, log, copied int
				check(s.DB().QueryRow("PRAGMA wal_checkpoint(TRUNCATE)").Scan(&busy, &log, &copied))
				pages := scanInt(t, s, "PRAGMA page_count")
				pageSize := scanInt(t, s, "PRAGMA page_size")
				bytes[i] = fileBytes(p)
				if busy != 0 || bytes[i] != pages*pageSize || fileBytes(p+"-wal") != 0 {
					t.Fatalf("incomplete checkpoint: busy=%d pages=%d size=%d bytes=%d", busy, pages, pageSize, bytes[i])
				}
				t.Logf("rows=%d indexed=%t sqlite=%s page_size=%d pages=%d free=%d bytes=%d", size, i == 1,
					scanText(t, s, "SELECT sqlite_version()"), pageSize, pages, scanInt(t, s, "PRAGMA freelist_count"), bytes[i])

				where := " WHERE attackers.machine_id IN (1,2,3,4,5,6,7,8,9,10) AND attackers.last_measured_activity_at>=? AND attackers.last_measured_activity_at<?"
				from, to := end.Add(-90*24*time.Hour).Unix(), end.Unix()
				total := int(scanInt(t, s, "SELECT COUNT(*) FROM attackers"+where, from, to))
				for _, reverse := range []bool{false, true} {
					offset := size * 3 / 4
					if reverse {
						offset = total - offset - 50
					}
					query := orderedAttackerPage(where, "trapped_seconds", "DESC", reverse)
					rows, err := s.DB().Query("EXPLAIN QUERY PLAN "+query, from, to, 50, offset)
					check(err)
					for rows.Next() {
						var id, parent, unused int
						var plan string
						check(rows.Scan(&id, &parent, &unused, &plan))
						t.Logf("indexed=%t reverse=%t offset=%d plan=%s", i == 1, reverse, offset, plan)
					}
					check(rows.Err())
					check(rows.Close())
				}
			}
			t.Logf("rows=%d extra_bytes=%d extra_pct=%.2f", size, bytes[1]-bytes[0], 100*float64(bytes[1]-bytes[0])/float64(bytes[0]))

			// Sample existing identities from the actual seed (includes IPv4).
			delta := ScrapeDelta{MachineID: 1, Opens: 100, TrappedSeconds: 100, At: end, CounterStates: map[string]float64{"total:opens": 100}}
			rows, err := stores[0].DB().Query("SELECT ip_address FROM attackers WHERE machine_id=1 ORDER BY ip_address LIMIT 100")
			check(err)
			defer rows.Close()
			for rows.Next() {
				var ip string
				check(rows.Scan(&ip))
				delta.Attackers = append(delta.Attackers, AttackerDelta{IPAddress: ip, Connections: 1, TrappedSeconds: 1, Active: true})
			}
			check(rows.Err())
			check(rows.Close())
			if len(delta.Attackers) != 100 {
				t.Fatal("insufficient existing fixture IPs")
			}
			// Alternate which mode goes first. Each pair receives the same
			// 100 IPs, time, counters, rollup and target generation.
			expected := int64(size)
			for _, insert := range []bool{false, true} {
				var samples [2][]time.Duration
				for round := range 20 {
					delta.At = delta.At.Add(time.Second)
					if insert {
						for j := range delta.Attackers {
							delta.Attackers[j].IPAddress = queryBenchmarkAddress(1, round*100+j+1)
						}
						expected += 100
					}
					for step := range 2 {
						i := (round + step) % 2
						start := time.Now()
						err = stores[i].ApplyScrape(t.Context(), delta)
						elapsed := time.Since(start)
						check(err)
						samples[i] = append(samples[i], elapsed)
					}
				}
				for i, times := range samples {
					if n := scanInt(t, stores[i], "SELECT COUNT(*) FROM attackers"); n != expected {
						t.Fatalf("got %d attacker rows, want %d", n, expected)
					}
					t.Logf("rows=%d new=%t indexed=%t writes=%v", size, insert, i == 1, times)
					slices.Sort(times)
					t.Logf("summary rows=%d new=%t indexed=%t n=20 p50_us=%d p95_us=%d", size, insert, i == 1, times[9].Microseconds(), times[18].Microseconds())
				}
			}
		})
	}
}
