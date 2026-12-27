package api

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"endlessh-dashboard/internal/auth"
	"endlessh-dashboard/internal/registry"
	"endlessh-dashboard/internal/store"
)

func TestSharedGeographyScope(t *testing.T) {
	h := newSignedInHarness(t)
	a, b := h.seedMachine("first"), h.seedMachine("second")
	at := time.Date(2026, 5, 6, 12, 0, 0, 0, time.UTC)
	h.seedScrape(a.ID, at, "192.0.2.1", "Spain", 3, 100)
	h.seedScrape(b.ID, at, "192.0.2.2", "Italy", 4, 200)
	if err := h.store.ApplyScrape(t.Context(), store.ScrapeDelta{MachineID: b.ID, At: at,
		Attackers: []store.AttackerDelta{{IPAddress: "192.0.2.3", Country: "Japan"}}}); err != nil {
		t.Fatal(err)
	}
	b.Enabled = false
	if err := h.store.UpdateMachine(t.Context(), b); err != nil {
		t.Fatal(err)
	}
	const base = "/api/geo/countries?as_of=2026-05-06T12:00:03Z"
	const chips = "/api/attackers/countries?from=2026-05-05T12:01:00Z&to=2026-05-06T12:01:00Z"
	read := func(path, state string, count int) response {
		t.Helper()
		r := h.request(http.MethodGet, path, nil)
		assertStatus(t, path, r, 200)
		var rows []map[string]any
		r.decode(t, &rows)
		if got := r.header.Get("X-Geo-Cache"); got != state || len(rows) != count {
			t.Fatalf("%s: got %q, %d rows, want %q, %d", path, got, len(rows), state, count)
		}
		if _, err := time.Parse(time.RFC3339Nano, r.header.Get("X-Geo-Read-At")); err != nil {
			t.Fatal(err)
		}
		if r.header.Get("Cache-Control") != "no-store" {
			t.Fatal("geography must be revalidated by the application on each request")
		}
		return r
	}
	both := fmt.Sprintf("&machines=%d,%d", a.ID, b.ID)
	first := read(base+both, "miss", 2)
	reordered := fmt.Sprintf("/api/geo/countries?machines=%d,%d,%d,99999&as_of=2026-05-06T12:00:59Z", b.ID, a.ID, b.ID)
	again := read(reordered, "hit", 2)
	if !bytes.Equal(first.body, again.body) || first.header.Get("X-Geo-Read-At") != again.header.Get("X-Geo-Read-At") {
		t.Fatal("identical effective scope changed its result or read time")
	}
	if r := read(chips+both, "hit", 2); !bytes.Contains(r.body, []byte(`"count":1`)) || bytes.Contains(r.body, []byte("connections")) {
		t.Fatalf("country chips lost their response format: %s", r.body)
	}
	read(chips+both+"&basis=observed", "miss", 3)
	read(base, "miss", 1)
	read(base+fmt.Sprintf("&machines=%d", a.ID), "hit", 1)
	read(base+"&machines=0", "miss", 0)
	read("/api/geo/countries?as_of=2026-05-06T12:00:00Z"+both, "miss", 0)
	read(base+both+"&window=7d", "miss", 2)
	read("/api/geo/points?as_of=2026-05-06T12:00:03Z"+both, "miss", 0)
	assertStatus(t, "invalid range", h.request(http.MethodGet, base+both+"&to=bad", nil), 400)
	assertStatus(t, "logout", h.request(http.MethodPost, "/api/logout", nil), 204)
	response := h.request(http.MethodGet, base+both, nil)
	assertStatus(t, "cached request still requires a session", response, 401)
	if response.header.Get("X-Geo-Read-At") != "" {
		t.Fatal("returned cached metadata after logout")
	}
}

func TestGeographyAfterWritesAndRestore(t *testing.T) {
	h := newSignedInHarness(t)
	ctx := t.Context()
	when := time.Date(2026, 5, 6, 12, 0, 0, 0, time.UTC)
	const ip = "192.0.2.8"
	const points = "/api/geo/points?as_of=2026-05-06T12:01:00Z"
	const countries = "/api/geo/countries?as_of=2026-05-06T12:01:00Z"
	check := func(path, want, state string) {
		t.Helper()
		r := h.request(http.MethodGet, path, nil)
		assertStatus(t, path, r, 200)
		if got := r.header.Get("X-Geo-Cache"); got != state || !bytes.Contains(r.body, []byte(want)) {
			t.Fatalf("%s returned %s %s, want %s containing %s", path, got, r.body, state, want)
		}
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	m := h.seedMachine("before")
	check(countries, "[]", "miss")
	h.seedScrape(m.ID, when, ip, "Italy", 3, 100)
	check(countries, "Italy", "miss")
	check(points, "[]", "miss")
	check(points, "[]", "hit")
	lat, lon := at(41.9, 12.5)
	must(h.store.FinishEnrichment(ctx, store.EnrichmentResult{IPAddress: ip, At: when, Generation: "fixture",
		Location: &store.AttackerLocation{CountryCode: "IT", Latitude: lat, Longitude: lon}}))
	check(points, `"lat":41.9`, "miss")
	check(points, `"lat":41.9`, "hit")
	h.placeAttacker(ip, store.AttackerLocation{Latitude: new(42.5)})
	check(points, `"lat":42.5`, "miss")
	must(h.store.RecordScrapeSuccess(ctx, m.ID, when))
	check(points, `"lat":42.5`, "hit")
	info, err := h.server.backups.Create(ctx)
	must(err)
	m.Enabled = false
	must(h.store.UpdateMachine(ctx, m))
	check(points, "[]", "miss")
	explicit := points + fmt.Sprintf("&machines=%d", m.ID)
	check(explicit, `"lat":42.5`, "miss")
	_, err = h.store.Prune(ctx, when.Add(time.Minute))
	must(err)
	check(explicit, "[]", "miss")
	must(h.store.DeleteMachine(ctx, m.ID))
	check(explicit, "[]", "miss")
	check(points, "[]", "hit")

	// Restart against a staged snapshot just as the application does. Both the
	// cached empty registry and the cached empty map must disappear.
	must(h.server.backups.StageRestore(info.Name))
	h.httpServer.Close()
	must(h.store.Close())
	applied, err := store.ApplyPendingRestore(h.databasePath)
	must(err)
	if !applied {
		t.Fatal("snapshot was not applied")
	}
	db, err := store.Open(h.databasePath)
	must(err)
	t.Cleanup(func() { db.Close() })
	must(db.Migrate(ctx))
	must(store.ConfirmPendingRestore(h.databasePath))
	cfg := h.server.config
	restarted := NewServer(cfg, db, auth.NewService(db, cfg.SessionLifetime),
		registry.NewService(db, registry.NewValidator(nil, false)), nil, nil, h.prober, h.server.logger, testVersion, h.restart)
	h.httpServer = httptest.NewServer(restarted.Handler())
	t.Cleanup(h.httpServer.Close)
	h.logIn(replacementPassword)
	check(points, `"lat":42.5`, "miss")
	check(points, `"lat":42.5`, "hit")
}
