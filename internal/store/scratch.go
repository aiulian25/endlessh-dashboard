package store

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const (
	// envSQLiteTempDirectory is read by SQLite itself, ahead of TMPDIR.
	envSQLiteTempDirectory = "SQLITE_TMPDIR"
	scratchDirectoryName   = "sqlite-tmp"

	// Names of working files that exist only while an operation runs. Each is
	// used both to create the file and to recognise one a killed process left.
	snapshotTempPattern = ".snapshot-*"
	uploadTempPattern   = "upload-*.db"
	verifyTempPattern   = ".endlessh-verify-*"
	partialTempSuffix   = ".partial-*"
)

// UseScratchDirectory points SQLite's temporary files at the data volume. Large
// sorts and groupings spill there, and the container's /tmp is a small
// in-memory mount: past it, the map, the overview and the attacker list fail
// with "database or disk is full" while the volume still has room.
//
// A directory the operator chose through SQLITE_TMPDIR is used as it is.
// Otherwise the directory belongs to this process alone and is emptied here.
// Call it before any database is opened.
func UseScratchDirectory(dataDirectory string) (string, error) {
	if configured := os.Getenv(envSQLiteTempDirectory); configured != "" {
		return configured, nil
	}
	directory := filepath.Join(dataDirectory, scratchDirectoryName)
	if err := os.MkdirAll(directory, backupDirMode); err != nil {
		return "", fmt.Errorf("create scratch directory: %w", err)
	}
	if _, err := removeMatching(directory, "*"); err != nil {
		return "", fmt.Errorf("empty scratch directory: %w", err)
	}
	if err := os.Setenv(envSQLiteTempDirectory, directory); err != nil {
		return "", err
	}
	return directory, nil
}

// ReclaimAbandoned removes working copies a killed process left behind. Each
// can be as large as the database, none appears in the backup list, and the
// deferred cleanup that normally removes them never ran. Call it at startup,
// when no backup, upload or verification can be in progress.
func (m *BackupManager) ReclaimAbandoned() (int, error) {
	m.creating.Lock()
	defer m.creating.Unlock()
	inBackups, err := removeMatching(m.directory,
		snapshotTempPattern, uploadTempPattern, uploadTempPattern+"-wal", uploadTempPattern+"-shm", verifyTempPattern)
	if err != nil {
		return inBackups, err
	}
	besideDatabase, err := removeMatching(filepath.Dir(m.databasePath),
		filepath.Base(m.databasePath)+restorePendingExt+partialTempSuffix, verifyTempPattern)
	return inBackups + besideDatabase, err
}

// removeMatching deletes the entries of one directory whose names match a
// pattern, and nothing below or beside it. Names are matched one by one, so a
// directory path containing pattern characters is not itself interpreted.
func removeMatching(directory string, patterns ...string) (int, error) {
	entries, err := os.ReadDir(directory)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	removed := 0
	for _, entry := range entries {
		if !matchesAny(entry.Name(), patterns) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(directory, entry.Name())); err != nil {
			return removed, err
		}
		removed++
	}
	return removed, nil
}

func matchesAny(name string, patterns []string) bool {
	for _, pattern := range patterns {
		if matched, err := filepath.Match(pattern, name); err == nil && matched {
			return true
		}
	}
	return false
}
