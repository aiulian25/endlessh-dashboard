package store

import (
	"errors"
	"testing"
	"time"
)

func TestReadRevisionsFollowCommittedChanges(t *testing.T) {
	s, _ := newStore(t)
	ctx := t.Context()
	registry, geography := s.RegistryRevision(), s.GeographyRevision()
	check := func(operation string, err error, registryChanged, geographyChanged bool) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", operation, err)
		}
		r, g := s.RegistryRevision(), s.GeographyRevision()
		if (r != registry) != registryChanged || (g != geography) != geographyChanged {
			t.Fatalf("%s: registry %d -> %d, geography %d -> %d", operation, registry, r, geography, g)
		}
		registry, geography = r, g
	}

	m := createMachine(t, s, "one")
	check("create", nil, true, true)
	check("order", s.SetMachineOrder(ctx, []int64{m.ID}), true, false)
	check("failure", s.RecordScrapeFailure(ctx, m.ID, baseTime, "fixture failure"), true, false)
	now := baseTime.Add(time.Minute)
	check("success", s.RecordScrapeSuccess(ctx, m.ID, now), true, false)
	if err := s.RecordScrapeFailure(ctx, m.ID, baseTime, "late"); !errors.Is(err, ErrObsoleteScrape) {
		t.Fatalf("obsolete status: %v", err)
	}
	check("obsolete status", nil, false, false)
	check("rollups alone", s.ApplyScrape(ctx, ScrapeDelta{MachineID: m.ID, At: now, Opens: 2}), false, false)
	const ip = "192.0.2.5"
	delta := ScrapeDelta{MachineID: m.ID, At: now, Attackers: []AttackerDelta{{IPAddress: ip, Connections: 1}}}
	check("activity", s.ApplyScrape(ctx, delta), false, true)
	delta.At = now.Add(time.Minute)
	delta.Attackers[0].Connections = 0
	check("observation only", s.ApplyScrape(ctx, delta), false, true)
	check("direct lookup", s.SetAttackerLocation(ctx, ip, AttackerLocation{Country: "Italy"}), false, true)
	result := EnrichmentResult{IPAddress: ip, At: now, Generation: "fixture", Outcome: "transient"}
	check("retry metadata", s.FinishEnrichment(ctx, result), false, false)
	result.Location = &AttackerLocation{CountryCode: "IT", Location: "Rome"}
	check("background lookup", s.FinishEnrichment(ctx, result), false, true)
	stats, err := s.Prune(ctx, delta.At)
	check("retention", err, false, true)
	if stats.Attackers != 1 {
		t.Fatalf("expected one attacker to be pruned, got %d", stats.Attackers)
	}
	check("late lookup", s.FinishEnrichment(ctx, result), false, false)
	m.Enabled = false
	check("disable", s.UpdateMachine(ctx, m), true, true)
	check("delete", s.DeleteMachine(ctx, m.ID), true, true)
}

func TestGeographyRevisionIgnoresRolledBackScrape(t *testing.T) {
	s, _ := newStore(t)
	m := createMachine(t, s, "one")
	// Abort after the first insert has already succeeded inside the transaction.
	if _, err := s.DB().Exec(`CREATE TRIGGER reject_second BEFORE INSERT ON attackers
		WHEN NEW.ip_address='192.0.2.2' BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END`); err != nil {
		t.Fatal(err)
	}
	before := s.GeographyRevision()
	err := s.ApplyScrape(t.Context(), ScrapeDelta{MachineID: m.ID, At: baseTime,
		Attackers: []AttackerDelta{{IPAddress: "192.0.2.1", Connections: 1}, {IPAddress: "192.0.2.2", Connections: 1}}})
	if err == nil || s.GeographyRevision() != before || scanInt(t, s, "SELECT COUNT(*) FROM attackers") != 0 {
		t.Fatalf("failed scrape must publish neither results nor a new revision, err=%v", err)
	}
}
