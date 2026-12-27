package store

import (
	"context"
	"database/sql"
	"endlessh-dashboard/internal/ipidentity"
	"errors"
	"fmt"
	"math"
	"strings"
	"time"
)

// StatusTrapped means the client's trapped time was still growing at the last scrape.
const (
	StatusTrapped = "trapped"
	StatusGaveUp  = "gave_up"
)

type Overview struct {
	TimeWastedSeconds      float64
	TimeWastedDeltaSeconds float64
	AttackersTrapped       int64
	AttackersTrappedDelta  int64
	BytesSent              int64
	BytesSentDelta         int64
	TrappedNow             int64
	MachineCount           int
	// UniqueAttackers counts the addresses seen inside the window, unlike
	// AttackersTrapped, which counts every address still inside the retention
	// window, and AttackersTrappedDelta, which counts only the ones first met
	// in the display window.
	UniqueAttackers int64
	Countries       int
	Geography       GeographyCoverage
}

// GeographyCoverage counts measured activity before grouping places or
// limiting results. An IP is covered if any selected row has the given field.
type GeographyCoverage struct {
	Rows           int64
	CountryIPs     int64
	CountryRows    int64
	CoordinateIPs  int64
	CoordinateRows int64
}

type SeriesPoint struct {
	At              time.Time
	To              time.Time
	Coverage        string
	ObservedSeconds float64
	Attempts        int64
	Successes       int64
	UncertainFrom   *time.Time
	UncertainTo     *time.Time
	Partial         bool
	TrappedSeconds  float64
	Opens           int64
	BytesSent       int64
}

type AttackerRow struct {
	MachineID              int64
	MachineName            string
	IPAddress              string
	Country                string
	CountryCode            string
	CountryKey             string
	Geohash                string
	Location               string
	ISP                    string
	Latitude               *float64
	Longitude              *float64
	FirstSeen              time.Time
	LastSeen               time.Time
	LastObservedAt         time.Time
	LastMeasuredActivityAt *time.Time
	HasUndatedHistory      bool
	FirstObservationKnown  bool
	Connections            int64
	TrappedSeconds         float64
	Status                 string
}

type AttackerFilter struct {
	MachineIDs      []int64
	Since           time.Time
	Country         string
	CountryKey      string
	Status          string
	Search          string
	ExactIP         string // Canonical address for an investigation link.
	SortColumn      string
	SortDescending  bool
	Page            int
	PerPage         int
	SkipCounts      bool // Only fetch the ranked rows. Total and DistinctIPs are unset.
	ActiveSince     time.Time
	ObservationOnly bool
	Until           time.Time
}

type AttackerPage struct {
	DistinctIPs int
	Total       int
	Page        int
	PerPage     int
	Rows        []AttackerRow
}

// GeoPoint is one bubble on the map: every attacker whose coordinate rounds to
// the same place, counted once each however many machines saw it.
type GeoPoint struct {
	CountryKey     string
	Latitude       float64
	Longitude      float64
	Country        string
	CountryCode    string
	Attackers      int
	Connections    int64
	TrappedSeconds float64
}

// CountryTotal is one row of the country breakdown beside the map.
type CountryTotal struct {
	CountryKey  string
	Country     string
	CountryCode string
	Attackers   int
	Connections int64
}

// MissingLocation is one address the backfill worker still has to place. The
// machine is whichever one saw the address, carried for the log: geography
// belongs to the address, not to the machine that met it.
type MissingLocation struct {
	MachineID int64
	IPAddress string
}

// AttackerLocation is what a resolver established about an address, ready to be
// written to every row holding it. Empty fields and a nil coordinate mean "this
// resolver did not know", never "erase what is stored".
type AttackerLocation struct {
	Country     string
	CountryCode string
	Location    string
	ISP         string
	Latitude    *float64
	Longitude   *float64
}

// attackerColumns is the row shape both attacker reads share, in the order
// scanAttackerRow expects.
const attackerColumns = `attackers.machine_id, machines.name, attackers.ip_address,
		attackers.country, attackers.country_code, COALESCE(` + countryKeySQL + `, ''), attackers.geohash,
		attackers.location, attackers.isp, attackers.latitude, attackers.longitude,
		attackers.first_seen, attackers.last_seen, attackers.last_activity_at,
		attackers.connections, attackers.trapped_seconds, attackers.last_observed_at, attackers.last_measured_activity_at, attackers.has_undated_history, attackers.first_observation_known`

