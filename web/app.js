import { updateWithFocus, focusHeading, orderChildren } from './focus.js';
import { attackerState, attackerHash, scopedHash } from './navigation.js';
import { createScope } from './scope.js';
import { timeScope, setTimeScope, toggleFreeze, WINDOWS } from './time-range.js';
import { panelState } from './panel-state.js';
import { latestRequests, isAbortError, serializedRefresh } from './requests.js';
/* Endlessh Dashboard — shell, router, session, shared helpers. */

export const API_BASE = 'api';
const THEME_KEY = 'endlessh-theme';
const MACHINES_KEY = 'endlessh-machines';
const CSRF_HEADER = 'X-CSRF-Token';

export const THEME_DARK = 'dark';
export const THEME_LIGHT = 'light';
export const THEME_SYSTEM = 'system';

const STATUS_OK = 'ok';
const STATUS_DEGRADED = 'degraded';
const STATUS_STALE = 'stale';
const STATUS_NEVER = 'never_scraped';
export const STATUS_DOWN = 'down';
const STATUS_DISABLED = 'disabled';

export const ATTACKER_TRAPPED = 'trapped';

const DEFAULT_REFRESH_SECONDS = 15;
const MIN_REFRESH_SECONDS = 5;
const MAX_REFRESH_SECONDS = 300;
const TOAST_MS = 5000;
const DEFAULT_ROUTE = 'overview';
const BACK_TO_TOP_THRESHOLD_PX = 400;

const PAGES = {
  overview: () => import('./overview.js'),
  machines: () => import('./machines.js'),
  attackers: () => import('./attackers.js'),
  review: () => import('./review.js'),
  settings: () => import('./settings.js'),
};

// Routes that no longer exist, and where they went. #/backups was a page in its
// own right until backups moved onto the settings page; a bookmark or an old
// link should land where the feature actually lives rather than silently
// falling back to the overview.
const MOVED_ROUTES = { backups: 'settings' };

/* ---------------- utilities ---------------- */

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

export function qs(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const text = search.toString();
  return text ? '?' + text : '';
}

