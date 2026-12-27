package scrape

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

// Compare the grouping step separately from Prometheus decoding and SQLite
// writes. Both paths see exactly the same warm baseline and parsed update.
func BenchmarkPortCoverage(b *testing.B) {
	for _, ports := range []int{1, 16, 128} {
		b.Run(fmt.Sprintf("ports=%d", ports), func(b *testing.B) {
			parse := func(value int) Snapshot {
				snapshot, err := Parse(strings.NewReader(clientSeriesFixture(ports, 4096, value)))
				if err != nil {
					b.Fatal(err)
				}
				return snapshot
			}
			prev, next := parse(100), parse(101)
			machine := store.Machine{TargetGeneration: 1}
			start := time.Date(2026, 11, 5, 12, 0, 0, 0, time.UTC)
			at := start.Add(time.Minute)
			state := store.ScrapeState{
				Cadence: time.Minute, PreviousSample: &start, PortCollectionStarted: true,
				CoverageGeneration: &machine.TargetGeneration, Counters: prev.Totals, CounterTimes: map[string]time.Time{},
			}
			for key := range prev.Totals {
				state.CounterTimes[key] = start
			}
			for key, sample := range prev.ClientSeries {
				state.Counters[key] = sample.Value
			}

			for _, mode := range []string{"scan", "group"} {
				b.Run(mode, func(b *testing.B) {
					b.ReportAllocs()
					for b.Loop() {
						samples := map[string]*portSample{}
						for key, value := range next.Totals {
							port := portOfTotal(key)
							sample := samples[port]
							if sample == nil {
								sample = &portSample{PortDelta: store.PortDelta{Port: port}}
								samples[port] = sample
								if mode == "group" {
									sample.totals = map[string]float64{}
									sample.times = map[string]time.Time{}
								}
							}
							if mode == "group" {
								sample.totals[key] = value
							}
						}
						var deltas []store.PortDelta
						if mode == "group" {
							deltas = portDeltas(samples, state, machine, at, 2*time.Minute)
						} else {
							// Former repeated scans, restricted to the benchmark.
							deltas = make([]store.PortDelta, 0, len(samples))
							for port, sample := range samples {
								local := state
								local.CounterTimes = map[string]time.Time{}
								local.Counters = map[string]float64{}
								subset := Snapshot{Totals: map[string]float64{}}
								for key, value := range next.Totals {
									if portOfTotal(key) == port {
										subset.Totals[key] = value
									}
								}
								for key, value := range state.Counters {
									if strings.HasPrefix(key, store.SeriesPrefixTotal) && portOfTotal(key) == port {
										local.Counters[key] = value
										local.CounterTimes[key] = state.CounterTimes[key]
									}
								}
								sample.Coverage = observationCoverage(local, machine, at, subset, 2*time.Minute)
								deltas = append(deltas, sample.PortDelta)
							}
						}
						if len(deltas) != ports {
							b.Fatal("missing ports")
						}
						for _, delta := range deltas {
							if !delta.Coverage.Complete {
								b.Fatal("expected complete coverage")
							}
						}
					}
				})
			}
		})
	}
}
