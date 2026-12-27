package scrape

import (
	"context"
	"time"

	"endlessh-dashboard/internal/store"
)

type chartSeries struct{ Points []store.SeriesPoint }

// readChartSeries collects the store's chart visitor into one series per
// machine, which is the shape these tests assert on.
func readChartSeries(ctx context.Context, db *store.Store, machines []store.Machine, from, to time.Time, bucketSeconds int, port string) ([]chartSeries, error) {
	series := make([]chartSeries, len(machines))
	err := db.VisitChartSeries(ctx, machines, store.TimeRange{From: from, To: to}, bucketSeconds, port, func(index int, point store.SeriesPoint) error {
		series[index].Points = append(series[index].Points, point)
		return nil
	})
	return series, err
}