const ICONS = {
  copy: { vb: 24, body: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1h1"/>' },
  chevronDown: { vb: 16, body: '<path d="M4 6l4 4 4-4"/>' },
  chevronLeft: { vb: 16, body: '<path d="M10 12L6 8l4-4"/>' },
  arrowUp: { vb: 24, body: '<path d="M12 19V5M5 12l7-7 7 7"/>' },
  sortDown: { vb: 16, body: '<path d="M8 3v10M4 9l4 4 4-4"/>' },
  sortUp: { vb: 16, body: '<path d="M8 13V3M4 7l4-4 4 4"/>' },
  search: { vb: 24, body: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>' },
  plus: { vb: 24, body: '<path d="M12 5v14M5 12h14"/>' },
  pencil: { vb: 24, body: '<path d="M4 20h4L18.5 9.5a2.5 2.5 0 0 0-3.5-3.5L4 16.5V20z"/>' },
  trash: { vb: 24, body: '<path d="M4 7h16M10 7V5h4v2M6.5 7l.9 12.1a1 1 0 0 0 1 .9h7.2a1 1 0 0 0 1-.9L17.5 7"/>' },
  download: { vb: 24, body: '<path d="M12 4v11M8 11l4 4 4-4M5 20h14"/>' },
  upload: { vb: 24, body: '<path d="M12 16V5M8 9l4-4 4 4M5 20h14"/>' },
  restore: { vb: 24, body: '<path d="M4 12a8 8 0 1 0 2.4-5.7M4 4.5V9h4.5"/>' },
  refresh: { vb: 24, body: '<path d="M20 12a8 8 0 1 1-2.4-5.7M20 4.5V9h-4.5"/>' },
  logout: { vb: 24, body: '<path d="M16 17l5-5-5-5M21 12H9M12 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h6"/>' },
  server: { vb: 24, body: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>' },
  alert: { vb: 24, body: '<path d="M12 4l8.5 15h-17z"/><path d="M12 10v4M12 17h.01"/>' },
  check: { vb: 24, body: '<path d="M4 12.5l5 5L20 6.5"/>' },
  info: { vb: 24, body: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 8h.01"/>' },
  archive: { vb: 24, body: '<rect x="3" y="4" width="18" height="5" rx="1.5"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>' },
  grip: { vb: 24, body: '<circle cx="9" cy="6" r="1.4"/><circle cx="15" cy="6" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="18" r="1.4"/><circle cx="15" cy="18" r="1.4"/>' },
};

export function icon(name, size = 16) {
  const spec = ICONS[name];
  if (!spec) return '';
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${spec.vb} ${spec.vb}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${spec.body}</svg>`;
}

/* ---------------- formatting ---------------- */

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;

export function fmtDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (seconds < MINUTE) return `${seconds}s`;
  const days = Math.floor(seconds / DAY);
  const hours = Math.floor((seconds % DAY) / HOUR);
  const minutes = Math.floor((seconds % HOUR) / MINUTE);
  const rest = seconds % MINUTE;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  return `${minutes}m ${String(rest).padStart(2, '0')}s`;
}

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
const BYTE_STEP = 1024;

export function fmtBytes(value) {
  let bytes = Math.max(0, Number(value) || 0);
  let unit = 0;
  while (bytes >= BYTE_STEP && unit < BYTE_UNITS.length - 1) {
    bytes /= BYTE_STEP;
    unit += 1;
  }
  const decimals = unit === 0 || bytes >= 100 ? 0 : 1;
  return `${bytes.toFixed(decimals)} ${BYTE_UNITS[unit]}`;
}

export function fmtNumber(value) {
  return Number(value || 0).toLocaleString();
}

export function fmtRelative(timestamp) {
  if (!timestamp) return 'never';
  const then = new Date(timestamp).getTime();
  if (Number.isNaN(then)) return 'never';
  const seconds = Math.round((Date.now() - then) / 1000);
  if (seconds < 5) return 'just now';
  if (seconds < 0) return 'just now';
  return `${fmtShortDuration(seconds)} ago`;
}

export function fmtShortDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(totalSeconds));
  if (seconds < MINUTE) return `${seconds}s`;
  if (seconds < HOUR) return `${Math.floor(seconds / MINUTE)}m`;
  if (seconds < DAY) return `${Math.floor(seconds / HOUR)}h`;
  return `${Math.floor(seconds / DAY)}d`;
}

export function fmtDateTime(timestamp) {
  if (!timestamp) return '—';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short',
  });
}

export function fmtDelta(value, formatter) {
  const number = Number(value) || 0;
  const sign = number < 0 ? '−' : '+';
  return `${sign}${formatter(Math.abs(number))}`;
}

/* ---------------- api ---------------- */

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

let session = null;
let loggingOut = false;
let logoutAttempt = null;

export function getSession() {
  return session;
}

export async function api(path, options = {}) {
  const { method = 'GET', body, allowAuthRedirect = true, signal } = options;
  const init = { method, signal, credentials: 'same-origin', headers: {} };
  signal?.throwIfAborted();
  const requestSession = session;

  // A FormData body goes as it is, with no Content-Type of ours: only the
  // browser knows the multipart boundary it has to name in that header.
  if (body instanceof FormData) {
    init.body = body;
  } else if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (method !== 'GET' && session && session.csrf_token) {
    init.headers[CSRF_HEADER] = session.csrf_token;
  }

  let response;
  try {
    response = await fetch(API_BASE + path, init);
  } catch (cause) {
    signal?.throwIfAborted();
    if (isAbortError(cause)) throw cause;
    throw new ApiError('Cannot reach the dashboard server.', 0);
  }

  signal?.throwIfAborted();
  if (response.status === 401) {
    if (allowAuthRedirect && !loggingOut && requestSession === session) showLogin();
    throw new ApiError('Your session has expired. Please sign in again.', 401);
  }
  if (response.status === 204) return null;

  const isJson = (response.headers.get('Content-Type') || '').includes('json');
  const payload = isJson ? await response.json().catch(() => null) : null;

  signal?.throwIfAborted();
  if (!response.ok) {
    const message = (payload && payload.error) || `Request failed (${response.status})`;
    throw new ApiError(message, response.status);
  }
  return options.includeHeaders ? { data: payload, headers: response.headers } : payload;
}

/* ---------------- toasts ---------------- */

export function toast(message, kind = 'info') {
  const host = document.getElementById('toasts');
  const live = document.getElementById('live');
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  const glyph = kind === 'error' ? 'alert' : kind === 'success' ? 'check' : 'info';
  node.innerHTML = `${icon(glyph, 16)}<span>${esc(message)}</span>`;
  host.appendChild(node);
  if (live) live.textContent = message;
  setTimeout(() => node.remove(), TOAST_MS);
}

async function copyInvestigation(event) {
  const button = event.target.closest('button[data-copy-ip], button[data-copy-link]');
  if (!button) return;
  const ip = button.dataset.copyIp;
  const label = ip ? 'IP' : 'Investigation link';
  // Keep the dashboard's install path. The hash holds the whole investigation.
  const value = ip || location.origin + location.pathname + location.hash;
  try {
    await navigator.clipboard.writeText(value);
    toast(label + ' copied.', 'success');
  } catch {
    // Clipboard access may be unavailable on a plain HTTP LAN installation.
    if (button.isConnected) window.prompt('Automatic copy unavailable. Copy the ' + label + ' below.', value);
  }
}

/* ---------------- modal ---------------- */

// The dialog sits outside the app shell, so hiding the shell does not hide it.
function discardModal() {
  const dialog = document.getElementById('modal');
  if (dialog.open) dialog.close();
  dialog.innerHTML = '';
}

export function openModal({ title, content, submitLabel = 'Save', cancelLabel = 'Cancel', danger = false, secondary = null, onSubmit }) {
  const dialog = document.getElementById('modal');
  dialog.innerHTML = '';

  const form = document.createElement('form');
  form.noValidate = true;
  form.innerHTML = `
    <div class="modal-head"><h2 class="modal-title" id="modal-title">${esc(title)}</h2></div>
    <div class="modal-body"></div>
    <div class="modal-foot">
      ${secondary ? `<button type="button" class="btn" data-secondary>${esc(secondary.label)}</button>` : ''}
      <button type="button" class="btn" data-close>${esc(cancelLabel)}</button>
      <button type="submit" class="btn ${danger ? 'btn-danger' : 'btn-primary'}">${esc(submitLabel)}</button>
    </div>`;

  const bodyHost = form.querySelector('.modal-body');
  if (typeof content === 'string') bodyHost.innerHTML = content;
  else if (content) bodyHost.appendChild(content);

  const submitButton = form.querySelector('button[type="submit"]');
  form.querySelector('[data-close]').addEventListener('click', () => dialog.close());

  const secondaryButton = form.querySelector('[data-secondary]');
  if (secondaryButton) {
    secondaryButton.addEventListener('click', async () => {
      secondaryButton.disabled = true;
      try {
        await secondary.onClick(form, secondaryButton);
      } finally {
        secondaryButton.disabled = false;
      }
    });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    submitButton.disabled = true;
    try {
      const done = await onSubmit(form);
      // A save can finish after this form was cancelled and another opened.
      if (done !== false && form.isConnected) dialog.close();
    } finally {
      submitButton.disabled = false;
    }
  });

  dialog.appendChild(form);
  dialog.showModal();
  const firstField = form.querySelector('input, select, textarea');
  if (firstField) firstField.focus();
  else submitButton.focus();
  return dialog;
}

export function confirmModal({ title, message, confirmLabel = 'Confirm', danger = true }) {
  return new Promise((resolve) => {
    let confirmed = false;
    const dialog = openModal({
      title,
      content: message,
      submitLabel: confirmLabel,
      danger,
      onSubmit: () => {
        confirmed = true;
        return true;
      },
    });
    dialog.addEventListener('close', () => resolve(confirmed), { once: true });
  });
}

/* ---------------- shared page helpers ---------------- */

export function renderError(container, error, retry) {
  container.innerHTML = `
    <div class="alert" role="alert">
      ${icon('alert', 18)}
      <span>${esc(error && error.message ? error.message : 'Something went wrong.')}</span>
      ${retry ? '<button type="button" class="btn btn-sm" data-retry>Try again</button>' : ''}
    </div>`;
  const button = container.querySelector('[data-retry]');
  if (button) button.addEventListener('click', retry);
}

export function emptyState({ title, text, actionLabel, glyph = 'server' }) {
  return `
    <div class="empty">
      ${icon(glyph, 28)}
      <p class="empty-title">${esc(title)}</p>
      <p class="empty-text">${esc(text)}</p>
      ${actionLabel ? `<button type="button" class="btn btn-primary" data-empty-action>${esc(actionLabel)}</button>` : ''}
    </div>`;
}

export function statusBadge(status) {
  const map = {
    [STATUS_OK]: ['badge-ok', 'Healthy'],
    [STATUS_DEGRADED]: ['badge-warn', 'Degraded'],
    [STATUS_STALE]: ['badge-warn', 'Stale'],
    [STATUS_NEVER]: ['', 'No successful scrape'],
    [STATUS_DOWN]: ['badge-danger', 'Down'],
    [STATUS_DISABLED]: ['', 'Disabled'],
  };
  const [cls, label] = map[status] || ['', status || 'unknown'];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

export function statusDot(status) {
  const map = {
    [STATUS_OK]: 'dot-ok',
    [STATUS_DEGRADED]: 'dot-amber',
    [STATUS_STALE]: 'dot-amber',
    [STATUS_NEVER]: 'dot-muted',
    [STATUS_DOWN]: 'dot-danger',
    [STATUS_DISABLED]: 'dot-muted',
  };
  return `<span class="dot dot-lg ${map[status] || 'dot-muted'}" aria-hidden="true"></span>`;
}

// PALETTE_SIZE is how many distinct colours the series palette holds before
// everything left over is folded into one "other" colour. The donut and the map
// both rank countries by connections and colour them with paletteClass, so a
// country carries the same colour in both.
export const PALETTE_SIZE = 8;

// How many colours a machine can be given. Larger than PALETTE_SIZE, which
// bounds the ranked country colours on the map and the donut: those are derived
// and only ever need enough to tell the busiest few apart, while a machine
// colour is chosen by hand and wants real variety. Mirrors registry.PaletteSize
// and the .s-N classes in app.css; all three move together.
export const MACHINE_PALETTE_SIZE = 16;

export function paletteClass(rank) {
  return rank >= 0 && rank < PALETTE_SIZE ? `s-${rank + 1}` : 's-other';
}

/* ---------------- theme ---------------- */

export function getThemePref() {
  const stored = localStorage.getItem(THEME_KEY);
  return stored === THEME_DARK || stored === THEME_LIGHT ? stored : THEME_SYSTEM;
}

export function setThemePref(pref) {
  if (pref === THEME_SYSTEM) localStorage.removeItem(THEME_KEY);
  else localStorage.setItem(THEME_KEY, pref);
  applyTheme();
  document.dispatchEvent(new CustomEvent('theme-changed'));
}

function applyTheme() {
  const pref = getThemePref();
  const root = document.documentElement;
  if (pref === THEME_SYSTEM) root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', pref);
}

/* ---------------- machine selection ---------------- */

let machines = [];
let selected = readSelected();

// An absent key means "never chosen", which reports on every machine. A stored
// empty list means the person deliberately deselected everything, which is a
// different thing and must not silently report on everything instead.
function readSelected() {
  const raw = localStorage.getItem(MACHINES_KEY);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(Number).filter((id) => Number.isFinite(id)) : null;
  } catch (error) {
    return null;
  }
}

function writeSelected() {
  if (selected === null) localStorage.removeItem(MACHINES_KEY);
  else localStorage.setItem(MACHINES_KEY, JSON.stringify(selected));
}

// The order the operator dragged the sidebar into lives on the server, in the
// machines table, not in this browser. There is one administrator and one
// dashboard: an arrangement that only applied on the laptop it was made on
// would look forgotten every time the phone was opened. `machines` therefore
// arrives already ordered, and the sidebar simply draws it.
//
// Reordering is applied here first and saved afterwards, so a drag lands
// instantly rather than waiting on a round trip; if the save fails the list is
// reloaded from the server, which is the only thing that can say what the order
// really is.
//
// Each save replaces the whole order, so two in flight could land in either
// sequence and leave the older arrangement stored. One save runs at a time and
// a move made meanwhile only updates what the next save will send.
let wantedOrder = null;
let orderSaveRunning = false;

async function persistMachineOrder() {
  wantedOrder = machines.map((machine) => machine.id);
  if (orderSaveRunning) return;
  orderSaveRunning = true;
  let failure = null;
  try {
    while (wantedOrder) {
      const ids = wantedOrder;
      await api('/machines/order', { method: 'PUT', body: { machine_ids: ids } });
      if (wantedOrder === ids) wantedOrder = null;
    }
  } catch (error) {
    failure = error;
  }
  orderSaveRunning = false;
  if (!failure) return;
  wantedOrder = null;
  if (failure.status === 401) return;
  toast('Could not save the new order.', 'error');
  await loadMachines();
  renderSidebar();
}

// Until a move is saved the server still answers with the previous order, so a
// refresh in that gap is drawn in the order the operator asked for.
function inWantedOrder(list) {
  if (!wantedOrder) return list;
  const rank = new Map(wantedOrder.map((id, index) => [id, index]));
  const position = (machine) => rank.get(machine.id) ?? wantedOrder.length;
  return [...list].sort((a, b) => position(a) - position(b));
}

// moveMachine shifts one machine by delta places. Returns where it landed, so
// the caller can say so out loud for anyone not watching the sidebar.
function moveMachine(machineId, delta) {
  const from = machines.findIndex((machine) => machine.id === machineId);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= machines.length) return null;
  machines.splice(to, 0, machines.splice(from, 1)[0]);
  persistMachineOrder();
  return { position: to + 1, total: machines.length };
}

// dropMachineOn moves the dragged machine to where the one it was dropped on
// sits, pushing that one along rather than swapping the two: a swap is what
// people expect least from a list they are dragging within.
function dropMachineOn(draggedId, targetId) {
  if (draggedId === targetId) return false;
  const from = machines.findIndex((machine) => machine.id === draggedId);
  const to = machines.findIndex((machine) => machine.id === targetId);
  if (from < 0 || to < 0) return false;
  machines.splice(to, 0, machines.splice(from, 1)[0]);
  persistMachineOrder();
  return true;
}

// effectiveSelection is what the dashboard actually reports on: every machine
// when nothing was ever chosen, otherwise exactly what is ticked.
function effectiveSelection() {
  return selected === null ? machines.map((machine) => machine.id) : selected;
}

// How "nothing is ticked" survives a query string. An empty machines= reads as
// "not specified" and reports on enabled machines, which is the opposite, so the
// deselected-everything case has to send an id instead — one no machine can
// hold. Machine ids come from SQLite AUTOINCREMENT and start at 1, which is the
// whole reason 0 matches nothing. resolveMachines in internal/api/server.go
// stands on the same fact from the other side; neither comment survives alone.
const NO_MACHINES = '0';

export function machinesParam(forLink = false) {
  if (forLink && selected === null && !machines.length) return null;
  const ids = effectiveSelection();
  return ids.length ? ids.join(',') : NO_MACHINES;
}

// Rebuild only when registry identities arrive. Legacy machines keep their
// rank by ID across selection changes and manual sidebar reordering.
const machineColours = new Map();
function indexMachineColours() {
  machineColours.clear();
  const ranked = machines.some(machine => !machine.colour)
    ? [...machines].sort((left, right) => left.id - right.id) : machines;
  ranked.forEach((machine, i) => {
    machineColours.set(machine.id, machine.colour || paletteClass(i % PALETTE_SIZE));
  });
}

export function machineColour(machineId, fallbackIndex = 0) {
  return machineColours.get(machineId) ?? paletteClass(fallbackIndex % PALETTE_SIZE);
}

function syncSelection() {
  const checked = new Set(effectiveSelection());
  document.querySelectorAll('.mcard-check').forEach(box => {
    box.checked = checked.has(Number(box.value));
  });
  paintSelectionSummary();
}

function applySelection(ids) {
  const previous = new Set(effectiveSelection());
  selected = ids.slice();
  writeSelected();
  syncSelection();
  // The review reads the selection but carries no scope bar of its own.
  if (currentRoute === 'review') { renderRoute({ focus: false }); return; }
  if (!fleetView()) return;
  if (ids.length === previous.size && ids.every(id => previous.has(id)) && mountedFleet?.mode === fleetState()) {
    paintScope();
    return;
  }
  const focus = Boolean(document.getElementById('scope-empty')?.contains(document.activeElement));
  history.pushState(null, '', scopeHash(true));
  renderRoute({ focus });
}

// Only the shared registry determines selection. Sidebar activity can arrive
// later, including after a route change, without starting another page load.
export function currentMachines() {
  return machines;
}

const machineRequests = latestRequests();
const activityRequests = latestRequests();
let machineState = null;
let activityState = null;
export function machineListKnown() { return Boolean(machineState?.hasValue && !machineState.failed); }

function sidebarState(id, label, retry) {
  const host = document.createElement('div');
  host.id = id; host.className = 'side-refresh-state';
  document.getElementById('side-list').before(host);
  return panelState(host, label, retry);
}

function sameTarget(machine, row) {
  return row && machine.host === row.host && machine.port === row.port &&
    machine.metrics_path === row.metrics_path && machine.target_changed_at === row.target_changed_at;
}

function withActivity(machine, row) {
  if (!sameTarget(machine, row)) return machine;
  const { trapped_now, activity, activity_coverage, collection } = row;
  return { ...machine, trapped_now, activity, activity_coverage,
    collection: machine.last_ok_at === row.last_ok_at ? collection : undefined };
}

async function loadActivity() {
  if (!session || loggingOut || !machines.length || activityState?.pending) return;
  activityState ??= sidebarState('side-activity-state', 'machine activity', loadActivity);
  const request = activityRequests.begin();
  activityState.start();
  try {
    const rows = await api('/machines', { signal: request.signal });
    if (!request.isCurrent()) return;
    const byID = new Map(rows.map(row => [row.id, row]));
    // Never replace identity, order or selection with a slower response.
    // A changed endpoint needs its own observations, even under the same ID.
    if (machines.some(machine => !sameTarget(machine, byID.get(machine.id)) ||
        !Number.isFinite(byID.get(machine.id).trapped_now))) {
      throw new Error('Machine list changed. Refresh to update activity.');
    }
    machines = machines.map(machine => withActivity(machine, byID.get(machine.id)));
    activityState.success(rows);
    paintActivity();
    document.dispatchEvent(new Event('machine-activity'));
  } catch (error) {
    if (request.isCurrent() && !isAbortError(error) && error.status !== 401) activityState.failure(error);
  }
}

function clearActivity() {
  activityRequests.cancel();
  activityState = null;
  document.getElementById('side-activity-state')?.remove();
}

export async function loadMachines() {
  if (!session || loggingOut) return machines;
  machineState ??= sidebarState('side-refresh-state', 'machines', retryMachines);
  const request = machineRequests.begin();
  machineState.start('registered machines');
  // A first registration can already be saved while its list refresh is
  // pending or fails. Only an accepted empty list can confirm no machines.
  if (!machines.length) document.querySelector('#side-list .side-empty')?.remove();
  try {
    const loaded = await api('/machines?view=identity', { signal: request.signal });
    if (!request.isCurrent() || !session) return machines;
    // Older servers ignore view and have already sent the full list.
    const enrich = loaded.some(machine => machine.trapped_now == null);
    const previous = new Map(machines.map(machine => [machine.id, machine]));
    if (!enrich || loaded.length !== machines.length || loaded.some(machine => !sameTarget(machine, previous.get(machine.id)))) {
      clearActivity();
    }
    machines = inWantedOrder(enrich ? loaded.map(machine => withActivity(machine, previous.get(machine.id))) : loaded);
    indexMachineColours();
    machineState.success(loaded, 'registered machines');
    if (selected !== null) {
      const known = new Set(machines.map((machine) => machine.id));
      const pruned = selected.filter((id) => known.has(id));
      if (pruned.length !== selected.length) { selected = pruned; writeSelected(); }
    }
    renderSidebar();
    if (enrich) loadActivity();
    return machines;
  } catch (error) {
    if (request.isCurrent() && !isAbortError(error) && error.status !== 401) machineState.failure(error, 'registered machines');
    throw error;
  }
}

/* ---------------- sidebar ---------------- */

const SPARK_BUCKETS = 12;
const SPARK_WIDTH = 100;
const SPARK_HEIGHT = 22;
const SPARK_GAP = 2;
const SPARK_FLOOR = 0.1;
const SPARK_MIN_OPACITY = 0.3;
const SPARK_OPACITY_RANGE = 0.55;

function activityValues(machine) {
  const raw = Array.isArray(machine.activity) ? machine.activity : [];
  const values = [];
  for (let index = 0; index < SPARK_BUCKETS; index += 1) {
    const value = Number(raw[index]);
    values.push(Number.isFinite(value) && value > 0 ? value : 0);
  }
  return values;
}

// sparkline scales each machine against its own peak so a quiet machine still
// shows its shape; unknown or incomplete observations are shaded.
function sparkline(machine, colour) {
  const values = activityValues(machine);
  const peak = Math.max(...values);
  const barWidth = (SPARK_WIDTH - SPARK_GAP * (SPARK_BUCKETS - 1)) / SPARK_BUCKETS;

  const bars = values.map((value, bucket) => {
    const scaled = peak > 0 ? value / peak : 0;
    const fraction = Math.max(SPARK_FLOOR, scaled);
    const height = fraction * SPARK_HEIGHT;
    const opacity = SPARK_MIN_OPACITY + SPARK_OPACITY_RANGE * scaled;
    if (machine.activity_coverage?.[bucket] !== 'complete' && value === 0) return `<rect x="${(bucket * (barWidth + SPARK_GAP)).toFixed(2)}" y="0" width="${barWidth.toFixed(2)}" height="${SPARK_HEIGHT}" class="spark-gap"></rect>`;
    const gap = machine.activity_coverage?.[bucket] !== 'complete' ? `<rect x="${(bucket * (barWidth + SPARK_GAP)).toFixed(2)}" y="0" width="${barWidth.toFixed(2)}" height="${SPARK_HEIGHT}" class="spark-gap"></rect>` : '';
    return gap + `<rect x="${(bucket * (barWidth + SPARK_GAP)).toFixed(2)}" y="${(SPARK_HEIGHT - height).toFixed(2)}" width="${barWidth.toFixed(2)}" height="${height.toFixed(2)}" rx="1" fill="currentColor" fill-opacity="${opacity.toFixed(2)}"></rect>`;
  }).join('');

  return `<svg class="spark ${esc(colour)}" viewBox="0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}" preserveAspectRatio="none" aria-hidden="true" focusable="false">${bars}</svg>`;
}

function unreachableFor(machine) {
  const since = machine.last_ok_at ? new Date(machine.last_ok_at).getTime() : NaN;
  if (!Number.isFinite(since)) return 'unreachable since the dashboard started';
  return `unreachable for ${fmtShortDuration((Date.now() - since) / 1000)}`;
}

function activityMessage(machine) {
  if (machine.status === STATUS_STALE || machine.status === STATUS_NEVER) {
    return `<span class="mcard-note">${machine.status === STATUS_STALE ? 'stale · last success ' + esc(fmtRelative(machine.last_ok_at)) : 'no successful scrape yet'}</span><span class="mcard-note">${machine.last_scrape_at ? 'last attempt ' + esc(fmtRelative(machine.last_scrape_at)) : 'waiting for first attempt'} · retained data kept</span>`;
  }
  if (machine.status === STATUS_DOWN) {
    return `
      <span class="mcard-bad">${esc(unreachableFor(machine))}</span>
      <span class="mcard-note">last data kept</span>`;
  }
  if (machine.status === STATUS_DISABLED) {
    return '<span class="mcard-note">not scraped while disabled</span>';
  }
  return '';
}

function sameBuckets(a, b) {
  return a === b || (Array.isArray(a) && a.length === b?.length && a.every((value, i) => value === b[i]));
}

// Only a status transition changes the shape of the activity panel. An
// advancing clock should never reconstruct the sparkline or its adjacent link.
function patchActivity(card, machine) {
  const { body, previous } = card;
  const message = activityMessage(machine);
  if (message) {
    if (message !== card.message) body.innerHTML = message;
  } else {
    const first = !previous || Boolean(card.message);
    if (first) {
      body.innerHTML = `
        <a class="mcard-count" href="${esc(attackerHash({ status: ATTACKER_TRAPPED }, String(machine.id)))}">
          <span class="mcard-num"></span>
          <span title="Distinct IPs with recent sampled counter growth">recently active IPs</span>
        </a>
        <span class="spark" aria-hidden="true"></span>
        <span class="mcard-note"></span>`;
    }
    const trapped = machine.trapped_now;
    if (first || previous.trapped_now !== trapped || previous.name !== machine.name) {
      const count = trapped == null ? '—' : fmtNumber(trapped);
      const num = body.querySelector('.mcard-num');
      num.textContent = count;
      num.classList.toggle('amber', trapped > 0);
      num.parentElement.setAttribute('aria-label',
        `${machine.name} · ${trapped == null ? 'recently active IP count unavailable' : count + ' recently active IPs'}`);
    }
    const colour = machineColour(machine.id);
    if (trapped == null) {
      if (!first && previous.trapped_now != null) {
        body.querySelector('.spark').outerHTML = '<span class="spark" aria-hidden="true"></span>';
      }
    } else if (first || previous.trapped_now == null || colour !== card.colour ||
        !sameBuckets(machine.activity, previous.activity) || !sameBuckets(machine.activity_coverage, previous.activity_coverage)) {
      body.querySelector('.spark').outerHTML = sparkline(machine, colour);
    }
    card.colour = colour;
    const note = `success ${fmtRelative(machine.last_ok_at)}${trapped == null ? '' : ' · gaps shaded'}`;
    if (first || note !== card.note) body.querySelector('.mcard-note').textContent = note;
    card.note = note;
  }
  card.message = message;
  card.previous = machine;
}

const sidebarCards = new Map();

function paintActivity() {
  for (const machine of machines) patchActivity(sidebarCards.get(machine.id), machine);
}

function machineCard(machine, checked) {
  let card = sidebarCards.get(machine.id);
  if (!card) {
    const element = document.createElement('div');
    element.className = 'mcard';
    element.dataset.machine = machine.id;
    element.innerHTML = `
      <div class="mcard-top">
        <button type="button" class="mcard-grip" draggable="true" data-grip="${machine.id}"
          title="Drag to reorder">${icon('grip', 14)}</button>
        <input type="checkbox" class="mcard-check" value="${machine.id}">
        ${statusDot(machine.status)}
        <a class="mcard-link" href="${esc(scopedHash('machines/' + machine.id))}"></a>
        <span class="mcard-port mono"></span>
      </div>
      <div data-activity></div>`;
    card = { element, body: element.lastElementChild, checkbox: element.querySelector('.mcard-check') };
    sidebarCards.set(machine.id, card);
  }
  const { element, previous } = card;
  if (!previous || previous.status !== machine.status) {
    element.classList.toggle('down', machine.status === STATUS_DOWN);
    if (previous) element.querySelector('.dot').outerHTML = statusDot(machine.status);
  }
  if (!previous || previous.name !== machine.name || previous.enabled !== machine.enabled) {
    element.querySelector('.mcard-link').textContent = machine.name;
    element.querySelector('.mcard-grip').setAttribute('aria-label',
      `Reorder ${machine.name}. Drag, or press the up and down arrow keys.`);
    card.checkbox.setAttribute('aria-label',
      `Include ${machine.name} in the dashboard${machine.enabled ? '' : ' (disabled history)'}`);
  }
  if (!previous || previous.port !== machine.port) element.querySelector('.mcard-port').textContent = ':' + machine.port;
  if (card.checkbox.checked !== checked) card.checkbox.checked = checked;
  patchActivity(card, machine);
  return element;
}

function paintSelectionSummary() {
  const count = document.getElementById('side-count');
  if (!count) return;
  // The count states what the dashboard is actually reporting on, which is why
  // it reads from the effective selection rather than the stored one.
  const active = selected?.length ?? machines.length;
  const label = `${active} of ${machines.length}`;
  if (count.textContent !== label) count.textContent = label;
  const everySelected = machines.length > 0 && active === machines.length;
  document.getElementById('side-all').setAttribute('aria-pressed', String(everySelected));
  document.getElementById('side-none').setAttribute('aria-pressed', String(active === 0));
}

function renderSidebar() {
  const list = document.getElementById('side-list');
  if (!list) return;
  updateWithFocus(list, () => {
    paintSelectionSummary();
    for (const id of sidebarCards.keys()) {
      if (!machineColours.has(id)) sidebarCards.delete(id);
    }
    if (draggedId !== null && !sidebarCards.has(draggedId)) draggedId = null;
    if (!machines.length) {
      list.innerHTML = '<p class="side-empty">No machines registered yet.</p>';
      return;
    }
    const checked = new Set(effectiveSelection());
    orderChildren(list, machines.map(machine => machineCard(machine, checked.has(machine.id))));
  });
}

function announce(message) {
  const live = document.getElementById('live');
  if (live) live.textContent = message;
}

// Pause scheduled refreshes while the user drags. Delegate once so new
// cards and reordered cards have exactly the same controls.
let draggedId = null;
function wireMachineCards(list) {
  list.addEventListener('change', event => {
    if (!event.target.matches('.mcard-check')) return;
    const ids = Array.from(list.querySelectorAll('.mcard-check:checked'), box => Number(box.value));
    applySelection(ids);
  });
  list.addEventListener('keydown', event => {
    if (!event.target.matches('.mcard-grip')) return;
    const delta = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    if (!delta) return;
    event.preventDefault();
    const moved = moveMachine(Number(event.target.dataset.grip), delta);
    if (!moved) return;
    announce(`${machines[moved.position - 1].name} moved to position ${moved.position} of ${moved.total}.`);
    renderSidebar();
  });

  const finishDrag = () => {
    draggedId = null;
    list.querySelectorAll('.drop-target,.dragging').forEach(card => card.classList.remove('drop-target', 'dragging'));
  };
  list.addEventListener('dragstart', event => {
    const grip = event.target.closest('.mcard-grip');
    if (!grip) return;
    draggedId = Number(grip.dataset.grip);
    event.dataTransfer.setData('text/plain', String(draggedId));
    event.dataTransfer.effectAllowed = 'move';
    grip.closest('.mcard').classList.add('dragging');
  });
  list.addEventListener('dragend', finishDrag);
  list.addEventListener('dragover', event => {
    const card = event.target.closest('.mcard');
    if (!card || draggedId === null) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (Number(card.dataset.machine) !== draggedId) card.classList.add('drop-target');
  });
  list.addEventListener('dragleave', event => {
    const card = event.target.closest('.mcard');
    if (card && !card.contains(event.relatedTarget)) card.classList.remove('drop-target');
  });
  list.addEventListener('drop', event => {
    const card = event.target.closest('.mcard');
    if (!card || draggedId === null) return;
    event.preventDefault();
    const moving = draggedId;
    finishDrag();
    if (dropMachineOn(moving, Number(card.dataset.machine))) renderSidebar();
  });
}

function setEveryCheckbox(checked) {
  applySelection(checked ? machines.map(machine => machine.id) : []);
}

/* ---------------- shared data scope ---------------- */

function fleetView() {
  return currentRoute === 'overview' || currentRoute === 'attackers';
}

// No list yet is different from deliberately clearing every checkbox.
function fleetState() {
  if (machineListKnown() && !machines.length) return 'unregistered';
  if (selected?.length === 0) return 'none';
  return 'active';
}

function scopeHash(resetPage = false) {
  const { query } = parseHash();
  const ids = machinesParam(true);
  if (currentRoute === 'attackers') {
    const filters = attackerState(query);
    if (resetPage) filters.page = 1;
    return attackerHash(filters, ids);
  }
  if (currentRoute === 'overview') return scopedHash('overview', ids, timeScope(), '', query.get('sort'));
  return scopedHash('machines/' + currentParam, null, timeScope(), query.get('port'), query.get('sort'));
}

function chooseMachines() {
  if (drawerMedia.matches) setDrawer(true);
  else (document.querySelector('.mcard-check') || document.getElementById('side-all')).focus();
}

const scopeBar = createScope({
  choose: chooseMachines,
  select: applySelection,
  navigateMachine: id => {
    const { query } = parseHash();
    navigate(scopedHash('machines/' + id, null, timeScope(), query.get('port'), query.get('sort')));
  },
  changeRange: value => {
    if (value === timeScope().window) return;
    if (setTimeScope(value, timeScope().as_of)) changeTime(true);
    else toast('This preset would start before 1970. Choose a shorter range.', 'error');
  },
  freeze: () => { toggleFreeze(); changeTime(false); },
  refresh: () => runRefresh(true),
});

// Keep link targets usable when copied or opened in a different tab.
function updateMachineLinks() {
  for (const card of document.querySelectorAll('.mcard[data-machine]')) {
    const id = card.dataset.machine;
    card.querySelector('.mcard-link').href = scopedHash('machines/' + id);
    const recent = card.querySelector('.mcard-count');
    if (recent) recent.href = attackerHash({ status: ATTACKER_TRAPPED }, id);
  }
}

function paintScope() {
  scopeBar.update({
    machines, ids: selected === null && !machines.length ? null : effectiveSelection(),
    known: machineListKnown(), detailId: fleetView() ? null : Number(currentParam), range: timeScope(),
  });
  paintRefreshStatus();
}

function changeTime(resetPage) {
  history.pushState(null, '', scopeHash(resetPage));
  updateMachineLinks();
  paintScope();
  // Keep the controls and successful panels mounted while new reads settle.
  refreshPanels([...refreshers], currentView, resetPage);
}

function paintEmptyScope(mount, mode) {
  if (mode === 'unregistered') {
    mount.innerHTML = `<div class="card">${emptyState({
      title: 'No machines registered yet', text: 'Add the first endlessh-go machine you want to watch.', actionLabel: 'Add your first machine',
    })}</div>`;
    mount.querySelector('[data-empty-action]').addEventListener('click', () => navigate('#/machines'));
    return;
  }
  mount.innerHTML = `
    <div class="card empty" id="scope-empty">
      ${icon('server', 28)}
      <h1 class="page-title">No machines selected</h1>
      <span class="empty-text">Choose machines to see their recorded activity.</span>
      <div class="card-actions">
        <button type="button" class="btn btn-primary" data-all>Select all</button>
        <button type="button" class="btn" data-choose>Choose machines</button>
      </div>
    </div>`;
  mount.querySelector('[data-all]').addEventListener('click', () => setEveryCheckbox(true));
  mount.querySelector('[data-choose]').addEventListener('click', chooseMachines);
}

/* ---------------- auto refresh ---------------- */

const refreshers = new Set();
let refreshTimer = null;
let refreshSeconds = DEFAULT_REFRESH_SECONDS;

export function onRefresh(callback, signal = currentView?.signal) {
  if (signal?.aborted) return () => {};
  refreshers.add(callback);
  const remove = () => { refreshers.delete(callback); signal?.removeEventListener('abort', remove); };
  signal?.addEventListener('abort', remove, { once: true });
  return remove;
}

const refreshRound = serializedRefresh();
let lastRefresh;

// A registry error can surface while healthy panels are still loading. An
// explicit retry must survive the current round's overlap protection.
async function retryMachines() {
  const failed = machineState;
  await lastRefresh;
  if (failed === machineState && failed.failed && !failed.pending) return runRefresh(true);
}

function refreshPanels(callbacks, view, resetPage = false) {
  return Promise.allSettled(callbacks.map(callback => Promise.resolve().then(() => {
    if (refreshers.has(callback) && view === currentView && !view?.signal.aborted) return callback({resetPage});
  })));
}

function runRefresh(manual = false) {
  lastRefresh = refreshRound(async () => {
    // No session means the login screen is showing; refreshing would only bounce
    // an unauthenticated request and reset whatever the user is typing.
    if (!session || loggingOut || !currentView) return;
    // Refresh redraws whole subtrees, which would drop focus and any half-typed
    // value, so a user who is actively using a control keeps what they have.
    if (!manual && refreshPauseReason()) return;
    // Reconcile the shared identity list first. Activity refreshes separately.
    const view = currentView;
    const callbacks = [...refreshers];
    const startingSession = session;
    await loadMachines().catch(() => {});
    if (!currentView || session !== startingSession || loggingOut) return;
    // The shared registry can finish after the user changed selection. Compare
    // the accepted list to the view on screen, never to the old tick's scope.
    if (mountedFleet && (mountedFleet.mode !== fleetState() || mountedFleet.ids !== machinesParam())) {
      history.replaceState(history.state, '', scopeHash(mountedFleet.ids !== machinesParam()));
      return renderRoute({ focus: false, restore: false });
    }
    if (scopeBar.element.isConnected) paintScope();
    if (view === currentView) await refreshPanels(callbacks, view);
  });
  return lastRefresh;
}

function startRefreshTimer() {
  stopRefreshTimer();
  const period = refreshSeconds * 1000;
  const delay = period - (Date.now() % period);
  refreshTimer = setTimeout(() => {
    runRefresh();
    refreshTimer = setInterval(runRefresh, period);
  }, delay);
}

function stopRefreshTimer() {
  if (refreshTimer === null) return;
  clearTimeout(refreshTimer);
  clearInterval(refreshTimer);
  refreshTimer = null;
}

function setRefreshCadence(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return;
  refreshSeconds = Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, Math.round(value)));
  startRefreshTimer();
}

/* ---------------- router ---------------- */

export function navigate(hash) {
  if (location.hash === hash) renderRoute();
  else location.hash = hash;
}

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, search = ''] = raw.split('?');
  const query = new URLSearchParams(search);
  const parts = path.split('/').filter(Boolean);
  if (parts.length && Object.hasOwn(MOVED_ROUTES, parts[0])) {
    const moved = MOVED_ROUTES[parts[0]];
    // Rewrite the address rather than only resolving it, so a stale bookmark
    // corrects itself and the URL never disagrees with the page on screen.
    // replaceState keeps it out of the history, so Back still goes back.
    history.replaceState(null, '', `#/${moved}`);
    return { name: moved, param: null };
  }
  if (parts.length && !Object.hasOwn(PAGES, parts[0])) {
    // An in-page anchor such as the skip link, not a route. Stay on the current
    // page rather than throwing the user back to the default one.
    return { name: currentRoute || DEFAULT_ROUTE, param: currentParam };
  }
  const name = PAGES[parts[0]] ? parts[0] : DEFAULT_ROUTE;
  return { name, param: parts[1] || null, query };
}

const FIELD_PAUSE = 'while a field has focus';

// The scheduler and the visible pause notice must agree about what blocks a tick.
function refreshPauseReason() {
  if (document.hidden) return 'while this tab is hidden';
  // A drag in flight comes first, because the browser parks focus on the body
  // for the duration of one — so every test below would say nobody is busy at
  // the exact moment a redraw would cancel what they are doing.
  if (draggedId !== null) return 'while reordering machines';

  const active = document.activeElement;
  if (!active || active === document.body) return '';
  if (document.querySelector('dialog[open]')) return 'while a dialog is open';
  // A held grip is mid-reorder before any key is pressed. It is a <button>, so
  // it is natively focusable and matches none of the tests below.
  if (active.classList.contains('mcard-grip')) return 'while reordering machines';
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(active.tagName) || active.isContentEditable) {
    return FIELD_PAUSE;
  }
  return '';
}

function paintRefreshStatus() {
  const status = document.querySelector('[data-refresh-status]');
  if (!status) return;
  const reason = refreshPauseReason();
  const message = reason ? `Auto-refresh paused ${reason}.` : 'Auto-refresh on';
  if (status.textContent !== message) status.textContent = message;
}

let currentView = null;
let currentRoute = null;
let currentParam = null;
let mountedFleet = null;

async function renderRoute({focus = true, restore = true} = {}) {
  currentView?.dispose();
  refreshers.clear();
  if (!session || loggingOut) return;
  const viewScope = latestRequests();
  currentView = viewScope;
  const { name, param, query = new URLSearchParams() } = parseHash();
  currentRoute = name;
  currentParam = param;
  const scoped = fleetView() || (name === 'machines' && param && Number.isFinite(Number(param)));
  if (scoped && restore) {
    if (query.has('window') || query.has('as_of')) {
      const previous = timeScope();
      const value = query.get('window');
      if (!setTimeScope(value, query.get('as_of'))) {
        setTimeScope(WINDOWS.includes(value) ? value : '24h');
        toast('Invalid time range. Showing a moving window.', 'error');
      }
      if (previous.window !== timeScope().window || previous.as_of !== timeScope().as_of) updateMachineLinks();
    }
    if (fleetView() && query.has('machines')) {
      const ids = query.get('machines').split(',').filter(id => /^[1-9]\d*$/.test(id)).map(Number).filter(Number.isSafeInteger);
      const known = new Set(machines.map(machine => machine.id));
      selected = [...new Set(ids)].filter(id => !machineListKnown() || known.has(id));
      writeSelected();
      syncSelection();
    }
  }
  document.querySelectorAll('.nav-link').forEach((link) => {
    if (link.dataset.route === name) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });

  mountedFleet = fleetView() ? { mode: fleetState(), ids: machinesParam() } : null;
  const view = document.getElementById('view');
  const mount = document.createElement('div');
  mount.className = 'view';
  if (scoped) {
    if (scopeBar.element.parentNode === view) scopeBar.element.nextElementSibling.replaceWith(mount);
    else view.replaceChildren(scopeBar.element, mount);
    history.replaceState(history.state, '', scopeHash());
    paintScope();
    if (mountedFleet && mountedFleet.mode !== 'active') {
      paintEmptyScope(mount, mountedFleet.mode);
      if (focus && !isDrawerOpen()) focusHeading(mount);
      return;
    }
  } else view.replaceChildren(mount);

  try {
    const module = await PAGES[name]();
    if (viewScope !== currentView || viewScope.signal.aborted || !mount.isConnected) return;
    const rendering = module.render(mount, param, viewScope.signal, scoped ? parseHash().query : query);
    paintRefreshStatus();
    const heading = focus && !isDrawerOpen() ? focusHeading(mount) : null;
    await rendering;
    if (heading && !heading.isConnected && viewScope === currentView && !viewScope.signal.aborted && document.activeElement === document.body) focusHeading(mount);
  } catch (error) {
    if (viewScope !== currentView || viewScope.signal.aborted || isAbortError(error)) return;
    if (error instanceof ApiError && error.status === 401) return;
    renderError(mount, error, () => renderRoute());
  }
}

/* ---------------- auth ---------------- */

const appRoot = () => document.getElementById('app');
const authRoot = () => document.getElementById('auth');

// signOutAfterPasswordChange is called by the Settings page: the server has
// already destroyed every session, so the UI must stop pretending to be signed
// in rather than letting the next request fail with a bare 401.
export function signOutAfterPasswordChange() {
  session = null;
  showLogin('Your password was changed. Sign in again.');
}

function showLogin(message) {
  setDrawer(false, {restore:false});
  discardModal();
  wantedOrder = null;
  loggingOut = false;
  logoutAttempt = null;
  document.getElementById('logout-btn').disabled = false;
  currentView?.dispose();
  currentView = null;
  machineRequests.cancel();
  clearActivity();
  machines = [];
  machineColours.clear();
  sidebarCards.clear();
  draggedId = null;
  machineState = null;
  document.getElementById('side-refresh-state')?.remove();
  document.getElementById('side-list').replaceChildren();
  document.getElementById('side-count').textContent = '';
  document.getElementById('view').replaceChildren();
  session = null;
  stopRefreshTimer();
  refreshers.clear();
  document.getElementById('boot').hidden = true;
  appRoot().hidden = true;
  authRoot().hidden = false;
  document.getElementById('login-form').hidden = false;
  document.getElementById('force-form').hidden = true;
  const errorNode = document.getElementById('login-error');
  errorNode.hidden = !message;
  errorNode.textContent = message || '';
  document.getElementById('login-user').focus();
}

function showForcedChange() {
  document.getElementById('boot').hidden = true;
  appRoot().hidden = true;
  authRoot().hidden = false;
  document.getElementById('login-form').hidden = true;
  document.getElementById('force-form').hidden = false;
  document.getElementById('force-current').focus();
}

async function startApp() {
  const startingSession = session;
  document.getElementById('boot').hidden = true;
  authRoot().hidden = true;
  appRoot().hidden = false;

  // Warm the browser's module cache during the registry read. renderRoute
  // resolves the latest hash and handles any import failure on the right view.
  PAGES[parseHash().name]().catch(() => {});
  try {
    await loadMachines();
  } catch (error) {
    if (!isAbortError(error) && session === startingSession && !loggingOut && !(error instanceof ApiError && error.status === 401)) toast(error.message, 'error');
  }

  if (!session || loggingOut || session !== startingSession) return;
  api('/settings')
    .then((settings) => { if (session === startingSession && !loggingOut) setRefreshCadence(settings.scrape_interval_seconds); })
    .catch(() => { if (session === startingSession && !loggingOut) setRefreshCadence(DEFAULT_REFRESH_SECONDS); });

  startRefreshTimer();
  renderRoute();
}

async function bootstrap() {
  try {
    session = await api('/session', { allowAuthRedirect: false });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      showLogin();
      return;
    }
    document.getElementById('boot').innerHTML = '';
    renderError(document.getElementById('boot'), error, () => bootstrap());
    return;
  }
  if (session.must_change_password) showForcedChange();
  else startApp();
}

function wireAuthForms() {
  const loginForm = document.getElementById('login-form');
  const loginError = document.getElementById('login-error');

  loginForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!loginForm.reportValidity()) return;
    const button = loginForm.querySelector('button[type="submit"]');
    button.disabled = true;
    loginError.hidden = true;
    try {
      session = await api('/login', {
        method: 'POST',
        allowAuthRedirect: false,
        body: {
          username: document.getElementById('login-user').value,
          password: document.getElementById('login-pass').value,
        },
      });
      document.getElementById('login-pass').value = '';
      if (session.must_change_password) showForcedChange();
      else startApp();
    } catch (error) {
      loginError.textContent = error.status === 401 ? 'Wrong username or password.' : error.message;
      loginError.hidden = false;
    } finally {
      button.disabled = false;
    }
  });

  const forceForm = document.getElementById('force-form');
  const forceError = document.getElementById('force-error');

  forceForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!forceForm.reportValidity()) return;
    const next = document.getElementById('force-new').value;
    const confirmValue = document.getElementById('force-confirm').value;
    forceError.hidden = true;
    if (next !== confirmValue) {
      forceError.textContent = 'The two new passwords do not match.';
      forceError.hidden = false;
      return;
    }
    const button = forceForm.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api('/password', {
        method: 'POST',
        allowAuthRedirect: false,
        body: {
          current_password: document.getElementById('force-current').value,
          new_password: next,
        },
      });
      forceForm.reset();
      // Changing the password invalidates every session, this one included, so
      // there is nothing left to resume: send the user back to a clean sign-in.
      session = null;
      showLogin();
      toast('Password updated. Sign in with your new password.', 'success');
    } catch (error) {
      forceError.textContent = error.message;
      forceError.hidden = false;
    } finally {
      button.disabled = false;
    }
  });
}

