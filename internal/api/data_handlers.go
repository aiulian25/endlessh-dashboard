package api

import (
	"encoding/json"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"endlessh-dashboard/internal/ipidentity"
	"endlessh-dashboard/internal/metricvalue"
	"endlessh-dashboard/internal/store"
)

const (
	defaultPageSize = 50
	maxPageSize     = 200
)

type overviewResponse struct {
	compactOverviewResponse
	TimeWastedDeltaSeconds float64 `json:"time_wasted_delta_seconds"`
	AttackersTrapped       int64   `json:"attackers_trapped"`
	AttackersTrappedDelta  int64   `json:"attackers_trapped_delta"`
	BytesSentDelta         int64   `json:"bytes_sent_delta"`
}

type compactOverviewResponse struct {
	Activity          activityMetadata        `json:"activity"`
	From              time.Time               `json:"from"`
	To                time.Time               `json:"to"`
	TimeWastedSeconds float64                 `json:"time_wasted_seconds"`
	BytesSent         int64                   `json:"bytes_sent"`
	TrappedNow        int64                   `json:"trapped_now"`
	MachineCount      int                     `json:"machine_count"`
	UniqueAttackers   int64                   `json:"unique_attackers"`
	Countries         int                     `json:"countries"`
	Geography         geoCoverageResponse     `json:"geography"`
	LatestAttacker    *latestAttackerResponse `json:"latest_attacker"`
	Headline          *headlineResponse       `json:"headline,omitempty"`
}

type headlineResponse struct {
	MachineIDs     []int64 `json:"machine_ids"`
	Opens          float64 `json:"opens"`
	BytesSent      float64 `json:"bytes_sent"`
	TrappedSeconds float64 `json:"trapped_seconds"`
	Incomplete     bool    `json:"incomplete"`
	Uncertain      bool    `json:"uncertain"`
	Comparable     bool    `json:"comparable"`
}

// Match seriesTotals and coveredOpens in web/time-range.js. Accumulate
// in chart order as browser numbers. Even a fully covered bucket cannot
// support comparisons if its timing or its integer count is unreliable.
func (h *headlineResponse) add(point store.SeriesPoint) {
	h.Opens += float64(point.Opens)
	h.BytesSent += float64(point.BytesSent)
	h.TrappedSeconds += point.TrappedSeconds
	h.Incomplete = h.Incomplete || point.Coverage != "complete"
	h.Uncertain = h.Uncertain || point.UncertainFrom != nil || point.UncertainTo != nil
	h.Comparable = h.Comparable && !h.Incomplete && !h.Uncertain &&
		math.Abs(point.ObservedSeconds-point.To.Sub(point.At).Seconds()) <= 1e-6 &&
		point.Opens >= 0 && h.Opens <= metricvalue.MaxExactInteger
}

type geoCoverageResponse struct {
	Rows           int64 `json:"rows"`
	CountryIPs     int64 `json:"country_ips"`
	CountryRows    int64 `json:"country_rows"`
	CoordinateIPs  int64 `json:"coordinate_ips"`
	CoordinateRows int64 `json:"coordinate_rows"`
}

// latestAttackerResponse is the newest catch. It is a pointer on the overview so
// an install that has never seen anybody sends null rather than a row of zeroes.
type latestAttackerResponse struct {
	IPAddress   string    `json:"ip"`
	Country     string    `json:"country"`
	CountryCode string    `json:"country_code"`
	CountryKey  string    `json:"country_key"`
	Location    string    `json:"location"`
	At          time.Time `json:"at"`
}

type seriesPointResponse struct {
	PortScoped      bool       `json:"-"`
	Coverage        string     `json:"coverage"`
	ObservedSeconds float64    `json:"observed_seconds"`
	Attempts        int64      `json:"attempts"`
	Successes       int64      `json:"successes"`
	UncertainFrom   *time.Time `json:"uncertain_from"`
	UncertainTo     *time.Time `json:"uncertain_to"`
	At              time.Time  `json:"t"`
	To              time.Time  `json:"to"`
	Partial         bool       `json:"partial"`
	TrappedSeconds  float64    `json:"trapped_seconds"`
	Opens           int64      `json:"opens"`
	BytesSent       int64      `json:"bytes_sent"`
}

