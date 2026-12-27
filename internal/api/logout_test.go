package api

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"testing"
	"time"

	"endlessh-dashboard/internal/auth"
	"endlessh-dashboard/internal/store"
)

func logoutSessionToken(t *testing.T, h *harness) string {
	t.Helper()
	baseURL, err := url.Parse(h.httpServer.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, cookie := range h.client.Jar.Cookies(baseURL) {
		if cookie.Name == SessionCookieName {
			return cookie.Value
		}
	}
	return ""
}

func TestLogoutRevokesSessionAndClearsCookie(t *testing.T) {
	h := newHarness(t)
	h.logIn(seedPassword)
	token := logoutSessionToken(t, h)
	if token == "" {
		t.Fatal("login did not retain a session cookie")
	}

	answer := h.request(http.MethodPost, "/api/logout", nil)
	assertStatus(t, "logout", answer, http.StatusNoContent)
	if cookie := answer.sessionCookie(t); cookie.MaxAge >= 0 || cookie.Value != "" {
		t.Fatal("successful logout did not expire the session cookie")
	}
	if logoutSessionToken(t, h) != "" {
		t.Fatal("successful logout left a session cookie in the browser")
	}
	if _, _, err := h.store.GetSession(context.Background(), auth.HashToken(token), time.Now()); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatalf("session after successful logout: %v, want session not found", err)
	}
	assertStatus(t, "session after logout", h.request(http.MethodGet, "/api/session", nil), http.StatusUnauthorized)
}

func TestLogoutRevocationFailurePreservesSessionForRetry(t *testing.T) {
	h := newHarness(t)
	h.logIn(seedPassword)
	token := logoutSessionToken(t, h)
	if token == "" {
		t.Fatal("login did not retain a session cookie")
	}

	// Fail only DELETE, leaving authentication reads operational. Closing the
	// database would instead fail middleware before it reached the logout handler.
	if _, err := h.store.DB().Exec(`CREATE TRIGGER fail_logout_delete BEFORE DELETE ON sessions
		BEGIN SELECT RAISE(ABORT, 'synthetic revocation failure'); END`); err != nil {
		t.Fatalf("install isolated session-delete failure: %v", err)
	}

	answer := h.request(http.MethodPost, "/api/logout", nil)
	assertStatus(t, "logout when revocation fails", answer, http.StatusInternalServerError)
	if message := answer.errorPayload(t).Error; message != "could not sign you out; please try again" {
		t.Fatalf("logout error = %q, want a retryable public failure", message)
	}
	if len(answer.cookies) != 0 || logoutSessionToken(t, h) != token {
		t.Fatal("failed revocation changed the browser cookie, preventing a retry")
	}
	if _, _, err := h.store.GetSession(context.Background(), auth.HashToken(token), time.Now()); err != nil {
		t.Fatalf("failed revocation unexpectedly invalidated the persisted session: %v", err)
	}
	assertStatus(t, "session still active after failed revocation", h.request(http.MethodGet, "/api/session", nil), http.StatusOK)

	if _, err := h.store.DB().Exec("DROP TRIGGER fail_logout_delete"); err != nil {
		t.Fatalf("remove synthetic failure: %v", err)
	}
	assertStatus(t, "logout retry", h.request(http.MethodPost, "/api/logout", nil), http.StatusNoContent)
	if logoutSessionToken(t, h) != "" {
		t.Fatal("successful retry retained the browser cookie")
	}
	if _, _, err := h.store.GetSession(context.Background(), auth.HashToken(token), time.Now()); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatalf("session after successful retry: %v, want session not found", err)
	}
}

func TestLogoutStaleCSRFRequiresCurrentSessionToken(t *testing.T) {
	h := newHarness(t)
	h.logIn(seedPassword)
	staleCSRF := h.csrfToken
	// Another tab signs in and replaces the shared cookie, but the first tab
	// still holds the old session's CSRF token in memory.
	h.logIn(seedPassword)
	token := logoutSessionToken(t, h)

	answer := h.send(http.MethodPost, "/api/logout", staleCSRF, nil, nil)
	assertStatus(t, "logout from stale tab", answer, http.StatusForbidden)
	if len(answer.cookies) != 0 || logoutSessionToken(t, h) != token {
		t.Fatal("CSRF rejection changed the shared session cookie")
	}
	if _, _, err := h.store.GetSession(context.Background(), auth.HashToken(token), time.Now()); err != nil {
		t.Fatalf("CSRF rejection revoked the current session: %v", err)
	}

	refreshed := h.request(http.MethodGet, "/api/session", nil)
	assertStatus(t, "refresh current session", refreshed, http.StatusOK)
	var current sessionResponse
	refreshed.decode(t, &current)
	if current.CSRFToken == staleCSRF || current.CSRFToken == "" {
		t.Fatal("session refresh did not return the current CSRF token")
	}
	assertStatus(t, "logout with refreshed CSRF", h.send(http.MethodPost, "/api/logout", current.CSRFToken, nil, nil), http.StatusNoContent)
	if logoutSessionToken(t, h) != "" {
		t.Fatal("logout with refreshed CSRF retained the cookie")
	}
	if _, _, err := h.store.GetSession(context.Background(), auth.HashToken(token), time.Now()); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatalf("session after logout with refreshed CSRF: %v, want session not found", err)
	}
}

func TestLogoutExpiredSessionConfirmsUnauthorizedAndClearsCookie(t *testing.T) {
	h := newHarness(t)
	h.logIn(seedPassword)
	token := logoutSessionToken(t, h)
	if _, err := h.store.DB().Exec("UPDATE sessions SET expires_at = ? WHERE token_hash = ?", time.Now().Add(-time.Minute).Unix(), auth.HashToken(token)); err != nil {
		t.Fatalf("expire isolated session: %v", err)
	}

	answer := h.request(http.MethodPost, "/api/logout", nil)
	assertStatus(t, "logout after session expiry", answer, http.StatusUnauthorized)
	if cookie := answer.sessionCookie(t); cookie.MaxAge >= 0 || cookie.Value != "" {
		t.Fatal("expired session did not clear the browser cookie")
	}
	if logoutSessionToken(t, h) != "" {
		t.Fatal("expired session left a browser cookie")
	}
	if _, _, err := h.store.GetSession(context.Background(), auth.HashToken(token), time.Now()); !errors.Is(err, store.ErrSessionNotFound) {
		t.Fatalf("expired session remained valid: %v", err)
	}
}
