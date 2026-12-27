package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

const (
	secondsPerDay  = 86400
	secondsPerHour = 3600
	hoursPerDay    = 24

	reviewCountryLimit = 6
	reviewAddressLimit = 5
	reviewNetworkLimit = 4
)

// YearReview summarises one calendar year for the year-in-review page. Window
// figures are recorded counter changes from the minute rollups, so they reach
// back only as far as retention kept them. Address and network figures are the
// retained cumulative totals of addresses with measured activity in the year.
type YearReview struct {
	Opens          int64
	TrappedSeconds float64
	BytesSent      int64
	FirstRecorded  *time.Time
	LastRecorded   *time.Time
	DistinctIPs    int64
	CountryCount   int64
	Days           []ReviewDay
	Hours          [hoursPerDay]int64
	Machines       []ReviewCount
	Ports          []ReviewCount
	Countries      []CountryTotal
	Addresses      []ReviewAddress
	Networks       []ReviewNetwork
}

// ReviewDay is one UTC day that recorded at least one rollup minute.
type ReviewDay struct {
	Day   time.Time
	Opens int64
}

// ReviewCount is a named share of the year's opened connections.
type ReviewCount struct {
	ID    int64
	Name  string
	Opens int64
}

type ReviewAddress struct {
	IPAddress      string
	Country        string
	ISP            string
	TrappedSeconds float64
}

type ReviewNetwork struct {
	Name        string
	Addresses   int64
	Connections int64
}