// Port history has no synthetic zero before collection or during absent samples.
// Legacy unfiltered response fields and types are unchanged.
func (p seriesPointResponse) MarshalJSON() ([]byte, error) {
	type plain seriesPointResponse
	if !p.PortScoped {
		return json.Marshal(plain(p))
	}
	var opens *int64
	var bytes *int64
	var seconds *float64
	available := p.Attempts > 0 || p.ObservedSeconds > 0
	if available {
		opens = &p.Opens
		bytes = &p.BytesSent
		seconds = &p.TrappedSeconds
	}
	return json.Marshal(struct {
		plain
		Available bool     `json:"available"`
		Opens     *int64   `json:"opens"`
		Bytes     *int64   `json:"bytes_sent"`
		Seconds   *float64 `json:"trapped_seconds"`
	}{plain(p), available, opens, bytes, seconds})
}

type seriesResponse struct {
	MachineID   int64                 `json:"machine_id"`
	MachineName string                `json:"machine_name"`
	Points      []seriesPointResponse `json:"points"`
}

type timeSeriesResponse struct {
	BucketSeconds int              `json:"bucket_seconds"`
	From          time.Time        `json:"from"`
	To            time.Time        `json:"to"`
	Series        []seriesResponse `json:"series"`
}

type attackerResponse struct {
	IPAddress              string     `json:"ip"`
	MachineID              int64      `json:"machine_id"`
	MachineName            string     `json:"machine_name"`
	Country                string     `json:"country"`
	CountryCode            string     `json:"country_code"`
	CountryKey             string     `json:"country_key"`
	Geohash                string     `json:"geohash"`
	Location               string     `json:"location"`
	ISP                    string     `json:"isp"`
	FirstSeen              time.Time  `json:"first_seen"`
	LastSeen               time.Time  `json:"last_seen"`
	Connections            int64      `json:"connections"`
	TrappedSeconds         float64    `json:"trapped_seconds"`
	Status                 string     `json:"status"`
	LastObservedAt         time.Time  `json:"last_observed_at"`
	LastMeasuredActivityAt *time.Time `json:"last_measured_activity_at"`
	HasUndatedHistory      bool       `json:"has_undated_history"`
	FirstObservationKnown  bool       `json:"first_observation_known"`
}

type attackerPageResponse struct {
	attackerRowsResponse
	DistinctIPs int `json:"distinct_ips"`
	Total       int `json:"total"`
}

type attackerRowsResponse struct {
	Activity activityMetadata   `json:"activity"`
	From     time.Time          `json:"from"`
	To       time.Time          `json:"to"`
	Page     int                `json:"page"`
	PerPage  int                `json:"per_page"`
	Rows     []attackerResponse `json:"rows"`
}

type countryCountResponse struct {
	CountryKey  string `json:"country_key"`
	CountryCode string `json:"country_code"`
	Country     string `json:"country"`
	Count       int    `json:"count"`
}

