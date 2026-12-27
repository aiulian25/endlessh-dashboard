// Name-only groups stay distinct from code-backed identities, even if labels match.
export function countrySummaryLabel(entry) {
  const label = entry.country || entry.country_code || '';
  if (entry.country_key?.startsWith('name:')) return `${label} (name only)`;
  return entry.country_code && label !== entry.country_code ? `${label} (${entry.country_code})` : label;
}

// A cached response can arrive long after the query began. Use that original
// instant for both the visible read time and any later stale-data warning.
export function geoReadAt({ headers }) {
  const ms = Date.parse(headers.get('X-Geo-Read-At'));
  return Number.isFinite(ms) ? new Date(ms) : null;
}

export function geoReadLabel(label, payload) {
  const at = geoReadAt(payload);
  if (!at) return '';
  const cache = payload.headers.get('X-Geo-Cache');
  const source = cache === 'hit' ? ' (cached)' : cache === 'shared' ? ' (shared)' : '';
  return `${label} read ${at.toISOString().slice(0, 19).replace('T', ' ')} UTC${source}`;
}