async function logout() {
  if (logoutAttempt || !session) return;
  const attempt = { session };
  logoutAttempt = attempt;
  const isCurrent = () => logoutAttempt === attempt && session === attempt.session;
  const button = document.getElementById('logout-btn');
  button.disabled = true;
  loggingOut = true;
  currentView?.dispose();
  currentView = null;
  refreshers.clear();
  machineRequests.cancel();
  clearActivity();
  stopRefreshTimer();
  setDrawer(false, {restore:false});
  const view = document.getElementById('view');
  view.innerHTML = emptyState({ title: 'Signing out…', text: 'Waiting for the server to confirm sign-out.', glyph: 'logout' });
  try {
    try {
      await api('/logout', { method: 'POST', allowAuthRedirect: false });
    } catch (error) {
      if (!isCurrent()) return;
      if (error.status !== 403) throw error;
      // Another tab may have replaced the cookie, leaving this tab's CSRF
      // token behind. Refresh it and retry once, without hiding any failure.
      const refreshed = await api('/session', { allowAuthRedirect: false });
      if (!isCurrent()) return;
      session = refreshed;
      attempt.session = refreshed;
      await api('/logout', { method: 'POST', allowAuthRedirect: false });
    }
    if (isCurrent()) showLogin('You have been signed out.');
  } catch (error) {
    if (!isCurrent()) return;
    if (error.status === 401) {
      showLogin('Your session has expired. You are signed out.');
      return;
    }
    // Keep the session and cookie available for retry. The server may still
    // recognise them, so a login form or a success message would be misleading.
    renderError(view, new Error(`${error.message} Sign-out could not be confirmed. Your session may still be active. Retry signing out before leaving this browser.`), logout);
    const retry = view.querySelector('[data-retry]');
    retry.textContent = 'Retry sign out';
    retry.focus();
  } finally {
    if (logoutAttempt === attempt) {
      logoutAttempt = null;
      button.disabled = false;
    }
  }
}