func (s *Server) handleOverview(writer http.ResponseWriter, request *http.Request) {
	machines, err := s.resolveMachines(request)
	if err != nil {
		s.logger.Error("resolve machines", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the machine list")
		return
	}

	span, bucketSeconds, ok := readTimeRange(writer, request)
	if !ok {
		return
	}
	now := time.Now().UTC()
	selected := machineIDs(machines)
	compact := request.URL.Query().Get("compact") == "1"
	read := s.store.Overview
	if compact {
		read = s.store.CompactOverview
	}
	overview, err := read(
		request.Context(), selected,
		span.From, now.Add(-s.config.StaleClientThreshold()), span.To,
	)
	if err != nil {
		s.logger.Error("overview", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the summary")
		return
	}

	// The newest catch is deliberately not windowed: a quiet week should still
	// show who came last, not an empty strip.
	latest, found, err := s.store.LatestAttacker(request.Context(), selected)
	if err != nil {
		s.logger.Error("latest attacker", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the summary")
		return
	}

	payload := compactOverviewResponse{Activity: s.activityMetadata(machines, now), From: span.From, To: span.To,
		TimeWastedSeconds: overview.TimeWastedSeconds,
		BytesSent:         overview.BytesSent,
		TrappedNow:        overview.TrappedNow,
		MachineCount:      overview.MachineCount,
		UniqueAttackers:   overview.UniqueAttackers,
		Countries:         overview.Countries,
		Geography:         geoCoverageResponse(overview.Geography),
	}
	if found && latest.LastMeasuredActivityAt != nil {
		payload.LatestAttacker = &latestAttackerResponse{
			IPAddress:   latest.IPAddress,
			Country:     latest.Country,
			CountryCode: latest.CountryCode,
			CountryKey:  latest.CountryKey,
			Location:    latest.Location,
			At:          *latest.LastMeasuredActivityAt,
		}
	}
	if compact {
		if request.URL.Query().Get("headline") == "1" {
			empty := len(selected) == 0 || span.From.Equal(span.To)
			headline := &headlineResponse{MachineIDs: selected, Incomplete: empty, Comparable: !empty}
			if err := s.store.VisitTimeSeries(request.Context(), machines, span, bucketSeconds, headline.add); err != nil {
				s.logger.Error("overview headline", "error", err)
				writeError(writer, http.StatusInternalServerError, "could not load the summary")
				return
			}
			payload.Headline = headline
		}
		writeJSON(writer, http.StatusOK, payload)
		return
	}
	writeJSON(writer, http.StatusOK, overviewResponse{
		compactOverviewResponse: payload,
		TimeWastedDeltaSeconds:  overview.TimeWastedDeltaSeconds,
		AttackersTrapped:        overview.AttackersTrapped,
		AttackersTrappedDelta:   overview.AttackersTrappedDelta,
		BytesSentDelta:          overview.BytesSentDelta,
	})
}

func (s *Server) handleTimeSeries(writer http.ResponseWriter, request *http.Request) {
	port, ok := readPort(writer, request)
	if !ok {
		return
	}
	machines, err := s.resolveMachines(request)
	if err != nil {
		s.logger.Error("resolve machines", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the machine list")
		return
	}

	span, bucketSeconds, ok := readTimeRange(writer, request)
	if !ok {
		return
	}
	width := 0
	if values, present := request.URL.Query()["chart_width"]; present {
		width, err = strconv.Atoi(values[0])
		if len(values) != 1 || err != nil || width < 1 || width > 8192 || strconv.Itoa(width) != values[0] {
			writeFieldError(writer, http.StatusBadRequest, "chart_width", "chart_width must be a single integer from 1 to 8192")
			return
		}
	}
	if width == 0 && len(machines) > maxChartSeries {
		writeError(writer, http.StatusUnprocessableEntity, "select at most 16 machines or supply chart_width for a combined chart")
		return
	}
	chart, err := s.chart(request.Context(), machines, span, bucketSeconds, port, width)
	if err != nil {
		s.logger.Error("time series", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the chart data")
		return
	}
	if width == 0 {
		writeJSONLimit(writer, http.StatusOK, chart.timeSeriesResponse, maxChartBytes)
		return
	}
	writeJSONLimit(writer, http.StatusOK, chart, maxChartBytes)
}

func (s *Server) handleAttackers(writer http.ResponseWriter, request *http.Request) {
	// URL.Query silently drops malformed parameters. An invalid exact-IP
	// link must never open an unfiltered list.
	query, err := url.ParseQuery(request.URL.RawQuery)
	if err != nil {
		writeError(writer, http.StatusBadRequest, "invalid attacker query")
		return
	}
	search := strings.TrimSpace(query.Get("q"))
	var exactIP string
	if query.Has("ip") {
		if len(query["ip"]) != 1 || search != "" {
			writeError(writer, http.StatusBadRequest, "use a single ip or a q prefix")
			return
		}
		exactIP, err = ipidentity.Canonical(query.Get("ip"))
		if err != nil {
			writeError(writer, http.StatusBadRequest, "ip must be an IPv4 or IPv6 address without a zone")
			return
		}
	}

	machines, err := s.resolveMachines(request)
	if err != nil {
		s.logger.Error("resolve machines", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the machine list")
		return
	}

	span, _, ok := readTimeRange(writer, request)
	if !ok {
		return
	}
	now := time.Now().UTC()

	page, perPage := paginationFrom(query)
	sortColumn, descending := sortFrom(query)

	filter := store.AttackerFilter{
		MachineIDs: machineIDs(machines),
		Since:      span.From, Until: span.To,
		Country:         strings.TrimSpace(query.Get("country")),
		CountryKey:      query.Get("country_key"),
		Status:          strings.TrimSpace(query.Get("status")),
		Search:          search,
		ExactIP:         exactIP,
		SortColumn:      sortColumn,
		SortDescending:  descending,
		Page:            page,
		PerPage:         perPage,
		SkipCounts:      query.Get("counts") == "0",
		ActiveSince:     now.Add(-s.config.StaleClientThreshold()),
		ObservationOnly: query.Get("basis") == "observed",
	}

	result, err := s.store.ListAttackers(request.Context(), filter)
	if err != nil {
		s.logger.Error("list attackers", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the attacker list")
		return
	}

	payload := attackerRowsResponse{Activity: s.activityMetadata(machines, now), From: span.From, To: span.To,
		Page:    page,
		PerPage: perPage,
		Rows:    make([]attackerResponse, 0, len(result.Rows)),
	}
	for _, row := range result.Rows {
		payload.Rows = append(payload.Rows, attackerResponse{
			IPAddress:      row.IPAddress,
			MachineID:      row.MachineID,
			MachineName:    row.MachineName,
			Country:        row.Country,
			CountryCode:    row.CountryCode,
			CountryKey:     row.CountryKey,
			Geohash:        row.Geohash,
			Location:       row.Location,
			ISP:            row.ISP,
			FirstSeen:      row.FirstSeen,
			LastSeen:       row.LastSeen,
			Connections:    row.Connections,
			TrappedSeconds: row.TrappedSeconds,
			Status:         row.Status,
			LastObservedAt: row.LastObservedAt, LastMeasuredActivityAt: row.LastMeasuredActivityAt, HasUndatedHistory: row.HasUndatedHistory, FirstObservationKnown: row.FirstObservationKnown,
		})
	}
	if filter.SkipCounts {
		writeJSON(writer, http.StatusOK, payload)
		return
	}
	writeJSON(writer, http.StatusOK, attackerPageResponse{
		attackerRowsResponse: payload,
		DistinctIPs:          result.DistinctIPs,
		Total:                result.Total,
	})
}

func (s *Server) handleAttackerCountries(writer http.ResponseWriter, request *http.Request) {
	machines, err := s.resolveMachines(request)
	if err != nil {
		s.logger.Error("resolve machines", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the machine list")
		return
	}

	// The same aggregation the map's breakdown is built from, so a country's
	// chip on this page and its slice in the donut can never report different
	// numbers for the same window. The chips need only the count; the rest of
	// the row is what the donut draws with.
	span, _, ok := readTimeRange(writer, request)
	if !ok {
		return
	}
	data, err := s.readGeography(writer, request, machines, span, countryRead, request.URL.Query().Get("basis") == "observed")
	if err != nil {
		s.logger.Error("country counts", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the country summary")
		return
	}

	payload := make([]countryCountResponse, 0, len(data.countries))
	for _, total := range data.countries {
		payload = append(payload, countryCountResponse{Country: total.Country, CountryKey: total.CountryKey, CountryCode: total.CountryCode, Count: total.Attackers})
	}
	writeJSON(writer, http.StatusOK, payload)
}

func paginationFrom(query map[string][]string) (int, int) {
	page := 1
	perPage := defaultPageSize

	if values, ok := query["page"]; ok && len(values) > 0 {
		if parsed, err := strconv.Atoi(values[0]); err == nil && parsed > 0 {
			page = parsed
		}
	}
	if values, ok := query["per_page"]; ok && len(values) > 0 {
		if parsed, err := strconv.Atoi(values[0]); err == nil && parsed > 0 {
			perPage = min(parsed, maxPageSize)
		}
	}
	return page, perPage
}

func sortFrom(query map[string][]string) (string, bool) {
	column := "trapped_seconds"
	if values, ok := query["sort"]; ok && len(values) > 0 && values[0] != "" {
		column = values[0]
	}
	descending := true
	if values, ok := query["order"]; ok && len(values) > 0 {
		descending = !strings.EqualFold(values[0], "asc")
	}
	return column, descending
}
