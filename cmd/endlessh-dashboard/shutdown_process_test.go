package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"endlessh-dashboard/internal/store"
)

// This helper is a separately reaped process so signal handling and run's
// resource defers are exercised without signalling the test runner itself.
func TestShutdownProcessHelper(t *testing.T) {
	if os.Getenv("ENDLESSH_SHUTDOWN_HELPER") != "1" {
		return
	}
	if err := runUntilStopped(run); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(42)
	}
	os.Exit(0)
}

func TestSIGTERMJoinsBlockedScrapeAndEnrichment(t *testing.T) {
	ctx := context.Background()
	directory := t.TempDir()
	path := filepath.Join(directory, "endlessh.db")
	scrapeEntered, scrapeCancelled := make(chan struct{}), make(chan struct{})
	geoEntered, geoCancelled := make(chan struct{}), make(chan struct{})
	var scrapeOnce, geoOnce sync.Once
	mock := func(entered, cancelled chan struct{}, once *sync.Once) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			once.Do(func() { close(entered) })
			<-r.Context().Done()
			close(cancelled)
		}))
	}
	scrapeServer := mock(scrapeEntered, scrapeCancelled, &scrapeOnce)
	defer scrapeServer.Close()
	geoServer := mock(geoEntered, geoCancelled, &geoOnce)
	defer geoServer.Close()
	_, rawPort, err := net.SplitHostPort(scrapeServer.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, _ := strconv.Atoi(rawPort)
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Migrate(ctx); err != nil {
		db.Close()
		t.Fatal(err)
	}
	m, err := db.CreateMachine(ctx, store.Machine{Name: "blocked local mock", Host: "127.0.0.1", Port: port, MetricsPath: "/metrics", Enabled: true})
	if err != nil {
		db.Close()
		t.Fatal(err)
	}
	if err = db.ApplyScrape(ctx, store.ScrapeDelta{MachineID: m.ID, At: time.Now().UTC(), Attackers: []store.AttackerDelta{{IPAddress: "8.8.8.8", Connections: 1}}}); err != nil {
		db.Close()
		t.Fatal(err)
	}
	db.Close()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(directory, "shutdown.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	defer logFile.Close()
	child := exec.Command(executable, "-test.run=^TestShutdownProcessHelper$")
	child.Env = []string{"ENDLESSH_SHUTDOWN_HELPER=1", "DATA_DIR=" + directory, "LISTEN_ADDR=127.0.0.1:0", "ADMIN_USERNAME=fixture", "ADMIN_PASSWORD=temporary-shutdown-test-password", "GEOIP_MMDB_PATH=", "GEOIP_ONLINE=true", "GEOIP_ONLINE_RATE_PER_MINUTE=45", "GEOIP_ONLINE_ENDPOINT=" + geoServer.URL + "/{ip}", "SCRAPE_ALLOWLIST_CIDRS=127.0.0.0/8", "SCRAPE_INTERVAL=1h", "SCRAPE_TIMEOUT=30s", "BACKUP_DAILY=true"}
	child.Stdout = logFile
	child.Stderr = logFile
	if err = child.Start(); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- child.Wait() }()
	reaped := false
	defer func() {
		if !reaped {
			child.Process.Kill()
			<-done
		}
		raw, _ := os.ReadFile(logPath)
		t.Logf("subprocess log:\n%s", raw)
	}()
	awaitProcessEvent := func(event <-chan struct{}) {
		t.Helper()
		select {
		case <-event:
		case err := <-done:
			reaped = true
			raw, _ := os.ReadFile(logPath)
			t.Fatalf("child exited before blocked work: %v\n%s", err, raw)
		case <-time.After(8 * time.Second):
			t.Fatal("local mock was not reached")
		}
	}
	awaitProcessEvent(scrapeEntered)
	awaitProcessEvent(geoEntered)
	started := time.Now()
	if err = child.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case err = <-done:
		reaped = true
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("SIGTERM did not stop cancellable workers promptly")
	}
	if time.Since(started) > 5*time.Second {
		t.Fatal("shutdown exceeded the fixture budget")
	}
	awaitProcessEvent(scrapeCancelled)
	awaitProcessEvent(geoCancelled)
	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "background workers and HTTP handlers stopped") || strings.Contains(string(raw), "shutdown timed out") {
		t.Fatalf("missing graceful completion log: %s", raw)
	}
	reopened, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	var integrity string
	if err = reopened.DB().QueryRow("PRAGMA integrity_check").Scan(&integrity); err != nil || integrity != "ok" {
		t.Fatal("shutdown damaged fixture database", integrity, err)
	}
	for _, pattern := range []string{"backups/.snapshot-*", "backups/.endlessh-verify-*"} {
		pending, err := filepath.Glob(filepath.Join(directory, pattern))
		if err != nil || len(pending) != 0 {
			t.Fatal("cancelled backup left temporary work", pending, err)
		}
	}
}

