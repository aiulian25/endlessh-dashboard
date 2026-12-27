package store

import (
	"context"
	"os"
	"time"

	"endlessh-dashboard/internal/ipidentity"
)

// Conveniences for this package's tests. Each is a thin wrapper over the
// function the application itself calls, so the tests still exercise live code.

type MachineSeries struct {
	MachineID   int64
	MachineName string
	Points      []SeriesPoint
}

// TimeSeries collects VisitChartSeries into one dense series per machine.
func (s *Store) TimeSeries(ctx context.Context, machines []Machine, from, to time.Time, bucketSeconds int) ([]MachineSeries, error) {
	return s.timeSeries(ctx, machines, from, to, bucketSeconds, "")
}

func (s *Store) TimeSeriesForPort(ctx context.Context, machines []Machine, from, to time.Time, bucketSeconds int, port string) ([]MachineSeries, error) {
	if err := ValidatePort(port); err != nil {
		return nil, err
	}
	return s.timeSeries(ctx, machines, from, to, bucketSeconds, port)
}

func (s *Store) timeSeries(ctx context.Context, machines []Machine, from, to time.Time, bucketSeconds int, port string) ([]MachineSeries, error) {
	if len(machines) == 0 || bucketSeconds <= 0 {
		return nil, nil
	}
	series := make([]MachineSeries, len(machines))
	for i, machine := range machines {
		series[i] = MachineSeries{MachineID: machine.ID, MachineName: machine.Name}
	}
	err := s.VisitChartSeries(ctx, machines, TimeRange{from, to}, bucketSeconds, port, func(i int, point SeriesPoint) error {
		series[i].Points = append(series[i].Points, point)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return series, nil
}

// GeoPoints is GeoPointsWithTruncation without the truncation flag.
func (s *Store) GeoPoints(ctx context.Context, machineIDs []int64, since time.Time, until ...time.Time) ([]GeoPoint, error) {
	points, _, err := s.GeoPointsWithTruncation(ctx, machineIDs, since, until...)
	return points, err
}

// CountryTotals is countryTotals with an open end.
func (s *Store) CountryTotals(ctx context.Context, machineIDs []int64, since time.Time, observation ...bool) ([]CountryTotal, error) {
	return s.countryTotals(ctx, machineIDs, since, time.Time{}, len(observation) > 0 && observation[0])
}

// SetAttackerLocation places an address outside an enrichment attempt.
func (s *Store) SetAttackerLocation(ctx context.Context, ipAddress string, location AttackerLocation) error {
	canonical, err := ipidentity.Canonical(ipAddress)
	if err != nil {
		return err
	}
	if err := setAttackerLocation(ctx, s.database, canonical, location); err != nil {
		return err
	}
	s.geographyRevision.Add(1)
	return nil
}

// copyFile duplicates a fixture file for the restore tests.
func copyFile(source, destination string) error {
	content, err := os.ReadFile(source)
	if err != nil {
		return err
	}
	return os.WriteFile(destination, content, backupFileMode)
}
