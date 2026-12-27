package store

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestScratchDirectoryLivesOnTheDataVolume(t *testing.T) {
	t.Setenv(envSQLiteTempDirectory, "")
	dataDirectory := t.TempDir()
	stale := filepath.Join(dataDirectory, scratchDirectoryName, "etilqs_left_by_a_killed_process")
	if err := os.MkdirAll(filepath.Dir(stale), backupDirMode); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(stale, []byte("x"), backupFileMode); err != nil {
		t.Fatal(err)
	}

	directory, err := UseScratchDirectory(dataDirectory)
	if err != nil {
		t.Fatalf("UseScratchDirectory: %v", err)
	}
	if directory != filepath.Join(dataDirectory, scratchDirectoryName) || os.Getenv(envSQLiteTempDirectory) != directory {
		t.Fatalf("scratch directory = %q, environment = %q", directory, os.Getenv(envSQLiteTempDirectory))
	}
	if info, err := os.Stat(directory); err != nil || info.Mode().Perm() != backupDirMode {
		t.Fatalf("scratch directory mode: %v, %v", info, err)
	}
	if _, err := os.Lstat(stale); !os.IsNotExist(err) {
		t.Fatalf("a stale scratch file survived startup: %v", err)
	}
}

func TestScratchDirectoryChosenByTheOperatorIsLeftAlone(t *testing.T) {
	chosen := t.TempDir()
	kept := filepath.Join(chosen, "not-ours")
	if err := os.WriteFile(kept, []byte("x"), backupFileMode); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envSQLiteTempDirectory, chosen)
	dataDirectory := t.TempDir()

	directory, err := UseScratchDirectory(dataDirectory)
	if err != nil || directory != chosen || os.Getenv(envSQLiteTempDirectory) != chosen {
		t.Fatalf("UseScratchDirectory = %q, %v; want the operator's %q", directory, err, chosen)
	}
	if _, err := os.Stat(kept); err != nil {
		t.Fatalf("a file in the operator's directory was removed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dataDirectory, scratchDirectoryName)); !os.IsNotExist(err) {
		t.Fatalf("an unused scratch directory was created: %v", err)
	}
}

// A process killed mid-backup, mid-upload or mid-verification leaves full-size
// database copies that no list shows and nothing else removes.
func TestStartupReclaimsOnlyRecognisedLeftovers(t *testing.T) {
	_, manager, directory := newBackupManager(t, 5)
	backup, err := manager.Create(context.Background())
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	dataDirectory := filepath.Dir(manager.databasePath)
	database := filepath.Base(manager.databasePath)
	verifyBesideBackups := filepath.Join(directory, ".endlessh-verify-123")
	verifyBesideDatabase := filepath.Join(dataDirectory, ".endlessh-verify-456")
	for _, path := range []string{verifyBesideBackups, verifyBesideDatabase} {
		if err := os.MkdirAll(path, backupDirMode); err != nil {
			t.Fatal(err)
		}
	}
	abandoned := []string{
		filepath.Join(directory, ".snapshot-111"),
		filepath.Join(directory, ".snapshot-111-wal"),
		filepath.Join(directory, "upload-222.db"),
		filepath.Join(directory, "upload-222.db-shm"),
		filepath.Join(verifyBesideBackups, "upgrade.db"),
		filepath.Join(verifyBesideDatabase, "upgrade.db"),
		filepath.Join(dataDirectory, database+restorePendingExt+".partial-333"),
	}
	kept := []string{
		filepath.Join(directory, backup.Name),
		filepath.Join(directory, "notes.txt"),
		filepath.Join(directory, "upload-notes.txt"),
		manager.databasePath,
		manager.databasePath + restorePendingExt,
		manager.databasePath + restorePreviousExt,
		manager.databasePath + restorePendingExt + ".rejected",
		filepath.Join(dataDirectory, "other.db.restore.partial-1"),
	}
	for _, path := range append(append([]string{}, abandoned...), kept[1:]...) {
		if path == manager.databasePath {
			continue
		}
		if err := os.WriteFile(path, []byte("x"), backupFileMode); err != nil {
			t.Fatal(err)
		}
	}

	removed, err := manager.ReclaimAbandoned()
	if err != nil {
		t.Fatalf("ReclaimAbandoned: %v", err)
	}
	// Two verification directories count once each, with their contents.
	if removed != 7 {
		t.Errorf("removed %d entries, want 7", removed)
	}
	for _, path := range append(abandoned, verifyBesideBackups, verifyBesideDatabase) {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			t.Errorf("abandoned %s survived: %v", filepath.Base(path), err)
		}
	}
	for _, path := range kept {
		if _, err := os.Lstat(path); err != nil {
			t.Errorf("%s was removed: %v", filepath.Base(path), err)
		}
	}
	if again, err := manager.ReclaimAbandoned(); err != nil || again != 0 {
		t.Errorf("second pass removed %d, %v", again, err)
	}
}