/* ---------------- shell wiring ---------------- */

const DRAWER_OPEN_CLASS = 'open';

function isDrawerOpen() {
  return document.getElementById('sidebar').classList.contains(DRAWER_OPEN_CLASS);
}

const drawerMedia = window.matchMedia('(max-width: 900px)');
let drawerReturn = null;
function setDrawer(open, {restore = true} = {}) {
  const sidebar = document.getElementById('sidebar');
  const button = document.getElementById('drawer-btn');
  const wasOpen = isDrawerOpen();
  open = Boolean(open && drawerMedia.matches);
  if (open && !wasOpen) drawerReturn = document.activeElement;
  sidebar.classList.toggle(DRAWER_OPEN_CLASS, open);
  sidebar.setAttribute('role', open ? 'dialog' : 'complementary');
  if (open) sidebar.setAttribute('aria-modal','true'); else sidebar.removeAttribute('aria-modal');
  document.getElementById('drawer-close').hidden = !open;
  document.getElementById('scrim').hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  for (const node of document.querySelectorAll('.topbar,#view,.skip-link,#back-to-top')) node.inert = open;
  if (open && !wasOpen) document.getElementById('drawer-close').focus();
  else if (wasOpen && restore && drawerMedia.matches) (drawerReturn?.isConnected ? drawerReturn : button).focus({preventScroll:true});
}

