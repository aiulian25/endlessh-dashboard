package store

import (
	"context"
	"testing"
	"time"
)

// A committed scrape and the health it proves are one fact. Written apart, an
// interruption between them leaves fresh history under a machine still marked
// failing, and the next sample is then recorded as following a failure.
func TestSuccessfulScrapeCommitsHealthWithItsHistory(t *testing.T) {
	store, _ := newStore(t)
	ctx := context.Background()
	machine := createMachine(t, store, "alpha")
	if err := store.RecordScrapeFailure(ctx, machine.ID, baseTime, "timeout"); err != nil {
		t.Fatal(err)
	}
	registry := store.registryRevision.Load()

	at := baseTime.Add(time.Minute)
	applyScrape(t, store, ScrapeDelta{MachineID: machine.ID, At: at, Opens: 2, Successful: true})

	fetched, err := store.GetMachine(ctx, machine.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fetched.ConsecutiveFailures != 0 || fetched.LastError != "" {
		t.Errorf("a committed scrape left the machine failing: %d failures, %q", fetched.ConsecutiveFailures, fetched.LastError)
	}
	if fetched.LastOKAt == nil || !fetched.LastOKAt.Equal(at) || fetched.LastScrapeAt == nil || !fetched.LastScrapeAt.Equal(at) {
		t.Errorf("health timestamps = %v, %v; want %v", fetched.LastOKAt, fetched.LastScrapeAt, at)
	}
	if store.registryRevision.Load() == registry {
		t.Error("the machine list was not marked as changed")
	}
}

func TestScrapeThatCannotCommitLeavesHealthAndHistoryUntouched(t *testing.T) {
	store, _ := newStore(t)
	ctx := context.Background()
	machine := createMachine(t, store, "alpha")
	if err := store.RecordScrapeFailure(ctx, machine.ID, baseTime, "timeout"); err != nil {
		t.Fatal(err)
	}
	// The baseline is among the last things a scrape writes.
	if _, err := store.DB().Exec(`CREATE TRIGGER fail_baseline BEFORE INSERT ON counter_states
		BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END`); err != nil {
		t.Fatal(err)
	}

	err := store.ApplyScrape(ctx, ScrapeDelta{
		MachineID: machine.ID, At: baseTime.Add(time.Minute), Opens: 2, Successful: true,
		CounterStates: map[string]float64{"total:fixture|22": 2},
	})
	if err == nil {
		t.Fatal("ApplyScrape succeeded despite the storage failure")
	}
	fetched, err := store.GetMachine(ctx, machine.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fetched.ConsecutiveFailures != 1 || fetched.LastOKAt != nil {
		t.Errorf("health advanced without its history: %d failures, last ok %v", fetched.ConsecutiveFailures, fetched.LastOKAt)
	}
	assertInt(t, "rollups written", scanInt(t, store, "SELECT COUNT(*) FROM machine_rollups WHERE machine_id = ?", machine.ID), 0)
}
