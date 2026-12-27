package store

import (
	"cmp"
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"math"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"modernc.org/sqlite"
)

func TestAttackerPageOffsetDoesNotWrap(t *testing.T) {
	s, _ := newStore(t)
	m := createMachine(t, s, "one")
	applyScrape(t, s, ScrapeDelta{MachineID: m.ID, At: baseTime, Attackers: []AttackerDelta{
		{IPAddress: "192.0.2.1", Connections: 1},
	}})
	for _, skip := range []bool{false, true} {
		page, err := s.ListAttackers(t.Context(), AttackerFilter{MachineIDs: []int64{m.ID}, Page: math.MaxInt, PerPage: 50, SkipCounts: skip})
		if err != nil || len(page.Rows) != 0 || (!skip && page.Total != 1) {
			t.Fatalf("out-of-range page returned rows or lost counts: %+v %v", page, err)
		}
	}
}

// Compare against an in-memory ordering of the entire fixture. Multiple
// machines share each IP, including the undated rows that sort as SQL NULL.
func TestAttackerPageFiltersAndDirections(t *testing.T) {
	s, _ := newStore(t)
	ctx := t.Context()
	var ids []int64
	for i := range 3 {
		m := createMachine(t, s, fmt.Sprintf("fixture-%d", i))
		ids = append(ids, m.ID)
		for j, ip := range []string{"192.0.2.3", "192.0.2.1", "2001:db8::1", "192.0.2.2", "2001:db8::2", "192.0.2.4", "192.0.2.5"} {
			entry := AttackerDelta{IPAddress: ip, Country: "Germany", CountryCode: "DE", Connections: int64(j%2 + 1), TrappedSeconds: float64(j%3) + 0.5, Active: true}
			switch j {
			case 1, 2:
				entry.Active = false
				entry.Connections, entry.TrappedSeconds = 0, 0
			case 3:
				entry.Country, entry.CountryCode = "France", ""
			case 4:
				entry.Country, entry.CountryCode = "", ""
			}
			applyScrape(t, s, ScrapeDelta{MachineID: m.ID, At: baseTime.Add(time.Duration(j) * time.Minute), Attackers: []AttackerDelta{entry}})
		}
	}
	base := AttackerFilter{MachineIDs: ids, ActiveSince: baseTime.Add(4 * time.Minute), PerPage: 100}
	all, err := s.ListAttackers(ctx, base)
	if err != nil || len(all.Rows) != 21 {
		t.Fatal(len(all.Rows), err)
	}
	sortBy := func(a, b AttackerRow, sort string) int {
		switch sort {
		case "trapped_seconds":
			return cmp.Compare(a.TrappedSeconds, b.TrappedSeconds)
		case "connections":
			return cmp.Compare(a.Connections, b.Connections)
		case "first_seen":
			return a.FirstSeen.Compare(b.FirstSeen)
		case "last_seen":
			return a.LastSeen.Compare(b.LastSeen)
		case "last_activity":
			if a.LastMeasuredActivityAt == nil || b.LastMeasuredActivityAt == nil {
				if a.LastMeasuredActivityAt == b.LastMeasuredActivityAt {
					return 0
				}
				if a.LastMeasuredActivityAt == nil {
					return -1
				}
				return 1
			}
			return a.LastMeasuredActivityAt.Compare(*b.LastMeasuredActivityAt)
		case "country":
			return cmp.Compare(a.Country, b.Country)
		case "ip":
			return cmp.Compare(a.IPAddress, b.IPAddress)
		default:
			t.Fatalf("missing independent reference for %s", sort)
		}
		return 0
	}
	check := func(f AttackerFilter) {
		t.Helper()
		var matched []AttackerRow
		ips := map[string]bool{}
		for _, r := range all.Rows {
			ts := r.LastMeasuredActivityAt
			if f.ObservationOnly {
				ts = &r.LastObservedAt
			}
			if !slices.Contains(f.MachineIDs, r.MachineID) || ts == nil || ts.Before(f.Since) || !ts.Before(f.Until) ||
				(f.Status != "" && f.Status != r.Status) || (f.CountryKey != "" && r.CountryKey != f.CountryKey) ||
				(f.Country != "" && f.Country != r.Country && f.Country != r.CountryCode) ||
				(f.ExactIP != "" && f.ExactIP != r.IPAddress) || !strings.HasPrefix(r.IPAddress, f.Search) {
				continue
			}
			matched = append(matched, r)
			ips[r.IPAddress] = true
		}
		slices.SortFunc(matched, func(a, b AttackerRow) int {
			n := sortBy(a, b, f.SortColumn)
			if f.SortDescending {
				n = -n
			}
			return cmp.Or(n, strings.Compare(a.IPAddress, b.IPAddress), cmp.Compare(a.MachineID, b.MachineID))
		})
		// Include a partial last page and an interior page counted from
		// the far end, where the reversed offset is nonzero.
		f.PerPage = 2
		last := max(1, (len(matched)+1)/2)
		pages := []int{1}
		if last > 3 {
			pages = append(pages, last-1)
		}
		if last > 1 {
			pages = append(pages, last)
		}
		for _, page := range pages {
			f.Page = page
			start := (f.Page - 1) * f.PerPage
			want := matched[start:min(start+f.PerPage, len(matched))]
			got, err := s.ListAttackers(ctx, f)
			if err != nil || got.Total != len(matched) || got.DistinctIPs != len(ips) || !reflect.DeepEqual(got.Rows, want) {
				t.Fatalf("filter %+v: got %+v %v, want %d/%d %+v", f, got, err, len(matched), len(ips), want)
			}
		}
	}
	base.Since = baseTime
	base.Until = baseTime.Add(6 * time.Minute) // exclude the newest address
	for column := range attackerSortColumns {
		for _, desc := range []bool{false, true} {
			for _, observed := range []bool{false, true} {
				for _, status := range []string{"", StatusTrapped, StatusGaveUp, "unknown"} {
					for _, country := range []string{"", "code:DE", "name:france", "DE", "Germany"} {
						for _, ip := range []string{"", "192.0.2.", "2001:db8::1"} {
							f := base
							f.SortColumn, f.SortDescending, f.ObservationOnly, f.Status = column, desc, observed, status
							if strings.Contains(country, ":") {
								f.CountryKey = country
							} else {
								f.Country = country
							}
							if ip == "192.0.2." {
								f.Search = ip
							} else {
								f.ExactIP = ip
							}
							for _, machines := range [][]int64{ids[:1], {ids[2], ids[0], ids[1]}} {
								f.MachineIDs = machines
								check(f)
							}
						}
					}
				}
			}
		}
	}
}