function wireSidebar() {
  wireMachineCards(document.getElementById('side-list'));
  const drawerButton = document.getElementById('drawer-btn');
  drawerButton.innerHTML = icon('server', 16);
  drawerButton.addEventListener('click', () => setDrawer(!isDrawerOpen()));

  document.getElementById('drawer-close').addEventListener('click', () => setDrawer(false));
  drawerMedia.addEventListener('change', () => {
    const closeFocused = document.activeElement === document.getElementById('drawer-close');
    setDrawer(false, {restore:drawerMedia.matches});
    if (closeFocused && !drawerMedia.matches) document.getElementById('side-all').focus();
  });

  document.getElementById('scrim').addEventListener('click', () => setDrawer(false));
  document.getElementById('side-all').addEventListener('click', () => setEveryCheckbox(true));
  document.getElementById('side-none').addEventListener('click', () => setEveryCheckbox(false));

  document.addEventListener('keydown', (event) => {
    if (!isDrawerOpen() || !drawerMedia.matches) return;
    if (event.key === 'Escape') { event.preventDefault(); setDrawer(false); return; }
    if (event.key !== 'Tab') return;
    const sidebar = document.getElementById('sidebar');
    const controls = [...sidebar.querySelectorAll('button,a[href],input,select,textarea,[tabindex="0"]')]
      .filter(node => !node.disabled && node.getClientRects().length);
    const first = controls[0], last = controls.at(-1);
    if (event.shiftKey && (document.activeElement === first || !sidebar.contains(document.activeElement))) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && (document.activeElement === last || !sidebar.contains(document.activeElement))) { event.preventDefault(); first?.focus(); }
  });
  document.addEventListener('focusin', event => {
    if (isDrawerOpen() && drawerMedia.matches && !document.getElementById('sidebar').contains(event.target)) document.getElementById('drawer-close').focus();
  });
}

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

