package scrape

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"endlessh-dashboard/internal/geo"
	"endlessh-dashboard/internal/registry"
	"endlessh-dashboard/internal/store"
)

// Hold client cardinality constant while varying aggregate port count. As in
// testdata/normal.txt, only client opens have the geography labels.
func clientSeriesFixture(ports, clients, value int) string {
	var out strings.Builder
	for _, metric := range []string{MetricOpenCountTotal, MetricClosedCountTotal, MetricSentBytesTotal, MetricTrappedTimeSecondsTotal} {
		fmt.Fprintf(&out, "# TYPE %s counter\n", metric)
		for port := 1; port <= ports; port++ {
			fmt.Fprintf(&out, "%s{local_port=\"%d\"} %d\n", metric, port, value*clients/ports)
		}
	}
	for _, metric := range []string{MetricClientOpenCount, MetricClientTrappedTimeSeconds} {
		fmt.Fprintf(&out, "# TYPE %s counter\n", metric)
		extra := ""
		if metric == MetricClientOpenCount {
			extra = `,country="Geohash off",location="Geohash off",geohash="Geohash off"`
		}
		for i := 0; i < clients; i++ {
			fmt.Fprintf(&out, "%s{ip=\"2001:db8::%x\",local_port=\"%d\"%s} %d\n", metric, i+1, 1+i%ports, extra, value)
		}
	}
	return out.String()
}

// All three ports have clients, but client counters cannot supply a missing
// aggregate family. Only the affected intervals lose continuity.
func TestPortCoverageAcrossPartialSamples(t *testing.T) {
	ctx := context.Background()
	db := newTestStore(t)
	p := newTestPoller(t, db)
	m, err := db.CreateMachine(ctx, store.Machine{Name: "mixed", Host: "192.0.2.1", Port: 2112, MetricsPath: "/metrics", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, 11, 5, 12, 0, 0, 0, time.UTC)
	for i := 0; i < 4; i++ {
		text := clientSeriesFixture(3, 6, 10+i)
		if i == 1 {
			text = strings.Replace(text, MetricOpenCountTotal+`{local_port="1"} 22`+"\n", "", 1)
			text = strings.Replace(text, MetricOpenCountTotal+`{local_port="2"} 22`, MetricOpenCountTotal+`{local_port="2"} 1`, 1)
		}
		snapshot, err := Parse(strings.NewReader(text))
		if err != nil {
			t.Fatal(err)
		}
		if err = p.applySnapshot(ctx, m, start.Add(time.Duration(i)*time.Minute), snapshot); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		port    string
		opens   [3]int64
		seconds [3]float64
	}{
		{"1", [3]int64{0, 0, 4}, [3]float64{0, 0, 60}},
		{"2", [3]int64{0, 1, 23}, [3]float64{0, 60, 60}},
		{"3", [3]int64{0, 2, 2}, [3]float64{60, 60, 60}},
	} {
		results, err := readChartSeries(ctx, db, []store.Machine{m}, start, start.Add(3*time.Minute), 60, tc.port)
		if err != nil {
			t.Fatal(err)
		}
		if len(results) != 1 || len(results[0].Points) != len(tc.opens) {
			t.Fatalf("port %s: expected three minute buckets", tc.port)
		}
		for i, point := range results[0].Points {
			if point.Opens != tc.opens[i] || point.ObservedSeconds != tc.seconds[i] {
				t.Errorf("port %s minute %d: opens %d, covered %g seconds", tc.port, i, point.Opens, point.ObservedSeconds)
			}
			if tc.port == "1" && i == 2 {
				if point.UncertainFrom == nil || !point.UncertainFrom.Equal(start) || point.UncertainTo == nil || !point.UncertainTo.Equal(start.Add(2*time.Minute)) {
					t.Errorf("missing family did not retain earliest recovery bound: %+v", point)
				}
			}
			if tc.port == "3" && (point.UncertainFrom != nil || point.UncertainTo != nil || point.Coverage != "complete") {
				t.Errorf("healthy port lost continuity: %+v", point)
			}
		}
	}
}

// Run each ports=N case in a fresh process for per-case peak RSS. First
// commit a baseline. Timed samples include parsing and real SQLite commits.
func BenchmarkClientSeriesCollection(b *testing.B) {
	const clients = 4096
	for _, ports := range []int{1, 16, 128} {
		b.Run(fmt.Sprintf("ports=%d", ports), func(b *testing.B) {
			ctx := context.Background()
			db, err := store.Open(filepath.Join(b.TempDir(), "measure.db"))
			if err != nil {
				b.Fatal(err)
			}
			defer db.Close()
			if err = db.Migrate(ctx); err != nil {
				b.Fatal(err)
			}
			m, err := db.CreateMachine(ctx, store.Machine{Name: "fixture", Host: "192.0.2.1", Port: 2112, MetricsPath: "/metrics", Enabled: true})
			if err != nil {
				b.Fatal(err)
			}
			local, err := geo.Open("")
			if err != nil {
				b.Fatal(err)
			}
			defer local.Close()
			p := NewPoller(db, registry.NewValidator(nil, false), local, slog.New(slog.NewTextHandler(io.Discard, nil)), time.Minute, 5*time.Second)
			start := time.Date(2026, 11, 5, 12, 0, 0, 0, time.UTC)
			durations := make([]time.Duration, 0, b.N)
			b.ReportAllocs()
			b.ResetTimer()
			b.StopTimer()
			for i := 0; i <= b.N; i++ {
				body := clientSeriesFixture(ports, clients, 100+i)
				if len(body) > maxResponseBytes {
					b.Fatal("response over limit")
				}
				if i > 0 {
					b.StartTimer()
				}
				now := time.Now()
				snapshot, err := Parse(strings.NewReader(body))
				if err != nil {
					b.Fatal(err)
				}
				if len(snapshot.ClientSeries) != 2*clients || len(snapshot.Totals) != 4*ports || len(snapshot.Clients) != clients {
					b.Fatal("unexpected parsed cardinality")
				}
				at := start.Add(time.Duration(i) * time.Minute)
				if err = p.applySnapshot(ctx, m, at, snapshot); err != nil {
					b.Fatal(err)
				}
				if err = db.RecordScrapeSuccess(ctx, m.ID, at, m.TargetGeneration); err != nil {
					b.Fatal(err)
				}
				if i > 0 {
					durations = append(durations, time.Since(now))
					b.StopTimer()
				}
				if i == 1 {
					b.ReportMetric(float64(len(body)), "response-B")
				}
			}
			sort.Slice(durations, func(i, j int) bool { return durations[i] < durations[j] })
			b.ReportMetric(float64(durations[(len(durations)-1)/2])/1e6, "p50-ms")
			b.ReportMetric(float64(durations[(95*len(durations)+99)/100-1])/1e6, "p95-ms")
			b.ReportMetric(2*clients, "client-series")
		})
	}
}
