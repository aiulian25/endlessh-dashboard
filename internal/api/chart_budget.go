package api

import (
	"context"
	"time"

	"endlessh-dashboard/internal/metricvalue"
	"endlessh-dashboard/internal/store"
)

const (
	maxChartSeries = 16
	maxChartPoints = 2048
	maxChartBytes  = 1 << 20
)

type chartResponse struct {
	timeSeriesResponse
	MachineCount        int              `json:"machine_count"`
	Grouped             bool             `json:"grouped"`
	SourceBucketSeconds int              `json:"source_bucket_seconds"`
	Port                string           `json:"port,omitempty"`
	Headline            headlineResponse `json:"headline"`
}

// Anchor at the first source bucket, not an epoch multiple of the new
// width. Otherwise a clipped first bucket could put us over budget.
func chartBins(span store.TimeRange, source, series, width int) (first int64, step, count int) {
	first = span.From.Unix() / int64(source) * int64(source)
	if series == 0 || span.From.Equal(span.To) {
		return first, source, 0
	}
	budget := maxChartPoints / series
	if width > 0 {
		budget = min(budget, max(1, width/2))
	}
	buckets := int((span.To.Unix()-1-first)/int64(source)) + 1
	factor := (buckets + budget - 1) / budget
	return first, source * factor, (buckets + factor - 1) / factor
}

func (s *Server) chart(ctx context.Context, machines []store.Machine, span store.TimeRange, source int, port string, width int) (chartResponse, error) {
	n := len(machines)
	grouped := n > maxChartSeries
	if grouped {
		n = 1
	}
	first, step, count := chartBins(span, source, n, width)
	result := chartResponse{
		timeSeriesResponse: timeSeriesResponse{BucketSeconds: step, From: span.From, To: span.To, Series: make([]seriesResponse, n)},
		MachineCount:       len(machines), Grouped: grouped, SourceBucketSeconds: source, Port: port,
		Headline: headlineResponse{MachineIDs: machineIDs(machines), Incomplete: count == 0, Comparable: count > 0},
	}
	for i := range result.Series {
		line := &result.Series[i]
		if grouped {
			line.MachineName = "Selected machines"
		} else {
			line.MachineID, line.MachineName = machines[i].ID, machines[i].Name
		}
		line.Points = make([]seriesPointResponse, count)
		for j := range line.Points {
			start := time.Unix(first+int64(j*step), 0).UTC()
			end := start.Add(time.Duration(step) * time.Second)
			p := &line.Points[j]
			p.At, p.To, p.PortScoped = start, end, port != ""
			if start.Before(span.From) {
				p.At, p.Partial = span.From, true
			}
			if end.After(span.To) {
				p.To, p.Partial = span.To, true
			}
		}
	}
	err := s.store.VisitChartSeries(ctx, machines, span, source, port, func(i int, p store.SeriesPoint) error {
		result.Headline.add(p)
		if grouped {
			i = 0
		}
		bin := (p.At.Unix() - first) / int64(step)
		return result.Series[i].Points[bin].merge(p)
	})
	return result, err
}

// Keep gaps visible even when another source interval or another machine
// has enough observed seconds to hide the shortfall in the sum.
func (dst *seriesPointResponse) merge(src store.SeriesPoint) error {
	if dst.Coverage == "" {
		dst.Coverage = src.Coverage
	} else if dst.Coverage != src.Coverage {
		dst.Coverage = "incomplete"
	}
	if src.UncertainFrom != nil && (dst.UncertainFrom == nil || src.UncertainFrom.Before(*dst.UncertainFrom)) {
		dst.UncertainFrom = src.UncertainFrom
	}
	if src.UncertainTo != nil && (dst.UncertainTo == nil || src.UncertainTo.After(*dst.UncertainTo)) {
		dst.UncertainTo = src.UncertainTo
	}
	var err error
	if dst.Opens, err = metricvalue.AddInt(dst.Opens, src.Opens); err != nil {
		return err
	}
	if dst.BytesSent, err = metricvalue.AddInt(dst.BytesSent, src.BytesSent); err != nil {
		return err
	}
	if dst.Attempts, err = metricvalue.AddInt(dst.Attempts, src.Attempts); err != nil {
		return err
	}
	if dst.Successes, err = metricvalue.AddInt(dst.Successes, src.Successes); err != nil {
		return err
	}
	if dst.TrappedSeconds, err = metricvalue.AddFloat(dst.TrappedSeconds, src.TrappedSeconds); err != nil {
		return err
	}
	dst.ObservedSeconds, err = metricvalue.AddFloat(dst.ObservedSeconds, src.ObservedSeconds)
	return err
}
