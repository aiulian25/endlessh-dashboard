const days = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 };
export const WINDOWS = Object.keys(days);
const DAY_MS = 86400000;
const MINUTE_MS = 60000;

// Only frozen presets carry as_of in the URL. A moving preset gets a new
// cutoff for each full load, shared by all the requests in that load.
let scope = { window: '24h' };
let cutoff;
export function timeScope() { return scope; }

export function setTimeScope(window, asOf) {
  if (!WINDOWS.includes(window)) return false;
  if (asOf != null) {
    // Date.parse normalizes invalid dates such as February 30. Reject them
    // before applying the offset or a bad link could silently shift the day.
    const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(asOf);
    if (!match || Number(match[3]) > new Date(Date.UTC(+match[1], +match[2], 0)).getUTCDate()) return false;
    const ms = Date.parse(asOf);
    if (!Number.isFinite(ms) || ms < days[window] * DAY_MS || ms > Date.UTC(9999, 11, 31, 23, 59)) return false;
    scope = { window, as_of: new Date(ms).toISOString() };
  } else {
    scope = { window };
    cutoff = null;
  }
  return true;
}

export function beginRange() {
  const range = scope.as_of ? { ...scope } : rangeParams(scope.window);
  cutoff = range.as_of;
  return range;
}

export function toggleFreeze() {
  setTimeScope(scope.window, scope.as_of ? null : cutoff || new Date().toISOString());
}

// Match the API's inclusive start and exclusive end, rounded forward to minutes.
export function frozenBounds(range) {
  const end = Math.ceil(Date.parse(range.as_of) / MINUTE_MS) * MINUTE_MS;
  const format = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
  return `${format(end - days[range.window] * DAY_MS)} → ${format(end)} UTC`;
}

export function rangeLabel(range) {
  return range.as_of ? `frozen ${range.window} (${frozenBounds(range)})` : `the last ${range.window}`;
}

/* One immutable cutoff per group of related requests. UTC avoids DST ambiguity. */
export function rangeParams(windowValue, asOf = new Date()) {
  return { window: windowValue, as_of: asOf.toISOString() };
}

export function rangeNote(data) {
  if (!data?.from || !data?.to) return '';
  return `UTC ${data.from} → ${data.to} (end excluded). Minute boundaries round forward; edge buckets may be partial and the current minute may still change.`;
}

// Older servers lack exact window readings. Only those responses need a plot sum.
export function seriesTotals(data) {
  const totals = { opens: 0, bytes_sent: 0, trapped_seconds: 0 };
  for (const entry of data?.series || []) {
    for (const point of entry.points || []) {
      for (const metric of Object.keys(totals)) totals[metric] += Number(point[metric]) || 0;
    }
  }
  return totals;
}

function matchesRange(data, { window, as_of }) {
  const end = Math.ceil(Date.parse(as_of) / MINUTE_MS) * MINUTE_MS;
  const duration = days[window] * DAY_MS;
  const start = end - duration;
  return start >= 0 && Date.parse(data?.from) === start && Date.parse(data?.to) === end;
}

// A registry edit between requests can leave a different set of machines
// under the same cutoff. Use the original chart fallback for that case too.
export function matchesHeadline(data, params) {
  const h = data?.headline;
  if (!h || (data.port || '') !== (params.port || '') || !matchesRange(data, params) || !Array.isArray(h.machine_ids) ||
      h.machine_ids.length !== data.machine_count ||
      ![h.opens, h.bytes_sent, h.trapped_seconds].every(Number.isFinite) ||
      ![h.incomplete, h.uncertain, h.comparable].every(value => typeof value === 'boolean')) return false;
  const ids = new Set(params.machines === '0' ? [] : params.machines.split(','));
  return h.machine_ids.length === ids.size && h.machine_ids.every(id => ids.delete(String(id)));
}

// A fleet rate counts each minute once. Every selected machine must cover
// the whole interval, including the clipped first and last display buckets.
export function coveredOpens(data, params) {
  if (!matchesRange(data, params)) return null;
  const { machines, window, port } = params;
  const start = Date.parse(data.from), end = Date.parse(data.to);
  const duration = days[window] * DAY_MS;
  const result = opens => ({ opens, minutes: duration / MINUTE_MS, previousEnd: start >= duration ? data.from : null });
  if (data.headline) {
    const h = data.headline;
    if (!matchesHeadline(data, params) || !h.comparable || h.incomplete || h.uncertain ||
        !Number.isSafeInteger(h.opens) || h.opens < 0) return null;
    // Missing port history must never turn into a measured zero, even in
    // a coarser chart where a single bucket spans the comparison period.
    if (port && (data.series?.length !== 1 || !data.series[0].points?.length ||
        data.series[0].points.some(point => point.available !== true))) return null;
    return result(h.opens);
  }
  const remaining = new Set(machines.split(','));
  if (!Array.isArray(data.series) || data.series.length !== remaining.size) return null;
  let opens = 0;
  for (const entry of data.series) {
    if (!remaining.delete(String(entry?.machine_id)) || !Array.isArray(entry.points)) return null;
    let cursor = start;
    for (const point of entry.points) {
      const next = Date.parse(point?.to);
      if (Date.parse(point?.t) !== cursor || !(next > cursor) ||
          !Number.isFinite(point.observed_seconds) || Math.abs(point.observed_seconds - (next - cursor) / 1000) > 1e-6 ||
          point.coverage !== 'complete' || point.uncertain_from || point.uncertain_to ||
          point.available === false || (port && point.available !== true) ||
          !Number.isSafeInteger(point.opens) || point.opens < 0) return null;
      opens += point.opens;
      cursor = next;
    }
    if (cursor !== end) return null;
  }
  if (!Number.isSafeInteger(opens)) return null;
  return result(opens);
}