// Interpose only in the test reader. Commit a real write on a separate open
// connection after the count finishes and before fetching any page rows.
type pageConnector struct {
	driver.Connector
	write func() error
}
type pageConn struct {
	driver.Conn
	write func() error
}

func (c pageConnector) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := c.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return pageConn{conn, c.write}, nil
}
func (c pageConn) BeginTx(ctx context.Context, opts driver.TxOptions) (driver.Tx, error) {
	return c.Conn.(driver.ConnBeginTx).BeginTx(ctx, opts)
}
func (c pageConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	if strings.Contains(q, "AS page_keys") {
		if err := c.write(); err != nil {
			return nil, err
		}
	}
	return c.Conn.(driver.QueryerContext).QueryContext(ctx, q, args)
}

func TestAttackerPageSnapshotDuringWrites(t *testing.T) {
	writer, path := newStore(t)
	ctx := t.Context()
	m := createMachine(t, writer, "test")
	for i := 1; i <= 5; i++ {
		applyScrape(t, writer, ScrapeDelta{MachineID: m.ID, At: baseTime.Add(time.Duration(i) * time.Minute), Attackers: []AttackerDelta{
			{IPAddress: fmt.Sprintf("192.0.2.%d", i), Connections: int64(i), Active: true},
		}})
	}
	f := AttackerFilter{MachineIDs: []int64{m.ID}, Page: 3, PerPage: 2, SortColumn: "connections", SortDescending: true, Since: baseTime, Until: baseTime.Add(time.Hour)}
	read := func(db *Store) AttackerPage {
		t.Helper()
		p, err := db.ListAttackers(ctx, f)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	for _, op := range []string{"scrape", "prune"} {
		before := read(writer)
		base, err := sqlite.NewConnector(dataSource(path))
		if err != nil {
			t.Fatal(err)
		}
		commits := 0
		reader := &Store{database: sql.OpenDB(pageConnector{base, func() error {
			commits++
			if op == "scrape" {
				return writer.ApplyScrape(ctx, ScrapeDelta{MachineID: m.ID, At: baseTime.Add(10 * time.Minute), Attackers: []AttackerDelta{
					{IPAddress: "192.0.2.1", Connections: 10, Active: true}, {IPAddress: "2001:db8::6", Connections: 1, Active: true},
				}})
			}
			_, err := writer.Prune(ctx, baseTime.Add(4*time.Minute))
			return err
		}})}
		t.Cleanup(func() { reader.Close() })
		during := read(reader)
		after := read(writer)
		if commits != 1 || !reflect.DeepEqual(before, during) || after.Total == before.Total || reflect.DeepEqual(after.Rows, before.Rows) {
			t.Fatalf("%s changed the open page or failed to update the next read: before=%+v during=%+v after=%+v", op, before, during, after)
		}
		if op == "prune" && (after.Total != 4 || len(after.Rows) != 0) {
			t.Fatalf("expired page: %+v", after)
		}
	}
}