// With no supervisor at all, a restore has to bring the dashboard back by
// itself: same process, staged file applied, listener answering again.
func TestRestoreRestartsInTheSameProcess(t *testing.T) {
	const (
		username     = "fixture"
		seedPassword = "temporary-restore-seed-password"
		newPassword  = "temporary-restore-new-password"
	)
	directory := t.TempDir()
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := probe.Addr().String()
	probe.Close()
	base := "http://" + address

	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(directory, "restore.log")
	logFile, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	defer logFile.Close()
	child := exec.Command(executable, "-test.run=^TestShutdownProcessHelper$")
	child.Env = []string{"ENDLESSH_SHUTDOWN_HELPER=1", "DATA_DIR=" + directory, "LISTEN_ADDR=" + address,
		"ADMIN_USERNAME=" + username, "ADMIN_PASSWORD=" + seedPassword, "SECURE_COOKIES=off", "GEOIP_MMDB_PATH="}
	child.Stdout, child.Stderr = logFile, logFile
	if err = child.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	go func() { exited <- child.Wait() }()
	reaped := false
	defer func() {
		if !reaped {
			child.Process.Kill()
			<-exited
		}
		raw, _ := os.ReadFile(logPath)
		t.Logf("subprocess log:\n%s", raw)
	}()

	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Jar: jar, Timeout: 5 * time.Second}
	defer client.CloseIdleConnections()
	awaitHealthy := func(stage string) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			select {
			case err := <-exited:
				reaped = true
				t.Fatalf("%s: the process exited instead of serving: %v", stage, err)
			default:
			}
			response, err := client.Get(base + "/healthz")
			if err == nil {
				response.Body.Close()
				if response.StatusCode == http.StatusOK {
					return
				}
			}
			time.Sleep(50 * time.Millisecond)
		}
		t.Fatalf("%s: /healthz never answered", stage)
	}
	// call sends one JSON request and decodes a JSON answer when asked to.
	call := func(method, path, csrf string, body, target any) int {
		t.Helper()
		encoded, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		request, err := http.NewRequest(method, base+path, bytes.NewReader(encoded))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("X-CSRF-Token", csrf)
		response, err := client.Do(request)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer response.Body.Close()
		if target != nil {
			if err := json.NewDecoder(response.Body).Decode(target); err != nil {
				t.Fatalf("%s %s: %v", method, path, err)
			}
		}
		return response.StatusCode
	}
	signIn := func(password string) string {
		t.Helper()
		var session struct {
			CSRFToken string `json:"csrf_token"`
		}
		if status := call(http.MethodPost, "/api/login", "", map[string]string{"username": username, "password": password}, &session); status != http.StatusOK {
			t.Fatalf("sign-in returned %d", status)
		}
		return session.CSRFToken
	}

	awaitHealthy("first start")
	csrf := signIn(seedPassword)
	if status := call(http.MethodPost, "/api/password", csrf, map[string]string{"current_password": seedPassword, "new_password": newPassword}, nil); status != http.StatusNoContent {
		t.Fatalf("password change returned %d", status)
	}
	csrf = signIn(newPassword)
	var backup struct{ Name string }
	if status := call(http.MethodPost, "/api/backups", csrf, nil, &backup); status != http.StatusCreated {
		t.Fatalf("backup returned %d", status)
	}
	if status := call(http.MethodPost, "/api/backups/"+backup.Name+"/restore", csrf, nil, nil); status != http.StatusAccepted {
		t.Fatalf("restore returned %d", status)
	}

	database := filepath.Join(directory, "endlessh.db")
	deadline := time.Now().Add(15 * time.Second)
	applied := func() bool {
		raw, _ := os.ReadFile(logPath)
		return strings.Contains(string(raw), "applied a staged restore") && strings.Count(string(raw), "dashboard listening") == 2
	}
	for !applied() {
		select {
		case err := <-exited:
			reaped = true
			t.Fatalf("the process exited after the restore instead of restarting: %v", err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("the restore was never applied by a second run")
		}
		time.Sleep(50 * time.Millisecond)
	}
	awaitHealthy("after the restore")
	if _, err := os.Stat(database + ".restore"); !os.IsNotExist(err) {
		t.Fatalf("the staged restore is still pending: %v", err)
	}
	if _, err := os.Stat(database + ".previous"); err != nil {
		t.Fatalf("the replaced database was not kept: %v", err)
	}
	// The restored database holds the account as it was when the backup was taken.
	signIn(newPassword)

	if err = child.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case err = <-exited:
		reaped = true
		if err != nil {
			t.Fatalf("SIGTERM after a restore restart: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("SIGTERM did not stop the restarted run")
	}
}
