package scrape

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

// The store tests prove the health write shares the history transaction; this
// checks the poller relies on it and leaves a recovered machine healthy.
func TestSuccessfulPollClearsAnEarlierFailure(t *testing.T) {
	db, p, _, m := newScrapeFixture(t, "normal.txt")
	ctx := context.Background()
	if err := db.RecordScrapeFailure(ctx, m.ID, time.Now().UTC().Add(-time.Minute), "timeout", m.TargetGeneration); err != nil {
		t.Fatal(err)
	}
	p.pollOne(ctx, m)
	current, err := db.GetMachine(ctx, m.ID)
	if err != nil {
		t.Fatal(err)
	}
	if current.ConsecutiveFailures != 0 || current.LastOKAt == nil {
		t.Fatalf("after a committed scrape: %d failures, last ok %v", current.ConsecutiveFailures, current.LastOKAt)
	}
	if !p.due(m.ID, m.TargetGeneration) {
		t.Fatal("a recovered machine is still backing off")
	}
}

// Port 2222 is seen at T0, missing at T1, the scrape fails at T2, and the port
// returns changed at T3. Its growth may reach back to T0, the last time it was
// read, not to T1, the last whole-machine success.
func TestRecoveredPortKeepsItsEarliestLowerBound(t *testing.T) {
	db := newTestStore(t)
	ctx := context.Background()
	m, err := db.CreateMachine(ctx, store.Machine{Name: "ports", Host: "192.0.2.1", Port: 2112, MetricsPath: "/metrics", Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	p := newTestPoller(t, db)
	start := time.Date(2026, 11, 6, 0, 0, 0, 0, time.UTC)
	apply := func(minute, a, b int) {
		snapshot, err := Parse(strings.NewReader(portFixture(a, b)))
		if err != nil {
			t.Fatal(err)
		}
		if err = p.applySnapshot(ctx, m, start.Add(time.Duration(minute)*time.Minute), snapshot); err != nil {
			t.Fatal(err)
		}
	}
	apply(0, 100, 200)
	apply(1, 110, -1)
	if err = db.RecordScrapeFailure(ctx, m.ID, start.Add(2*time.Minute), "timeout", m.TargetGeneration); err != nil {
		t.Fatal(err)
	}
	apply(3, 120, 230)

	var from, to int64
	err = db.DB().QueryRow(`SELECT uncertain_from, uncertain_to FROM port_rollups WHERE machine_id = ? AND port = '2222' AND bucket = ?`,
		m.ID, start.Add(3*time.Minute).Unix()).Scan(&from, &to)
	if err != nil {
		t.Fatal(err)
	}
	if from != start.Unix() || to != start.Add(3*time.Minute).Unix() {
		t.Fatalf("recovered port interval = %s to %s, want it to start when the port was last read (%s)",
			time.Unix(from, 0).UTC().Format(time.TimeOnly), time.Unix(to, 0).UTC().Format(time.TimeOnly), start.Format(time.TimeOnly))
	}
	// Port 22 was read at T1, so its interval starts there.
	if err = db.DB().QueryRow(`SELECT uncertain_from FROM port_rollups WHERE machine_id = ? AND port = '22' AND bucket = ?`,
		m.ID, start.Add(3*time.Minute).Unix()).Scan(&from); err != nil || from != start.Add(time.Minute).Unix() {
		t.Fatalf("continuously read port interval starts at %d (%v), want T1", from, err)
	}
}

func TestStatusWriteFailureStillBacksOffLocally(t *testing.T) {
	db, p, _, m := newScrapeFixture(t, "normal.txt")
	ctx := context.Background()
	if _, err := db.DB().Exec(`CREATE TRIGGER fail_status BEFORE UPDATE OF last_error ON machines
		BEGIN SELECT RAISE(ABORT, 'synthetic status write failure'); END`); err != nil {
		t.Fatal(err)
	}
	p.recordFailure(ctx, m, time.Now().UTC(), errors.New("request failed"))
	if p.due(m.ID, m.TargetGeneration) {
		t.Fatal("a failing target whose status could not be stored is retried at once")
	}
}

func TestMachineReadErrorIsNotTreatedAsObsoleteWork(t *testing.T) {
	db, p, _, m := newScrapeFixture(t, "normal.txt")
	p.mutex.Lock()
	p.scheduling = true
	p.scheduledGenerations = map[int64]int64{m.ID: m.TargetGeneration}
	p.mutex.Unlock()
	if !p.due(m.ID, m.TargetGeneration) {
		t.Fatal("a new machine should be due")
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	p.pollOne(context.Background(), m)
	if p.due(m.ID, m.TargetGeneration) {
		t.Fatal("a database read error left the machine due again at once")
	}
}