// geoPointDecimalPlaces rounds coordinates to about eleven kilometres, so one
// city is one bubble instead of a smear of near-identical points.
const geoPointDecimalPlaces = 1

// maxGeoPoints caps the map payload. Bubbles are grouped by a rounded
// coordinate, so the number of them grows with how many distinct places have
// attacked — without a ceiling, a long-lived public tarpit would send a larger
// map on every refresh forever. Ordering is busiest-first, so the cap drops the
// quietest tail, and 500 overlapping bubbles already saturate a world map.
const maxGeoPoints = 500

// maxCountryTotals bounds summaries, including arbitrary name-only fallback groups.
const maxCountryTotals = 300

var attackerSortColumns = map[string]string{
	"trapped_seconds": "trapped_seconds",
	"last_seen":       "last_seen",
	"last_activity":   "last_measured_activity_at",
	"first_seen":      "first_seen",
	"connections":     "connections",
	"ip":              "ip_address",
	"country":         "country",
}

const defaultAttackerSort = "trapped_seconds"

func (s *Store) Overview(ctx context.Context, machineIDs []int64, since, activeSince time.Time, until ...time.Time) (Overview, error) {
	return s.overview(ctx, machineIDs, MinuteBoundary(since), activeSince, optionalUntil(until), false)
}

// CompactOverview leaves the two retained-population fields and both rollup
// deltas unset. Window deltas on the dashboard use chart buckets instead.
func (s *Store) CompactOverview(ctx context.Context, machineIDs []int64, since, activeSince time.Time, until ...time.Time) (Overview, error) {
	return s.overview(ctx, machineIDs, MinuteBoundary(since), activeSince, optionalUntil(until), true)
}

func (s *Store) overview(ctx context.Context, machineIDs []int64, since, activeSince, end time.Time, compact bool) (Overview, error) {
	overview := Overview{MachineCount: len(machineIDs)}
	if len(machineIDs) == 0 {
		return overview, nil
	}
	machineFilter := "machine_id IN (" + placeholders(len(machineIDs)) + ")"
	args := int64Args(machineIDs)

	// Time and bytes are lifetime figures kept in machine_totals, so they survive
	// retention pruning. The attacker count is a set cardinality, which cannot be
	// carried that way, so it is counted from the rows still retained — and
	// counted DISTINCT, so one IP hitting three machines is one attacker.
	lifetime := s.database.QueryRowContext(ctx,
		`SELECT COALESCE(SUM(trapped_seconds), 0), COALESCE(SUM(bytes_sent), 0)
		 FROM machine_totals WHERE `+machineFilter, args...)
	if err := lifetime.Scan(&overview.TimeWastedSeconds, &overview.BytesSent); err != nil {
		return Overview{}, fmt.Errorf("overview totals: %w", err)
	}

	rangeArgs := withArg(args, since.Unix())
	if !end.IsZero() {
		rangeArgs = append(rangeArgs, end.Unix())
	}
	if !compact {
		distinct := s.database.QueryRowContext(ctx,
			`SELECT COUNT(DISTINCT ip_address) FROM attackers WHERE `+machineFilter, args...)
		if err := distinct.Scan(&overview.AttackersTrapped); err != nil {
			return Overview{}, fmt.Errorf("overview attackers: %w", err)
		}
		upper, newUpper := "", ""
		if !end.IsZero() {
			upper = " AND bucket < ?"
			newUpper = " AND MIN(first_seen) < ?"
		}
		windowed := s.database.QueryRowContext(ctx, `SELECT COALESCE(SUM(trapped_seconds),0),COALESCE(SUM(bytes_sent),0) FROM machine_rollups WHERE `+machineFilter+` AND bucket >= ?`+upper, rangeArgs...)
		if err := windowed.Scan(&overview.TimeWastedDeltaSeconds, &overview.BytesSentDelta); err != nil {
			return Overview{}, fmt.Errorf("overview window: %w", err)
		}
		newAttackers := s.database.QueryRowContext(ctx, `SELECT COUNT(*) FROM (SELECT ip_address FROM attackers WHERE `+machineFilter+` GROUP BY ip_address HAVING MIN(first_seen)>=? AND MIN(first_observation_known)=1`+newUpper+`)`, rangeArgs...)
		if err := newAttackers.Scan(&overview.AttackersTrappedDelta); err != nil {
			return Overview{}, fmt.Errorf("overview new attackers: %w", err)
		}
	}

	trappedNow := s.database.QueryRowContext(ctx,
		`SELECT COUNT(DISTINCT ip_address) FROM attackers WHERE `+machineFilter+` AND last_activity_at >= ?`,
		withArg(args, activeSince.Unix())...)
	if err := trappedNow.Scan(&overview.TrappedNow); err != nil {
		return Overview{}, fmt.Errorf("overview trapped now: %w", err)
	}

	// The map and country chart can each include the same IP in multiple
	// groups. Count covered IPs directly over the same rows as the denominator.
	activityUpper := ""
	if !end.IsZero() {
		activityUpper = " AND last_measured_activity_at < ?"
	}
	inWindow := s.database.QueryRowContext(ctx, `
		SELECT COUNT(DISTINCT ip_address), COUNT(DISTINCT country_key), COUNT(*),
		       COUNT(DISTINCT ip_address) FILTER (WHERE country_key IS NOT NULL), COUNT(country_key),
		       COUNT(DISTINCT ip_address) FILTER (WHERE placed), COUNT(*) FILTER (WHERE placed)
		FROM (
			SELECT ip_address, `+countryKeySQL+` AS country_key,
			       latitude IS NOT NULL AND longitude IS NOT NULL AS placed
			FROM attackers WHERE `+machineFilter+` AND last_measured_activity_at >= ?`+activityUpper+`
		)`, rangeArgs...)
	geo := &overview.Geography
	if err := inWindow.Scan(&overview.UniqueAttackers, &overview.Countries, &geo.Rows,
		&geo.CountryIPs, &geo.CountryRows, &geo.CoordinateIPs, &geo.CoordinateRows); err != nil {
		return Overview{}, fmt.Errorf("overview window attackers: %w", err)
	}

	return overview, nil
}

