package api

import (
	"errors"
	"net/http"
	"time"

	"endlessh-dashboard/internal/registry"
	"endlessh-dashboard/internal/store"
)

const (
	statusOK       = "ok"
	statusDegraded = "degraded"
	statusDown     = "down"
	statusDisabled = "disabled"
	statusStale    = "stale"
	statusNever    = "never_scraped"

	// degradedAfterFailures is the point where a machine stops being a blip and
	// starts being a problem worth showing in red.
	degradedAfterFailures = 1
	downAfterFailures     = 3

	// The sidebar sparkline draws the last hour as twelve five-minute buckets.
	activityBuckets       = 12
	activityBucketSeconds = 300
)

type machineIdentityResponse struct {
	ActivityThresholdSeconds float64    `json:"activity_threshold_seconds"`
	ID                       int64      `json:"id"`
	Name                     string     `json:"name"`
	Host                     string     `json:"host"`
	Port                     int        `json:"port"`
	MetricsPath              string     `json:"metrics_path"`
	GroupLabel               string     `json:"group_label"`
	Enabled                  bool       `json:"enabled"`
	Status                   string     `json:"status"`
	LastScrapeAt             *time.Time `json:"last_scrape_at"`
	LastOKAt                 *time.Time `json:"last_ok_at"`
	ConsecutiveFailures      int        `json:"consecutive_failures"`
	LastError                string     `json:"last_error"`
	Colour                   string     `json:"colour"`
	TargetChangedAt          *time.Time `json:"target_changed_at,omitempty"`
}

type machineResponse struct {
	machineIdentityResponse
	TrappedNow       int                        `json:"trapped_now"`
	Activity         []float64                  `json:"activity"`
	ActivityCoverage []string                   `json:"activity_coverage"`
	Collection       *machineCollectionResponse `json:"collection,omitempty"`
}

type machineCollectionResponse struct {
	Baseline       bool `json:"baseline"`
	Sampled        bool `json:"sampled"`
	UndatedIPs     bool `json:"undated_ips"`
	MeasuredGrowth bool `json:"measured_growth"`
}