function wireBackToTop() {
  const button = document.getElementById('back-to-top');
  button.innerHTML = icon('arrowUp', 16);
  const syncVisibility = () => { button.hidden = window.scrollY < BACK_TO_TOP_THRESHOLD_PX; };
  window.addEventListener('scroll', syncVisibility, { passive: true });
  // Focus goes to the page heading, as on navigation: the button hides itself
  // once the page is back at the top, which would otherwise drop focus on body.
  button.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
    focusHeading(document.getElementById('view'));
  });
}

function init() {
  applyTheme();
  wireAuthForms();
  wireSidebar();
  wireBackToTop();
  document.getElementById('view').addEventListener('click', copyInvestigation);

  document.getElementById('logout-btn').innerHTML = icon('logout', 16);
  document.getElementById('logout-btn').addEventListener('click', logout);

  window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (getThemePref() === THEME_SYSTEM) applyTheme();
  });

  // The skip link points at the main region so it still works without
  // JavaScript, but moving focus directly avoids writing a non-route hash into
  // the address bar at all.
  document.querySelector('.skip-link')?.addEventListener('click', (event) => {
    event.preventDefault();
    document.getElementById('view')?.focus();
  });

  window.addEventListener('hashchange', () => {
    setDrawer(false, {restore:false});
    // startApp will mount the latest route once the first registry read settles.
    if (currentView) renderRoute();
  });
  for (const event of ['focusin', 'focusout', 'dragstart', 'dragend', 'drop', 'visibilitychange']) {
    document.addEventListener(event, paintRefreshStatus);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) runRefresh();
  });

  bootstrap();
}

init();