// TrappedNowByMachine powers the per-machine health strip: how many attackers
// each machine is holding right now, for every machine, whatever the dashboard
// is currently filtered to.
//
// This counts one attacker once per machine, so an address hitting three
// machines is counted on all three. Overview.TrappedNow counts the same moment
// DISTINCT across the selected machines, where that address is one attacker. The
// two therefore disagree by design whenever an address spans machines, and
// summing these cards is not meant to reproduce the headline figure.
//
// The DISTINCT is redundant today — the attackers primary key is
// (machine_id, ip_address), so a machine cannot hold an address twice, and the
// query plan is identical either way — but it states the intent, and it keeps
// this count from silently diverging from the headline if that key ever gains a
// column such as the local port.
func (s *Store) TrappedNowByMachine(ctx context.Context, activeSince time.Time) (map[int64]int, error) {
	rows, err := s.database.QueryContext(ctx,
		`SELECT machine_id, COUNT(DISTINCT ip_address) FROM attackers WHERE last_activity_at >= ? GROUP BY machine_id`,
		activeSince.Unix())
	if err != nil {
		return nil, fmt.Errorf("trapped now by machine: %w", err)
	}
	defer rows.Close()

	counts := map[int64]int{}
	for rows.Next() {
		var (
			machineID int64
			count     int
		)
		if err := rows.Scan(&machineID, &count); err != nil {
			return nil, err
		}
		counts[machineID] = count
	}
	return counts, rows.Err()
}

// VisitTimeSeries yields the unfiltered chart points in machine and then
// bucket order, including gaps. A summary can fold them without retaining a
// dense chart or inventing its own rules for clipped buckets and coverage.
func (s *Store) VisitTimeSeries(ctx context.Context, machines []Machine, span TimeRange, bucketSeconds int, visit func(SeriesPoint)) error {
	return s.VisitChartSeries(ctx, machines, span, bucketSeconds, "", func(_ int, p SeriesPoint) error {
		visit(p)
		return nil
	})
}

