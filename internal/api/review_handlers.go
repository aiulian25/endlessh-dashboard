package api

import (
	"net/http"
	"strconv"
	"time"

	"endlessh-dashboard/internal/store"
)

const (
	reviewDateLayout = "2006-01-02"
	monthsPerYear    = 12
	minReviewYear    = 1970
	maxReviewYear    = 9999
)

type reviewDayResponse struct {
	Day   string `json:"day"`
	Opens int64  `json:"opens"`
}

type reviewCountResponse struct {
	Name  string `json:"name"`
	Opens int64  `json:"opens"`
}

type reviewCountryResponse struct {
	Country     string `json:"country"`
	CountryCode string `json:"country_code"`
	CountryKey  string `json:"country_key"`
	Addresses   int    `json:"addresses"`
}

type reviewAddressResponse struct {
	IPAddress      string  `json:"ip"`
	Country        string  `json:"country"`
	ISP            string  `json:"isp"`
	TrappedSeconds float64 `json:"trapped_seconds"`
}

type reviewNetworkResponse struct {
	Name        string `json:"name"`
	Addresses   int64  `json:"addresses"`
	Connections int64  `json:"connections"`
}

type reviewResponse struct {
	Year            int                     `json:"year"`
	From            time.Time               `json:"from"`
	To              time.Time               `json:"to"`
	RetentionDays   int                     `json:"retention_days"`
	MachineCount    int                     `json:"machine_count"`
	FirstRecordedAt *time.Time              `json:"first_recorded_at"`
	LastRecordedAt  *time.Time              `json:"last_recorded_at"`
	Opens           int64                   `json:"opens"`
	TrappedSeconds  float64                 `json:"trapped_seconds"`
	BytesSent       int64                   `json:"bytes_sent"`
	DistinctIPs     int64                   `json:"distinct_ips"`
	CountryCount    int64                   `json:"country_count"`
	Days            []reviewDayResponse     `json:"days"`
	BusiestDay      *reviewDayResponse      `json:"busiest_day"`
	QuietestDay     *reviewDayResponse      `json:"quietest_day"`
	Months          [monthsPerYear]int64    `json:"months"`
	Hours           []int64                 `json:"hours"`
	Machines        []reviewCountResponse   `json:"machines"`
	Ports           []reviewCountResponse   `json:"ports"`
	Countries       []reviewCountryResponse `json:"countries"`
	Addresses       []reviewAddressResponse `json:"addresses"`
	Networks        []reviewNetworkResponse `json:"networks"`
}

// readReviewYear defaults to the current UTC year. A year is a whole number in
// canonical form, so a link cannot quietly open a different one.
func readReviewYear(writer http.ResponseWriter, request *http.Request, now time.Time) (int, bool) {
	values, present := request.URL.Query()["year"]
	if !present {
		return now.Year(), true
	}
	year, err := strconv.Atoi(values[0])
	if len(values) != 1 || err != nil || year < minReviewYear || year > maxReviewYear || strconv.Itoa(year) != values[0] {
		writeFieldError(writer, http.StatusBadRequest, "year", "year must be a single whole number from 1970 to 9999")
		return 0, false
	}
	return year, true
}

// handleReview reports one calendar year in UTC. Day figures cover only what
// retention kept, which the response states through first_recorded_at.
func (s *Server) handleReview(writer http.ResponseWriter, request *http.Request) {
	year, ok := readReviewYear(writer, request, time.Now().UTC())
	if !ok {
		return
	}
	machines, err := s.resolveMachines(request)
	if err != nil {
		s.logger.Error("resolve machines", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the machine list")
		return
	}
	span := store.TimeRange{
		From: time.Date(year, time.January, 1, 0, 0, 0, 0, time.UTC),
		To:   time.Date(year+1, time.January, 1, 0, 0, 0, 0, time.UTC),
	}
	review, err := s.store.ReviewYear(request.Context(), machines, span)
	if err != nil {
		s.logger.Error("year review", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the year in review")
		return
	}
	writeJSON(writer, http.StatusOK, toReviewResponse(year, span, len(machines), s.config.RetentionDays, review))
}

func toReviewResponse(year int, span store.TimeRange, machineCount, retentionDays int, review store.YearReview) reviewResponse {
	response := reviewResponse{
		Year: year, From: span.From, To: span.To, RetentionDays: retentionDays, MachineCount: machineCount,
		FirstRecordedAt: review.FirstRecorded, LastRecordedAt: review.LastRecorded,
		Opens: review.Opens, TrappedSeconds: review.TrappedSeconds, BytesSent: review.BytesSent,
		DistinctIPs: review.DistinctIPs, CountryCount: review.CountryCount,
		Days:      make([]reviewDayResponse, 0, len(review.Days)),
		Hours:     review.Hours[:],
		Machines:  make([]reviewCountResponse, 0, len(review.Machines)),
		Ports:     make([]reviewCountResponse, 0, len(review.Ports)),
		Countries: make([]reviewCountryResponse, 0, len(review.Countries)),
		Addresses: make([]reviewAddressResponse, 0, len(review.Addresses)),
		Networks:  make([]reviewNetworkResponse, 0, len(review.Networks)),
	}
	for _, day := range review.Days {
		entry := reviewDayResponse{Day: day.Day.Format(reviewDateLayout), Opens: day.Opens}
		response.Days = append(response.Days, entry)
		response.Months[day.Day.Month()-1] += day.Opens
		// Earlier days win ties, so the answer is stable between refreshes.
		if response.BusiestDay == nil || day.Opens > response.BusiestDay.Opens {
			response.BusiestDay = &reviewDayResponse{Day: entry.Day, Opens: entry.Opens}
		}
		if response.QuietestDay == nil || day.Opens < response.QuietestDay.Opens {
			response.QuietestDay = &reviewDayResponse{Day: entry.Day, Opens: entry.Opens}
		}
	}
	for _, machine := range review.Machines {
		response.Machines = append(response.Machines, reviewCountResponse{Name: machine.Name, Opens: machine.Opens})
	}
	for _, port := range review.Ports {
		response.Ports = append(response.Ports, reviewCountResponse{Name: port.Name, Opens: port.Opens})
	}
	for _, country := range review.Countries {
		response.Countries = append(response.Countries, reviewCountryResponse{
			Country: country.Country, CountryCode: country.CountryCode, CountryKey: country.CountryKey, Addresses: country.Attackers,
		})
	}
	for _, address := range review.Addresses {
		response.Addresses = append(response.Addresses, reviewAddressResponse(address))
	}
	for _, network := range review.Networks {
		response.Networks = append(response.Networks, reviewNetworkResponse(network))
	}
	return response
}