type machineRequest struct {
	Name        string `json:"name"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	MetricsPath string `json:"metrics_path"`
	GroupLabel  string `json:"group_label"`
	Enabled     *bool  `json:"enabled"`
	Colour      string `json:"colour"`
}

func (r machineRequest) toInput() registry.MachineInput {
	enabled := true
	if r.Enabled != nil {
		enabled = *r.Enabled
	}
	return registry.MachineInput{
		Name:        r.Name,
		Host:        r.Host,
		Port:        r.Port,
		MetricsPath: r.MetricsPath,
		GroupLabel:  r.GroupLabel,
		Enabled:     enabled,
		Colour:      r.Colour,
	}
}

// maxMachineOrderIDs bounds the reorder payload. The sidebar can only hold as
// many machines as are registered, so a list far longer than any plausible
// install is not an order — it is someone seeing how much work one request can
// make the database do.
const maxMachineOrderIDs = 1000

type machineOrderRequest struct {
	MachineIDs []int64 `json:"machine_ids"`
}

// handleReorderMachines stores the sidebar order. It changes no scrape target
// and no credential — the worst a malformed body can do is arrange the list
// badly, which the operator can drag back.
func (s *Server) handleReorderMachines(writer http.ResponseWriter, request *http.Request) {
	var payload machineOrderRequest
	if !decodeJSON(writer, request, &payload) {
		return
	}
	if len(payload.MachineIDs) > maxMachineOrderIDs {
		writeError(writer, http.StatusBadRequest, "that is more machines than this dashboard can hold")
		return
	}
	if err := s.registry.Reorder(request.Context(), payload.MachineIDs); err != nil {
		s.logger.Error("reorder machines", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not save the machine order")
		return
	}
	writer.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleListMachines(writer http.ResponseWriter, request *http.Request) {
	// Selection and routing only need the registry, even for disabled history.
	identity := request.URL.Query().Get("view") == "identity"
	list := s.store.ListMachinesWithCollection
	if identity {
		list = s.listMachines
	}
	machines, err := list(request.Context())
	if err != nil {
		s.logger.Error("list machines", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load the machine list")
		return
	}

	if identity {
		responses := make([]machineIdentityResponse, 0, len(machines))
		for _, machine := range machines {
			responses = append(responses, toMachineIdentity(machine, s.config.StaleClientThreshold().Seconds()))
		}
		writeJSON(writer, http.StatusOK, responses)
		return
	}

	now := time.Now().UTC()
	trappedNow, err := s.store.TrappedNowByMachine(request.Context(), now.Add(-s.config.StaleClientThreshold()))
	if err != nil {
		s.logger.Error("count trapped clients", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load machine activity")
		return
	}

	activity, err := s.store.RecentActivityByMachine(request.Context(), now, activityBucketSeconds, activityBuckets)
	if err != nil {
		s.logger.Error("recent machine activity", "error", err)
		writeError(writer, http.StatusInternalServerError, "could not load machine activity")
		return
	}

	coverage, err := s.store.RecentCoverageByMachine(request.Context(), now, activityBucketSeconds, activityBuckets)
	if err != nil {
		writeError(writer, http.StatusInternalServerError, "could not load machine coverage")
		return
	}
	responses := make([]machineResponse, 0, len(machines))
	for _, machine := range machines {
		response := toMachineResponse(machine, trappedNow[machine.ID], activity[machine.ID], s.config.StaleClientThreshold().Seconds())
		if value := coverage[machine.ID]; value != nil {
			response.ActivityCoverage = value
		}
		responses = append(responses, response)
	}
	writeJSON(writer, http.StatusOK, responses)
}

func (s *Server) handleCreateMachine(writer http.ResponseWriter, request *http.Request) {
	var payload machineRequest
	if !decodeJSON(writer, request, &payload) {
		return
	}

	machine, err := s.registry.Create(request.Context(), payload.toInput())
	if s.writeRegistryError(writer, err, "could not add the machine") {
		return
	}
	writeJSON(writer, http.StatusCreated, toMachineResponse(machine, 0, nil, s.config.StaleClientThreshold().Seconds()))
}

func (s *Server) handleUpdateMachine(writer http.ResponseWriter, request *http.Request) {
	id, ok := pathID(request)
	if !ok {
		writeError(writer, http.StatusBadRequest, "that machine id is not valid")
		return
	}

	var payload machineRequest
	if !decodeJSON(writer, request, &payload) {
		return
	}

	machine, err := s.registry.Update(request.Context(), id, payload.toInput())
	if s.writeRegistryError(writer, err, "could not update the machine") {
		return
	}
	writeJSON(writer, http.StatusOK, toMachineResponse(machine, 0, nil, s.config.StaleClientThreshold().Seconds()))
}

func (s *Server) handleDeleteMachine(writer http.ResponseWriter, request *http.Request) {
	id, ok := pathID(request)
	if !ok {
		writeError(writer, http.StatusBadRequest, "that machine id is not valid")
		return
	}

	err := s.registry.Delete(request.Context(), id)
	if s.writeRegistryError(writer, err, "could not delete the machine") {
		return
	}
	writer.WriteHeader(http.StatusNoContent)
}

// writeRegistryError maps domain errors onto responses and reports whether it
// handled one, so each handler stays a straight line.
func (s *Server) writeRegistryError(writer http.ResponseWriter, err error, fallback string) bool {
	if err == nil {
		return false
	}

	var validationError *registry.ValidationError
	if errors.As(err, &validationError) {
		writeFieldError(writer, http.StatusBadRequest, validationError.Field, validationError.Message)
		return true
	}
	if errors.Is(err, store.ErrMachineNotFound) {
		writeError(writer, http.StatusNotFound, "that machine no longer exists")
		return true
	}

	s.logger.Error("machine registry", "error", err)
	writeError(writer, http.StatusInternalServerError, fallback)
	return true
}

func toMachineIdentity(machine store.Machine, thresholdSeconds float64) machineIdentityResponse {
	return machineIdentityResponse{ActivityThresholdSeconds: thresholdSeconds,
		ID:                  machine.ID,
		Name:                machine.Name,
		Host:                machine.Host,
		Port:                machine.Port,
		MetricsPath:         machine.MetricsPath,
		GroupLabel:          machine.GroupLabel,
		Enabled:             machine.Enabled,
		Status:              machineStatusAt(machine, time.Now().UTC(), time.Duration(thresholdSeconds*float64(time.Second))),
		LastScrapeAt:        machine.LastScrapeAt,
		LastOKAt:            machine.LastOKAt,
		ConsecutiveFailures: machine.ConsecutiveFailures,
		LastError:           machine.LastError,
		Colour:              machine.Colour,
		TargetChangedAt:     machine.TargetChangedAt,
	}
}

func toMachineResponse(machine store.Machine, trappedNow int, activity []float64, thresholdSeconds float64) machineResponse {
	response := machineResponse{
		machineIdentityResponse: toMachineIdentity(machine, thresholdSeconds),
		TrappedNow:              trappedNow,
		Activity:                denseActivity(activity),
		ActivityCoverage:        unknownActivityCoverage(),
	}
	if machine.Collection != nil {
		collection := machineCollectionResponse(*machine.Collection)
		response.Collection = &collection
	}
	return response
}

// denseActivity keeps the response contract the sparkline relies on: exactly
// activityBuckets numbers, never a nil slice — that would marshal to JSON null.
func denseActivity(activity []float64) []float64 {
	if len(activity) == activityBuckets {
		return activity
	}
	return make([]float64, activityBuckets)
}

func unknownActivityCoverage() []string {
	result := make([]string, activityBuckets)
	for i := range result {
		result[i] = "unknown"
	}
	return result
}

func machineStatusAt(machine store.Machine, now time.Time, maxAge time.Duration) string {
	if !machine.Enabled {
		return statusDisabled
	}
	if machine.ConsecutiveFailures >= downAfterFailures {
		return statusDown
	}
	if machine.LastOKAt == nil {
		return statusNever
	}
	if now.Sub(*machine.LastOKAt) > maxAge || machine.LastOKAt.After(now) {
		return statusStale
	}
	if machine.ConsecutiveFailures >= degradedAfterFailures {
		return statusDegraded
	}
	return statusOK
}
