//go:build dashboardbench

// Disposable fixture and SQLite profiling for the opt-in HTTP benchmark.
// This file is excluded from normal builds and tests.
package store

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"strings"
	"sync"
	"time"

	"modernc.org/sqlite"
)

// DashboardProbe measures each direct SELECT from dispatch through row close.
// It records no query text, bind arguments or response data.
type DashboardProbe struct {
	driver.Connector
	mu        sync.Mutex
	durations []time.Duration
	// Optional comparison at the driver boundary, set before a serial read.
	page *PageProbe
}

func (p *DashboardProbe) Take() []time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	d := p.durations
	p.durations = nil
	return d
}

type sqliteConn interface {
	driver.Conn
	driver.ConnBeginTx
	driver.ConnPrepareContext
	driver.ExecerContext
	driver.QueryerContext
	driver.Pinger
	driver.SessionResetter
	driver.Validator
}

type measuredConn struct {
	sqliteConn
	probe *DashboardProbe
}

func (p *DashboardProbe) Connect(ctx context.Context) (driver.Conn, error) {
	conn, err := p.Connector.Connect(ctx)
	if err != nil {
		return nil, err
	}
	return measuredConn{conn.(sqliteConn), p}, nil
}

type measuredRows struct {
	driver.Rows
	finish func()
}

func (r *measuredRows) Close() error {
	defer r.finish()
	return r.Rows.Close()
}

func (c measuredConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	if strings.Contains(q, "AS page_keys") {
		c.probe.mu.Lock()
		page := c.probe.page
		c.probe.mu.Unlock()
		if page != nil {
			var err error
			q, args, err = page.statement(q, args)
			if err != nil {
				return nil, err
			}
		}
	}
	start := time.Now()
	rows, err := c.sqliteConn.QueryContext(ctx, q, args)
	if err != nil {
		return nil, err
	}
	return &measuredRows{rows, func() {
		elapsed := time.Since(start)
		c.probe.mu.Lock()
		c.probe.durations = append(c.probe.durations, elapsed)
		c.probe.mu.Unlock()
	}}, nil
}

// ProfileDashboard replaces the idle connections of a freshly migrated test
// store. Keep the production DSN, pool limits and registered SQL functions.
func (s *Store) ProfileDashboard(path string) (*DashboardProbe, error) {
	base, err := sqlite.NewConnector(dataSource(path))
	if err != nil {
		return nil, err
	}
	if err = s.Close(); err != nil {
		return nil, err
	}
	p := &DashboardProbe{Connector: base}
	s.database = sql.OpenDB(p)
	s.database.SetMaxOpenConns(maxOpenConnections)
	s.database.SetMaxIdleConns(maxIdleConnections)
	return p, s.database.Ping()
}

// SeedDashboardRows spreads activity over 90 days on ten existing machines.
// A fifth of rows share IPs across machines. Include IPv4, IPv6, undated
// imports, name aliases, missing geography and partially covered rollups.
func (s *Store) SeedDashboardRows(size int, end time.Time) error {
	tx, err := s.database.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for start := 0; start < size; start += 10000 {
		_, err = tx.Exec(`WITH RECURSIVE seq(n) AS (VALUES(?) UNION ALL SELECT n+1 FROM seq WHERE n+1<?),
			fixture AS (SELECT n, CASE WHEN n%5=0 THEN n/10 ELSE n+? END AS ip,
			    ?-60-((n*101)%129600)*60 AS stamp, n%37=0 AS imported FROM seq)
			INSERT INTO attackers(machine_id,ip_address,first_seen,last_seen,last_activity_at,last_observed_at,
				last_measured_activity_at,connections,trapped_seconds,country,country_code,location,
				latitude,longitude,has_undated_history,first_observation_known)
			SELECT CASE WHEN n%2=0 THEN 1 ELSE 2+(n%18)/2 END,
			    CASE WHEN ip<256 THEN printf('192.0.2.%d',ip)
			         WHEN ip<65536 THEN printf('2001:db8::%x',ip)
			         ELSE printf('2001:db8::%x:%x',ip>>16,ip&65535) END,
			    stamp-60,stamp,CASE WHEN imported THEN 0 ELSE stamp END,stamp,
			    CASE WHEN NOT imported THEN stamp END,n%1000,n%1000,
			    CASE n%4 WHEN 0 THEN 'Germany' WHEN 1 THEN 'Deutschland' WHEN 2 THEN 'United States' ELSE '' END,
			    CASE n%4 WHEN 0 THEN 'DE' WHEN 1 THEN 'de' WHEN 2 THEN 'US' ELSE '' END,
			    CASE WHEN n%10=0 THEN '' ELSE 'Fixture city' END,
			    CASE WHEN n%4<3 THEN 50.0 END,CASE WHEN n%4<3 THEN 10.0 END,imported,1 FROM fixture`,
			start, min(start+10000, size), size, end.Unix())
		if err != nil {
			return err
		}
	}
	_, err = tx.Exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1440)
	    INSERT INTO machine_rollups(machine_id,bucket,opens,bytes_sent,trapped_seconds)
	    SELECT id,?-n*60,2,100,12 FROM machines CROSS JOIN seq WHERE n%11!=0`, end.Unix())
	if err != nil {
		return err
	}
	_, err = tx.Exec(`INSERT INTO scrape_coverage(machine_id,bucket,covered_seconds,attempts,successes)
		SELECT machine_id,bucket,60,4,4 FROM machine_rollups`)
	if err != nil {
		return err
	}
	_, err = tx.Exec(`UPDATE machine_totals SET opens=5000,bytes_sent=200000,trapped_seconds=24000`)
	if err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	var n int
	if err = s.database.QueryRow("SELECT COUNT(*) FROM attackers").Scan(&n); err != nil {
		return err
	}
	if n != size {
		return fmt.Errorf("got %d rows, want %d", n, size)
	}
	_, err = s.database.Exec("PRAGMA wal_checkpoint(TRUNCATE)")
	return err
}

// PageProbe compares the former forward OFFSET and an adjacent-page seek
// with production. It only accepts the profile's fixed 90-day ranking query.
// Session, filters, exact counts, joins and response handling remain real.
type PageProbe struct {
	Offset       int
	AfterIP      string
	AfterMachine int64
	AfterSeconds float64
}

func (p *DashboardProbe) ComparePage(page *PageProbe) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.page = page
}

func (p PageProbe) statement(q string, args []driver.NamedValue) (string, []driver.NamedValue, error) {
	where := " WHERE attackers.machine_id IN (" + placeholders(10) + ") AND attackers.last_measured_activity_at >= ? AND attackers.last_measured_activity_at < ?"
	forward := orderedAttackerPage(where, "trapped_seconds", "DESC", false)
	if len(args) != 14 || (q != forward && q != orderedAttackerPage(where, "trapped_seconds", "DESC", true)) {
		return "", nil, fmt.Errorf("unexpected page query in profile")
	}
	args[len(args)-1].Value = int64(p.Offset)
	if p.AfterIP == "" {
		return forward, args, nil
	}
	where += " AND (attackers.trapped_seconds < ? OR (attackers.trapped_seconds = ? AND (attackers.ip_address, attackers.machine_id) > (?, ?)))"
	limit := args[len(args)-2].Value
	args = args[:len(args)-2]
	for _, v := range []driver.Value{p.AfterSeconds, p.AfterSeconds, p.AfterIP, p.AfterMachine, limit, int64(0)} {
		args = append(args, driver.NamedValue{Ordinal: len(args) + 1, Value: v})
	}
	return orderedAttackerPage(where, "trapped_seconds", "DESC", false), args, nil
}
