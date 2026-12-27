package scrape

import (
	"time"

	"endlessh-dashboard/internal/store"
)

func portOfTotal(key string) string {
	port := localPortFromSeriesKey(key)
	if port == "" {
		return store.UnknownPort
	}
	return port
}

type portSample struct {
	store.PortDelta
	totals map[string]float64
	times  map[string]time.Time
}

// LoadScrapeState indexes only aggregate keys in CounterTimes. Partition those
// timestamps once and keep Counters shared for direct previous-value lookups.
// A missing family can affect its own port's continuity, never another port's.
func portDeltas(samples map[string]*portSample, state store.ScrapeState, machine store.Machine, at time.Time, gap time.Duration) []store.PortDelta {
	for key, stamp := range state.CounterTimes {
		if sample := samples[portOfTotal(key)]; sample != nil {
			sample.times[key] = stamp
		}
	}
	deltas := make([]store.PortDelta, 0, len(samples))
	for _, sample := range samples {
		state.CounterTimes = sample.times
		coverage := observationCoverage(state, machine, at, Snapshot{Totals: sample.totals}, gap)
		if !state.PortCollectionStarted {
			coverage.Complete = false
			coverage.From = nil
		}
		sample.Coverage = coverage
		deltas = append(deltas, sample.PortDelta)
	}
	return deltas
}