// ReviewYear reads every figure in one snapshot, so a scrape landing halfway
// through cannot make the cards disagree with each other.
func (s *Store) ReviewYear(ctx context.Context, machines []Machine, span TimeRange) (YearReview, error) {
	var review YearReview
	if len(machines) == 0 {
		return review, nil
	}
	ids := make([]int64, len(machines))
	names := make(map[int64]string, len(machines))
	for index, machine := range machines {
		ids[index] = machine.ID
		names[machine.ID] = machine.Name
	}
	scope := "machine_id IN (" + placeholders(len(ids)) + ")"
	window := withArg(int64Args(ids), span.From.Unix(), span.To.Unix())
	rollups := " FROM machine_rollups WHERE " + scope + " AND bucket >= ? AND bucket < ?"
	active := " FROM attackers WHERE " + scope + " AND last_measured_activity_at >= ? AND last_measured_activity_at < ?"

	tx, err := s.database.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return review, fmt.Errorf("begin year review: %w", err)
	}
	defer tx.Rollback()

	var first, last sql.NullInt64
	if err := tx.QueryRowContext(ctx,
		"SELECT COALESCE(SUM(opens),0), COALESCE(SUM(trapped_seconds),0), COALESCE(SUM(bytes_sent),0), MIN(bucket), MAX(bucket)"+rollups,
		window...).Scan(&review.Opens, &review.TrappedSeconds, &review.BytesSent, &first, &last); err != nil {
		return review, fmt.Errorf("year review totals: %w", err)
	}
	review.FirstRecorded, review.LastRecorded = timeFromNullable(first), timeFromNullable(last)

	err = reviewRows(ctx, tx, "SELECT bucket / ?, SUM(opens)"+rollups+" GROUP BY 1 ORDER BY 1",
		withArg([]any{secondsPerDay}, window...), func(scan func(...any) error) error {
			var day ReviewDay
			var index int64
			if err := scan(&index, &day.Opens); err != nil {
				return err
			}
			day.Day = time.Unix(index*secondsPerDay, 0).UTC()
			review.Days = append(review.Days, day)
			return nil
		})
	if err != nil {
		return review, fmt.Errorf("year review days: %w", err)
	}

	err = reviewRows(ctx, tx, "SELECT (bucket / ?) % ?, SUM(opens)"+rollups+" GROUP BY 1",
		withArg([]any{secondsPerHour, hoursPerDay}, window...), func(scan func(...any) error) error {
			var hour, opens int64
			if err := scan(&hour, &opens); err != nil {
				return err
			}
			review.Hours[hour] = opens
			return nil
		})
	if err != nil {
		return review, fmt.Errorf("year review hours: %w", err)
	}

	err = reviewRows(ctx, tx, "SELECT machine_id, SUM(opens)"+rollups+" GROUP BY machine_id ORDER BY 2 DESC, machine_id",
		window, func(scan func(...any) error) error {
			var entry ReviewCount
			if err := scan(&entry.ID, &entry.Opens); err != nil {
				return err
			}
			entry.Name = names[entry.ID]
			review.Machines = append(review.Machines, entry)
			return nil
		})
	if err != nil {
		return review, fmt.Errorf("year review machines: %w", err)
	}

	err = reviewRows(ctx, tx, "SELECT port, SUM(opens) FROM port_rollups WHERE "+scope+" AND bucket >= ? AND bucket < ? GROUP BY port HAVING SUM(opens) > 0 ORDER BY 2 DESC, port",
		window, func(scan func(...any) error) error {
			var entry ReviewCount
			if err := scan(&entry.Name, &entry.Opens); err != nil {
				return err
			}
			review.Ports = append(review.Ports, entry)
			return nil
		})
	if err != nil {
		return review, fmt.Errorf("year review ports: %w", err)
	}

	if err := tx.QueryRowContext(ctx, "SELECT COUNT(DISTINCT ip_address), COUNT(DISTINCT "+countryKeySQL+")"+active,
		window...).Scan(&review.DistinctIPs, &review.CountryCount); err != nil {
		return review, fmt.Errorf("year review addresses: %w", err)
	}

	err = reviewRows(ctx, tx, "SELECT "+countryDisplaySQL+", MIN("+countryCodeSQL+"), "+countryKeySQL+", COUNT(DISTINCT ip_address)"+active+
		" AND ("+countryKeySQL+") IS NOT NULL GROUP BY "+countryKeySQL+" ORDER BY 4 DESC, 3 LIMIT ?",
		withArg(window, reviewCountryLimit), func(scan func(...any) error) error {
			var entry CountryTotal
			if err := scan(&entry.Country, &entry.CountryCode, &entry.CountryKey, &entry.Attackers); err != nil {
				return err
			}
			review.Countries = append(review.Countries, entry)
			return nil
		})
	if err != nil {
		return review, fmt.Errorf("year review countries: %w", err)
	}

	err = reviewRows(ctx, tx, "SELECT ip_address, "+countryDisplaySQL+", MAX(isp), SUM(trapped_seconds)"+active+
		" GROUP BY ip_address HAVING SUM(trapped_seconds) BETWEEN 0 AND 1.7976931348623157e308 ORDER BY 4 DESC, 1 LIMIT ?",
		withArg(window, reviewAddressLimit), func(scan func(...any) error) error {
			var entry ReviewAddress
			if err := scan(&entry.IPAddress, &entry.Country, &entry.ISP, &entry.TrappedSeconds); err != nil {
				return err
			}
			review.Addresses = append(review.Addresses, entry)
			return nil
		})
	if err != nil {
		return review, fmt.Errorf("year review top addresses: %w", err)
	}

	err = reviewRows(ctx, tx, "SELECT isp, COUNT(DISTINCT ip_address), endlessh_connection_sum(connections) AS connection_total"+active+
		" AND isp <> '' GROUP BY isp HAVING connection_total IS NOT NULL ORDER BY 3 DESC, 1 LIMIT ?",
		withArg(window, reviewNetworkLimit), func(scan func(...any) error) error {
			var entry ReviewNetwork
			if err := scan(&entry.Name, &entry.Addresses, &entry.Connections); err != nil {
				return err
			}
			review.Networks = append(review.Networks, entry)
			return nil
		})
	if err != nil {
		return review, fmt.Errorf("year review networks: %w", err)
	}
	return review, nil
}

func reviewRows(ctx context.Context, tx *sql.Tx, query string, args []any, read func(scan func(...any) error) error) error {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := read(rows.Scan); err != nil {
			return err
		}
	}
	return rows.Err()
}