// VisitChartSeries visits one source point at a time in machine and then
// bucket order. Limit the sparse lookup table and SQL parameter count, even
// for 90 days of five-minute buckets. All batches use one read snapshot.
func (s *Store) VisitChartSeries(ctx context.Context, machines []Machine, span TimeRange, bucketSeconds int, port string, visit func(int, SeriesPoint) error) error {
	if len(machines) == 0 {
		return nil
	}
	if port != "" {
		if err := ValidatePort(port); err != nil {
			return err
		}
	}
	if bucketSeconds < 60 || bucketSeconds%60 != 0 {
		return fmt.Errorf("chart bucket must be a whole number of minutes")
	}
	if span.To.Before(span.From) {
		return fmt.Errorf("range end precedes start")
	}
	span = NewTimeRange(span.From, span.To)
	from, to := span.From, span.To
	if from.Equal(to) {
		return nil
	}
	width := int64(bucketSeconds)
	buckets := (to.Unix()-1)/width - from.Unix()/width + 1
	batchSize := min(512, max(1, int(32768/buckets)))
	tx, err := s.database.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return err
	}
	defer tx.Rollback()
	firstBucket := from.Unix() / width * width
	for offset := 0; offset < len(machines); offset += batchSize {
		limit := min(offset+batchSize, len(machines))
		batch := machines[offset:limit]
		values, err := readSeriesBatch(ctx, tx, batch, span, bucketSeconds, port)
		if err != nil {
			return err
		}
		// Once the final rows are in memory, return the connection before
		// expanding gaps and folding points. Most requests need one batch.
		if limit == len(machines) {
			if err := tx.Commit(); err != nil {
				return err
			}
		}
		for i, machine := range batch {
			if err := ctx.Err(); err != nil {
				return err
			}
			for bucket := firstBucket; bucket < to.Unix(); bucket += width {
				point := values[bucketKey{machine.ID, bucket}]
				start := time.Unix(bucket, 0).UTC()
				end := start.Add(time.Duration(bucketSeconds) * time.Second)
				point.At = start
				point.To = end
				if point.At.Before(from) {
					point.At = from
					point.Partial = true
				}
				if point.To.After(to) {
					point.To = to
					point.Partial = true
				}
				point.Coverage = "unknown"
				if point.ObservedSeconds > 0 || point.Attempts > 0 {
					point.Coverage = "incomplete"
				}
				if point.ObservedSeconds+0.000001 >= point.To.Sub(point.At).Seconds() {
					point.Coverage = "complete"
				}
				if err := visit(offset+i, point); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

type bucketKey struct {
	machineID int64
	bucket    int64
}

func readSeriesBatch(ctx context.Context, tx *sql.Tx, machines []Machine, span TimeRange, bucketSeconds int, port string) (map[bucketKey]SeriesPoint, error) {
	from, to := span.From, span.To
	machineIDs := make([]int64, len(machines))
	for index, machine := range machines {
		machineIDs[index] = machine.ID
	}
	args := append(int64Args(machineIDs), from.Unix(), to.Unix())
	table, coverageTable, portWhere := "machine_rollups", "scrape_coverage", ""
	if port != "" {
		table, coverageTable, portWhere = "port_rollups", "port_rollups", " AND port=?"
		args = append(args, port)
	}
	rows, err := tx.QueryContext(ctx,
		`SELECT machine_id,
				bucket / ? * ? AS aligned,
				SUM(trapped_seconds), SUM(opens), SUM(bytes_sent)
		 FROM `+table+`
		 WHERE machine_id IN (`+placeholders(len(machineIDs))+`) AND bucket >= ? AND bucket < ?`+portWhere+`
		 GROUP BY machine_id, aligned`,
		append([]any{bucketSeconds, bucketSeconds}, args...)...)
	if err != nil {
		return nil, fmt.Errorf("time series: %w", err)
	}
	defer rows.Close()

	values := map[bucketKey]SeriesPoint{}
	for rows.Next() {
		var (
			machineID int64
			bucket    int64
			point     SeriesPoint
		)
		if err := rows.Scan(&machineID, &bucket, &point.TrappedSeconds, &point.Opens, &point.BytesSent); err != nil {
			return nil, err
		}
		values[bucketKey{machineID, bucket}] = point
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	rows.Close()
	coverageRows, err := tx.QueryContext(ctx, `SELECT machine_id,bucket / ? * ?,SUM(covered_seconds),SUM(attempts),SUM(successes),MIN(uncertain_from),MAX(uncertain_to)
 FROM `+coverageTable+` WHERE machine_id IN (`+placeholders(len(machineIDs))+`) AND bucket>=? AND bucket<?`+portWhere+` GROUP BY machine_id,bucket / ?`, append(append([]any{bucketSeconds, bucketSeconds}, args...), bucketSeconds)...)
	if err != nil {
		return nil, err
	}
	for coverageRows.Next() {
		var id, b int64
		var seconds float64
		var attempts, successes int64
		var low, high sql.NullInt64
		if err = coverageRows.Scan(&id, &b, &seconds, &attempts, &successes, &low, &high); err != nil {
			break
		}
		key := bucketKey{id, b}
		p := values[key]
		p.ObservedSeconds = seconds
		p.Attempts = attempts
		p.Successes = successes
		p.UncertainFrom = timeFromNullable(low)
		p.UncertainTo = timeFromNullable(high)
		values[key] = p
	}
	if err == nil {
		err = coverageRows.Err()
	}
	coverageRows.Close()
	if err != nil {
		return nil, err
	}

	return values, nil
}

// RecentActivityByMachine returns the trapped seconds each machine recorded in
// the last `buckets` buckets of `bucketSeconds`, oldest first, for every machine
// in one query. Each slice is dense: exactly `buckets` values, zero where no
// traffic landed. A machine with no rows at all is absent from the map.
func (s *Store) RecentActivityByMachine(ctx context.Context, now time.Time, bucketSeconds, buckets int) (map[int64][]float64, error) {
	if bucketSeconds <= 0 || buckets <= 0 {
		return nil, nil
	}

	newestBucket := now.Unix() / int64(bucketSeconds) * int64(bucketSeconds)
	oldestBucket := newestBucket - int64(buckets-1)*int64(bucketSeconds)
	// Same upper bound as TimeSeries: the filter runs against the per-minute
	// rollup key, so it has to reach the end of the newest wide bucket instead of
	// the single minute that happens to align with it.
	lastMinuteInRange := newestBucket + int64(bucketSeconds) - 1

	rows, err := s.database.QueryContext(ctx,
		`SELECT machine_id, bucket / ? * ? AS aligned, SUM(trapped_seconds)
		 FROM machine_rollups
		 WHERE bucket >= ? AND bucket <= ?
		 GROUP BY machine_id, aligned`,
		bucketSeconds, bucketSeconds, oldestBucket, lastMinuteInRange)
	if err != nil {
		return nil, fmt.Errorf("recent activity by machine: %w", err)
	}
	defer rows.Close()

	activity := map[int64][]float64{}
	for rows.Next() {
		var (
			machineID      int64
			alignedBucket  int64
			trappedSeconds float64
		)
		if err := rows.Scan(&machineID, &alignedBucket, &trappedSeconds); err != nil {
			return nil, err
		}
		series, ok := activity[machineID]
		if !ok {
			series = make([]float64, buckets)
			activity[machineID] = series
		}
		series[(alignedBucket-oldestBucket)/int64(bucketSeconds)] = trappedSeconds
	}
	return activity, rows.Err()
}

func (s *Store) ListAttackers(ctx context.Context, filter AttackerFilter) (AttackerPage, error) {
	page := AttackerPage{Page: filter.Page, PerPage: filter.PerPage}
	if len(filter.MachineIDs) == 0 {
		return page, nil
	}

	conditions := []string{"attackers.machine_id IN (" + placeholders(len(filter.MachineIDs)) + ")"}
	args := int64Args(filter.MachineIDs)

	if !filter.Since.IsZero() {
		column := "attackers.last_measured_activity_at"
		if filter.ObservationOnly {
			column = "attackers.last_observed_at"
		}
		conditions = append(conditions, column+" >= ?")
		args = append(args, MinuteBoundary(filter.Since).Unix())
	}
	if !filter.Until.IsZero() {
		column := "attackers.last_measured_activity_at"
		if filter.ObservationOnly {
			column = "attackers.last_observed_at"
		}
		conditions = append(conditions, column+" < ?")
		args = append(args, MinuteBoundary(filter.Until).Unix())
	}
	// Stable keys take precedence; keep the original name/code filter for clients.
	if filter.CountryKey != "" {
		conditions = append(conditions, "("+countryKeySQL+") = ?")
		args = append(args, filter.CountryKey)
	} else if filter.Country != "" {
		conditions = append(conditions, "(attackers.country = ? OR attackers.country_code = ?)")
		args = append(args, filter.Country, filter.Country)
	}
	if filter.ExactIP != "" {
		conditions = append(conditions, "attackers.ip_address = ?")
		args = append(args, filter.ExactIP)
	} else if filter.Search != "" {
		conditions = append(conditions, "attackers.ip_address LIKE ?")
		search := filter.Search
		if canonical, err := ipidentity.Canonical(search); err == nil {
			search = canonical
		}
		args = append(args, escapeLikePrefix(search)+"%")
	}
	switch filter.Status {
	case "unknown":
		conditions = append(conditions, "attackers.last_measured_activity_at IS NULL")
	case StatusTrapped:
		conditions = append(conditions, "attackers.last_activity_at >= ?")
		args = append(args, filter.ActiveSince.Unix())
	case StatusGaveUp:
		conditions = append(conditions, "attackers.last_activity_at < ? AND attackers.last_measured_activity_at IS NOT NULL")
		args = append(args, filter.ActiveSince.Unix())
	}
	where := " WHERE " + strings.Join(conditions, " AND ")

	// Count and select from the same SQLite snapshot. A commit between the
	// two statements must not change the position counted from the end.
	query := s.database.QueryContext
	if !filter.SkipCounts {
		tx, err := s.database.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
		if err != nil {
			return AttackerPage{}, fmt.Errorf("begin attacker page: %w", err)
		}
		defer tx.Rollback()
		query = tx.QueryContext
		if err := tx.QueryRowContext(ctx,
			"SELECT COUNT(*),COUNT(DISTINCT ip_address) FROM attackers"+where, args...).Scan(&page.Total, &page.DistinctIPs); err != nil {
			return AttackerPage{}, fmt.Errorf("count attackers: %w", err)
		}
	}

	// The store also accepts an omitted page as page one. Never let a large
	// but valid page number wrap the offset back into the result.
	index := max(1, filter.Page) - 1
	if filter.PerPage <= 0 || index > math.MaxInt/filter.PerPage {
		return page, nil
	}
	limit, offset := filter.PerPage, index*filter.PerPage
	reverse := false
	if !filter.SkipCounts {
		if offset >= page.Total {
			return page, nil
		}
		limit = min(limit, page.Total-offset)
		if tail := page.Total - offset - limit; tail < offset {
			offset, reverse = tail, true
		}
	}

	sortColumn, ok := attackerSortColumns[filter.SortColumn]
	if !ok {
		sortColumn = attackerSortColumns[defaultAttackerSort]
	}
	direction := "ASC"
	if filter.SortDescending {
		direction = "DESC"
	}

	rows, err := query(ctx, orderedAttackerPage(where, sortColumn, direction, reverse),
		append(args, limit, offset)...)
	if err != nil {
		return AttackerPage{}, fmt.Errorf("list attackers: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		row, lastActivityAt, err := scanAttackerRow(rows)
		if err != nil {
			return AttackerPage{}, err
		}
		row.Status = StatusGaveUp
		if row.LastMeasuredActivityAt == nil {
			row.Status = "unknown"
		}
		if row.LastMeasuredActivityAt != nil && lastActivityAt >= filter.ActiveSince.Unix() {
			row.Status = StatusTrapped
		}
		page.Rows = append(page.Rows, row)
	}
	return page, rows.Err()
}

// Sort narrow keys before joining details to reduce large-OFFSET sort width.
// Keep the final order explicit across joins. Fragments use allowlisted sorts.
// Only the inner selection changes. Reverse every component, including ties
// and SQLite's NULL ordering, then return the rows in the requested order.
func orderedAttackerPage(where, sortColumn, direction string, reverse bool) string {
	primary, tie := direction, "ASC"
	if reverse {
		primary, tie = "ASC", "DESC"
		if direction == "ASC" {
			primary = "DESC"
		}
	}
	return `SELECT ` + attackerColumns + `
		 FROM (SELECT attackers.machine_id, attackers.ip_address, attackers.` + sortColumn + ` AS sort_value
		 FROM attackers` + where + `
		 ORDER BY attackers.` + sortColumn + ` ` + primary + `, attackers.ip_address ` + tie + `, attackers.machine_id ` + tie + `
		 LIMIT ? OFFSET ?) AS page_keys
		 JOIN attackers ON attackers.machine_id=page_keys.machine_id AND attackers.ip_address=page_keys.ip_address
		 JOIN machines ON machines.id=attackers.machine_id
		 ORDER BY page_keys.sort_value ` + direction + `, page_keys.ip_address ASC, page_keys.machine_id ASC`
}

// LatestAttacker returns the IP with the latest measured positive counter delta.
// Observation-only imports are excluded; status requires a separate threshold.
func (s *Store) LatestAttacker(ctx context.Context, machineIDs []int64) (AttackerRow, bool, error) {
	if len(machineIDs) == 0 {
		return AttackerRow{}, false, nil
	}
	row, _, err := scanAttackerRow(s.database.QueryRowContext(ctx,
		`SELECT `+attackerColumns+`
		 FROM attackers
		 JOIN machines ON machines.id = attackers.machine_id
		 WHERE attackers.machine_id IN (`+placeholders(len(machineIDs))+`)
		 AND attackers.last_measured_activity_at IS NOT NULL
 ORDER BY attackers.last_measured_activity_at DESC, attackers.ip_address ASC, attackers.machine_id ASC
		 LIMIT 1`, int64Args(machineIDs)...))
	if errors.Is(err, sql.ErrNoRows) {
		return AttackerRow{}, false, nil
	}
	if err != nil {
		return AttackerRow{}, false, fmt.Errorf("latest attacker: %w", err)
	}
	return row, true, nil
}

// scanAttackerRow reads attackerColumns through the package's rowScanner, so
// the paged list and the single newest row share one column order. It also
// returns last_activity_at, which is a status input rather than a row field.
func scanAttackerRow(source rowScanner) (AttackerRow, int64, error) {
	var (
		row            AttackerRow
		latitude       sql.NullFloat64
		longitude      sql.NullFloat64
		firstSeen      int64
		lastSeen       int64
		lastActivityAt int64
		lastObserved   int64
		measuredAt     sql.NullInt64
	)
	if err := source.Scan(&row.MachineID, &row.MachineName, &row.IPAddress,
		&row.Country, &row.CountryCode, &row.CountryKey, &row.Geohash,
		&row.Location, &row.ISP, &latitude, &longitude,
		&firstSeen, &lastSeen, &lastActivityAt,
		&row.Connections, &row.TrappedSeconds, &lastObserved, &measuredAt, &row.HasUndatedHistory, &row.FirstObservationKnown); err != nil {
		return AttackerRow{}, 0, err
	}
	row.FirstSeen = time.Unix(firstSeen, 0).UTC()
	row.LastSeen = time.Unix(lastSeen, 0).UTC()
	row.LastObservedAt = time.Unix(lastObserved, 0).UTC()
	row.LastMeasuredActivityAt = timeFromNullable(measuredAt)
	row.Latitude = floatFromNullable(latitude)
	row.Longitude = floatFromNullable(longitude)
	return row, lastActivityAt, nil
}

// GeoPointsWithTruncation returns the map's bubbles: attackers with a known
// coordinate, grouped by that coordinate rounded to a city, busiest first. It
// also reports whether the display limit excluded any eligible places.
func (s *Store) GeoPointsWithTruncation(ctx context.Context, machineIDs []int64, since time.Time, until ...time.Time) ([]GeoPoint, bool, error) {
	since = MinuteBoundary(since)
	end := optionalUntil(until)
	if len(machineIDs) == 0 {
		return nil, false, nil
	}
	args := append([]any{geoPointDecimalPlaces, geoPointDecimalPlaces}, int64Args(machineIDs)...)
	// One address seen by three machines is one attacker but three sets of
	// connections, so the head count is DISTINCT and the traffic is not. The
	// labels use a deterministic representative within each country identity;
	// conflicting identities at the same coordinate remain separate bubbles.
	query := `SELECT ROUND(latitude, ?) AS bubble_latitude,
					 ROUND(longitude, ?) AS bubble_longitude,
					 ` + countryDisplaySQL + `,
					 MIN(` + countryCodeSQL + `),
					 COALESCE(` + countryKeySQL + `, ''),
					 COUNT(DISTINCT ip_address),
					 endlessh_connection_sum(connections) AS connection_total,
					 SUM(trapped_seconds) AS seconds_total
			  FROM attackers
			  WHERE machine_id IN (` + placeholders(len(machineIDs)) + `)
				AND latitude IS NOT NULL AND longitude IS NOT NULL`
	if !since.IsZero() {
		query += " AND last_measured_activity_at >= ?"
		args = append(args, since.Unix())
	}
	if !end.IsZero() {
		query += " AND last_measured_activity_at < ?"
		args = append(args, end.Unix())
	}
	// A REAL sum can be infinite even when every input is finite. Exclude
	// unrepresentable bubbles before they reach the JSON encoder or the cap.
	query += ` GROUP BY bubble_latitude, bubble_longitude, ` + countryKeySQL + `
			   HAVING connection_total IS NOT NULL AND seconds_total BETWEEN 0 AND ?
			   ORDER BY connection_total DESC, bubble_latitude ASC, bubble_longitude ASC
			   LIMIT ?`
	// Read one extra group so exactly maxGeoPoints is still a complete map.
	args = append(args, math.MaxFloat64, maxGeoPoints+1)

	rows, err := s.database.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, false, fmt.Errorf("geo points: %w", err)
	}
	defer rows.Close()

	var points []GeoPoint
	for rows.Next() {
		var point GeoPoint
		if err := rows.Scan(&point.Latitude, &point.Longitude,
			&point.Country, &point.CountryCode, &point.CountryKey,
			&point.Attackers, &point.Connections, &point.TrappedSeconds); err != nil {
			return nil, false, err
		}
		points = append(points, point)
	}
	if len(points) > maxGeoPoints {
		return points[:maxGeoPoints], true, rows.Err()
	}
	return points, false, rows.Err()
}

// CountryTotalsInRange is the breakdown beside the map: distinct attackers and
// their traffic per country, busiest first.
func (s *Store) CountryTotalsInRange(ctx context.Context, machineIDs []int64, span TimeRange, observation bool) ([]CountryTotal, error) {
	return s.countryTotals(ctx, machineIDs, span.From, span.To, observation)
}
func (s *Store) countryTotals(ctx context.Context, machineIDs []int64, since, end time.Time, observation bool) ([]CountryTotal, error) {
	since = MinuteBoundary(since)
	end = MinuteBoundary(end)
	if len(machineIDs) == 0 {
		return nil, nil
	}
	args := int64Args(machineIDs)
	query := `SELECT ` + countryDisplaySQL + `,
					 MIN(` + countryCodeSQL + `),
					 ` + countryKeySQL + `,
					 COUNT(DISTINCT ip_address),
					 endlessh_connection_sum(connections) AS connection_total
			  FROM attackers
			  WHERE machine_id IN (` + placeholders(len(machineIDs)) + `) AND (` + countryKeySQL + `) IS NOT NULL`
	if !since.IsZero() {
		column := "last_measured_activity_at"
		if observation {
			column = "last_observed_at"
		}
		query += " AND " + column + " >= ?"
		args = append(args, since.Unix())
	}
	if !end.IsZero() {
		column := "last_measured_activity_at"
		if observation {
			column = "last_observed_at"
		}
		query += " AND " + column + " < ?"
		args = append(args, end.Unix())
	}
	query += ` GROUP BY ` + countryKeySQL + `
			   HAVING connection_total IS NOT NULL
			   ORDER BY COUNT(DISTINCT ip_address) DESC, connection_total DESC, ` + countryKeySQL + ` ASC
			   LIMIT ?`
	args = append(args, maxCountryTotals)

	rows, err := s.database.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("country totals: %w", err)
	}
	defer rows.Close()

	var totals []CountryTotal
	for rows.Next() {
		var total CountryTotal
		if err := rows.Scan(&total.Country, &total.CountryCode, &total.CountryKey, &total.Attackers, &total.Connections); err != nil {
			return nil, err
		}
		totals = append(totals, total)
	}
	return totals, rows.Err()
}

// setAttackerLocation writes a resolved place to every machine's copy of that
// address: geography is a property of the address, not of the machine that
// happened to see it. Like the scrape upsert, it never replaces a known value
// with an empty one.
//
// The two columns a tarpit publishes itself, country and location, are only
// ever filled here, never replaced. The tarpit is the operator's own source and
// the scrape re-asserts its labels on every poll, so a resolver writing its own
// spelling over them would not even hold: the label would win back at the next
// scrape and the country would alternate between two spellings. The columns no
// tarpit label carries — the ISO code, the network operator and the coordinate,
// which is why such a row was queued for lookup at all — are written whenever
// the resolver has them.
func setAttackerLocation(ctx context.Context, writer transactionExecer, ipAddress string, location AttackerLocation) error {
	_, err := writer.ExecContext(ctx,
		`UPDATE attackers SET
			country = CASE WHEN country = '' AND ? <> '' THEN ? ELSE country END,
			country_code = CASE WHEN ? <> '' THEN ? ELSE country_code END,
			location = CASE WHEN location = '' AND ? <> '' THEN ? ELSE location END,
			isp = CASE WHEN ? <> '' THEN ? ELSE isp END,
			latitude = CASE WHEN ? IS NOT NULL THEN ? ELSE latitude END,
			longitude = CASE WHEN ? IS NOT NULL THEN ? ELSE longitude END
		 WHERE ip_address = ?`,
		location.Country, location.Country,
		location.CountryCode, location.CountryCode,
		location.Location, location.Location,
		location.ISP, location.ISP,
		location.Latitude, location.Latitude,
		location.Longitude, location.Longitude,
		ipAddress)
	if err != nil {
		return fmt.Errorf("set attacker location: %w", err)
	}
	return nil
}

// escapeLikePrefix neutralises the LIKE wildcards a user may type into search.
func escapeLikePrefix(value string) string {
	replacer := strings.NewReplacer("%", "", "_", "", "\\", "")
	return replacer.Replace(value)
}
