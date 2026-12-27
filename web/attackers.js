import { moveFocusFrom, orderChildren, updateWithFocus } from './focus.js';
import { attackerHash, attackerState, rememberAttackers, scopedHash } from './navigation.js';
import { panelState } from './panel-state.js';
import { latestRequests, isAbortError } from './requests.js';
import { countrySummaryLabel, geoReadAt, geoReadLabel } from './country.js';
import { activityLabel } from './metric-notes.js';
import { beginRange, rangeLabel, timeScope } from './time-range.js';
/* Attackers page plus the shared attackers-table renderer. */

import {
  api, qs, esc, icon, onRefresh, emptyState,
  fmtDuration, fmtNumber, fmtRelative, fmtDateTime,
  machinesParam, ATTACKER_TRAPPED,
} from './app.js';

const PER_PAGE = 50;
const SEARCH_DEBOUNCE_MS = 300;
const TOP_COUNTRIES = 5;

const SORT_TRAPPED = 'trapped_seconds';
const SORT_LAST_SEEN = 'last_seen';
const SORT_FIRST_SEEN = 'first_seen';
const SORT_CONNECTIONS = 'connections';
const SORT_RECENT = 'last_activity';

export const rankingControls = `
  <div class="seg ip-ranking" role="group" aria-label="Rank IP rows">
    <button type="button" data-ranking="${SORT_TRAPPED}">Cumulative connection time</button>
    <button type="button" data-ranking="${SORT_RECENT}">Most recent measured activity</button>
  </div>`;

export function bindRanking(host, choose) {
  const buttons = host.querySelectorAll('[data-ranking]');
  buttons.forEach(button => button.addEventListener('click', () => choose(button.dataset.ranking)));
  return (sort, order = 'desc', unknown = false) => buttons.forEach(button => {
    button.disabled = unknown && button.dataset.ranking === SORT_RECENT;
    button.setAttribute('aria-pressed', String(!button.disabled && button.dataset.ranking === sort && order === 'desc'));
  });
}

// Overview and machine detail offer just the two descending presets.
export function initialRanking(query) {
  return query?.get('sort') === SORT_RECENT ? SORT_RECENT : SORT_TRAPPED;
}

export function rankedRows(sort, columns) {
  if (sort !== SORT_RECENT) return { columns };
  const visible = [...columns];
  visible.splice(visible.indexOf('ip') + 1, 0, SORT_RECENT);
  return { columns: visible, sort, order: 'desc' };
}

const STATUS_FILTERS = [
  { value: '', label: 'Status: all' },
  { value: 'trapped', label: 'Status: recently active' },
  { value: 'gave_up', label: 'Status: no recent measured activity' },
  { value: 'unknown', label: 'Status: activity time unknown' },
];

// Only ever the ISO code. The badge is a fixed-width chip, and a tarpit's own
// labels carry a country name but never a code — falling back to the name put
// "United Kingdom" in a two-character box and pushed it over the address beside
// it. The country is not lost: the location column beside this one begins with
// it, and the whole column hides itself when no row has a code to show.
function countryBadgeText(row) {
  return row.country_code || '';
}

function statusCell(row) {
  return `<span class="badge activity-badge ${row.status === ATTACKER_TRAPPED ? 'badge-warn' : ''}">${esc(activityLabel(row.status))}</span>`;
}

export function copyIPButton(ip, machine = '') {
  return `<button type="button" class="row-btn copy-ip" title="Copy IP" aria-label="Copy IP ${esc(ip)}"
    data-focus-key="copy-${esc(machine)}-${esc(ip)}" data-copy-ip="${esc(ip)}">${icon('copy', 15)}</button>`;
}

// Links follow the rows on screen, even if a newer filter request failed.
function rowHash(state, filter) {
  return esc(attackerHash({ ...state, ...filter, page: 1 }, state.linkMachines, state.range));
}

// Multiple rows can point at the same machine or country. Identify the
// originating row so a refresh restores focus to the right link.
function rowKey(row) {
  return esc(`${row.machine_id}-${row.ip}`);
}

function countryLink(row, state, label, cls = '') {
  return `<a class="${cls}" href="${rowHash(state, { country: row.country_key })}"
    data-focus-key="country-${rowKey(row)}" title="${esc(countrySummaryLabel(row))}">${esc(label)}</a>`;
}

// Relative ages can advance even when every field from the API is unchanged.
function relativeTime(timestamp) {
  const label = esc(fmtRelative(timestamp));
  return timestamp ? `<time datetime="${esc(timestamp)}">${label}</time>` : label;
}

const COLUMNS = {
  country: {
    label: 'Ctry',
    optional: (row) => countryBadgeText(row),
    // The badge is two characters wide, so it shows the code whenever there is
    // one and keeps the full name on the title for anyone who wants it.
    cell: (row, state) => {
      const text = countryBadgeText(row);
      if (!text) return '';
      if (row.country_key) return countryLink(row, state, text, 'ctry');
      return `<span class="ctry" title="${esc(row.country || text)}">${esc(text)}</span>`;
    },
  },
  ip: {
    label: 'Client IP', cls: 'mono',
    cell: (row, state) => `<span class="ip-actions"><a href="${rowHash(state, { ip: row.ip })}"
      data-focus-key="ip-${rowKey(row)}" title="View this exact IP">${esc(row.ip)}</a>
      ${copyIPButton(row.ip, row.machine_id)}</span>`,
  },
  location: {
    label: 'Location',
    optional: (row) => row.location || (!countryBadgeText(row) && row.country),
    cls: 'wrap',
    cell: (row, state) => {
      if (countryBadgeText(row)) return esc(row.location);
      const label = row.location || row.country;
      return row.country_key ? countryLink(row, state, label) : esc(label);
    },
  },
  isp: {
    label: 'ISP',
    optional: (row) => row.isp,
    cls: 'wrap',
    cell: (row) => esc(row.isp),
  },
  machine: {
    label: 'Machine',
    cell: (row, state) => `<a href="${esc(scopedHash('machines/' + row.machine_id, null, state.range))}"
      data-focus-key="machine-${rowKey(row)}">${esc(row.machine_name)}</a>`,
  },
  trapped: { label: 'Connection time (cumulative)', sort: SORT_TRAPPED, cls: 'mono', cell: (row) => `${esc(fmtDuration(row.trapped_seconds))}${row.has_undated_history ? '<span title="Includes undated imported or legacy history">*</span>' : ''}` },
  connections: { label: 'Connections (cumulative)', sort: SORT_CONNECTIONS, cls: 'mono num', cell: (row) => `${esc(fmtNumber(row.connections))}${row.has_undated_history ? '<span title="Includes undated imported or legacy history">*</span>' : ''}` },
  first_seen: { label: 'First observed', sort: SORT_FIRST_SEEN, cell: (row) => `<span title="${esc(fmtDateTime(row.first_seen))}">${row.first_observation_known === false ? 'Earlier observation unknown' : relativeTime(row.first_seen)}</span>` },
  last_seen: { label: 'Last observed', sort: SORT_LAST_SEEN, cell: (row) => `<span title="${esc(fmtDateTime(row.last_seen))}">${relativeTime(row.last_seen)}</span>` },
  last_activity: { label: 'Last measured activity', sort: 'last_activity', cell: (row) => row.last_measured_activity_at ? `<span title="${esc(fmtDateTime(row.last_measured_activity_at))}">${relativeTime(row.last_measured_activity_at)}</span>` : 'Unknown' },
  status: { label: 'Status', cell: statusCell },
};

function isNumeric(column) {
  return (column.cls || '').split(' ').includes('num');
}

function headerCell(key, column, state) {
  if (!column.sort || !state.onSort) {
    return `<th scope="col" class="${isNumeric(column) ? 'num' : ''}">${esc(column.label)}</th>`;
  }
  const active = state.sort === column.sort;
  const ariaSort = active ? (state.order === 'asc' ? 'ascending' : 'descending') : 'none';
  const glyph = icon(active && state.order === 'asc' ? 'sortUp' : 'sortDown', 10);
  return `<th scope="col" aria-sort="${ariaSort}" class="${isNumeric(column) ? 'num' : ''}">
      <button type="button" class="sort-btn" data-sort="${esc(column.sort)}" data-active="${active}">${esc(column.label)}${glyph}</button>
    </th>`;
}

// Keep just one set of links and copy controls. Crossing the breakpoint
// repaints the last successful result without refetching or changing its scope.
export function responsiveAttackersTable(signal) {
  const narrow = globalThis.matchMedia?.('(max-width: 760px)');
  let current;
  let expanded = new Set();
  const paint = (host, rows, state) => {
    if (current?.compact) {
      expanded = new Set([...current.host.querySelectorAll('details[open] summary')].map(node => node.dataset.focusKey));
    }
    const compact = narrow?.matches;
    current = { host, rows, state, compact };
    renderAttackersTable(host, rows, state, compact, expanded);
  };
  narrow?.addEventListener('change', () => {
    if (current?.host.isConnected) {
      const { host, rows, state } = current;
      updateWithFocus(host, () => paint(host, rows, state), signal);
    }
  }, { signal });
  return paint;
}

function compactRow(row, state, expanded) {
  const key = `details-${rowKey(row)}`;
  const activity = row.last_measured_activity_at;
  const detail = (label, value) => value ? `<dt>${esc(label)}</dt><dd>${value}</dd>` : '';
  const country = COLUMNS.country.cell(row, state);
  const machine = state.columns.includes('machine') ? COLUMNS.machine.cell(row, state) : esc(row.machine_name);
  return `<td>
    ${COLUMNS.ip.cell(row, state)}
    <div class="attacker-primary">
      <div><span>Machine</span>${machine}</div>
      <div><span>Last measured activity</span>${activity ? relativeTime(activity) : 'Unknown'}</div>
    </div>
    <details${expanded.has(key) ? ' open' : ''}>
      <summary data-focus-key="${key}">${statusCell(row)}
        <span>Details<span class="sr-only"> for ${esc(row.ip)} on ${esc(row.machine_name)}</span>${icon('chevronDown')}</span>
      </summary>
      <dl>
        ${detail(COLUMNS.trapped.label, COLUMNS.trapped.cell(row))}
        ${detail(COLUMNS.connections.label, COLUMNS.connections.cell(row))}
        ${row.has_undated_history ? '<dt class="sr-only">History</dt><dd class="filters-note">* Includes undated imported or legacy history.</dd>' : ''}
        ${detail('Country', country)}
        ${detail('Location', COLUMNS.location.cell(row, state) || (country ? esc(row.country) : 'Unknown'))}
        ${detail('ISP', esc(row.isp))}
        ${detail('First observed', row.first_observation_known === false ? 'Earlier observation unknown' : esc(fmtDateTime(row.first_seen)))}
        ${detail('Last observed', esc(fmtDateTime(row.last_observed_at || row.last_seen)))}
        ${detail('Last measured activity', activity ? esc(fmtDateTime(activity)) : 'Unknown')}
      </dl>
    </details>
  </td>`;
}

function compactSort(state) {
  if (!state.onSort) return '';
  const sorts = state.columns.map(key => COLUMNS[key].sort).filter(Boolean);
  // Preserve links that already carry a sort outside the desktop headers.
  if (!sorts.includes(state.sort)) sorts.push(state.sort);
  const ascending = state.order === 'asc';
  return `<div class="attacker-sort">
    <select class="select" aria-label="Sort by" data-focus-key="row-sort">
      ${sorts.map(sort => `<option value="${esc(sort)}"${sort === state.sort ? ' selected' : ''}>${esc(sortLabel(sort))}</option>`).join('')}
    </select>
    <button type="button" class="btn btn-sm" data-focus-key="row-order" aria-label="Sort ${ascending ? 'descending' : 'ascending'}, currently ${ascending ? 'ascending' : 'descending'}">
      ${icon(ascending ? 'sortUp' : 'sortDown', 14)} ${ascending ? 'Asc' : 'Desc'}
    </button>
  </div>`;
}

// Remember only the visible page. API rows are flat JSON values. Keep the
// shared link scope separate so changing a frozen range or filter also
// refreshes links on rows whose counters didn't change.
const tables = new WeakMap();

export function renderAttackersTable(host, rows, state = {}, compact = false, expanded = new Set()) {
  const previous = tables.get(host);
  if (!rows.length) {
    if (previous?.empty) return;
    host.innerHTML = emptyState({
      title: 'No attackers match',
      text: 'No retained machine/IP rows match this filter. Widen the range or clear the filters.',
      glyph: 'search',
    });
    tables.set(host, { empty: true });
    return;
  }

  const columns = state.columns || Object.keys(COLUMNS);
  const keys = compact ? columns : columns.filter(key => {
    const column = COLUMNS[key];
    return column && (!column.optional || rows.some(column.optional));
  });
  if (compact) state = { ...state, columns };
  const cells = row => compact ? compactRow(row, state, expanded) : keys.map(key => {
    const column = COLUMNS[key];
    return `<td class="${column.cls || ''}">${column.cell(row, state)}</td>`;
  }).join('');

  const layout = JSON.stringify([compact, keys, state.sort, state.order, !!state.onSort]);
  const scope = attackerHash({ ...state, page: 1 }, state.linkMachines, state.range);
  const entries = rows.map(row => ({ key: rowKey(row), payload: JSON.stringify(row) }));
  const view = { layout, scope, rows: new Map(entries.map(entry => [entry.key, entry])), onSort: state.onSort };
  if (previous?.layout === layout) {
    const nodes = entries.map((entry, index) => {
      const old = previous.rows.get(entry.key);
      const node = old?.node || document.createElement('tr');
      if (old?.payload !== entry.payload || previous.scope !== scope) {
        node.innerHTML = cells(rows[index]);
      } else {
        for (const time of node.querySelectorAll('time[datetime]')) {
          const label = fmtRelative(time.dateTime);
          if (time.textContent !== label) time.textContent = label;
        }
      }
      entry.node = node;
      return node;
    });
    orderChildren(host.querySelector('tbody'), nodes);
    tables.set(host, view);
    return;
  }

  // Build the initial table in one parse. A new set of optional columns,
  // sort controls or a breakpoint change can also require a new header.
  const table = compact ? '<table class="tbl attacker-compact" role="table" aria-label="Machine and client IP activity">'
    : `<table class="tbl"><thead><tr>${keys.map(key => headerCell(key, COLUMNS[key], state)).join('')}</tr></thead>`;
  host.innerHTML = `${compact ? compactSort(state) : ''}
    <div class="table-wrap">
      ${table}
        <tbody>${rows.map(row => `<tr>${cells(row)}</tr>`).join('')}</tbody>
      </table>
    </div>`;
  host.querySelectorAll('tbody tr').forEach((node, index) => { entries[index].node = node; });
  tables.set(host, view);

  if (!state.onSort) return;
  if (compact) {
    const field = host.querySelector('.attacker-sort select');
    field.addEventListener('change', () => {
      // A failed request leaves the previous rows and their sort in place.
      const sort = field.value;
      field.value = state.sort;
      tables.get(host).onSort(sort);
    });
    host.querySelector('.attacker-sort button').addEventListener('click', () => tables.get(host).onSort(state.sort));
  } else {
    host.querySelectorAll('[data-sort]').forEach(button => {
      button.addEventListener('click', () => tables.get(host).onSort(button.dataset.sort));
    });
  }
}

/* ---------------- page ---------------- */

const PAGE_COLUMNS = ['country', 'ip', 'location', 'isp', 'machine', 'trapped', 'connections', 'first_seen', 'last_activity', 'last_seen', 'status'];

export async function render(mount, param, routeSignal, query = new URLSearchParams()) {
  const requests = latestRequests(routeSignal);
  const countryRequests = latestRequests(routeSignal);
  const state = attackerState(query);
  const paintTable = responsiveAttackersTable(requests.signal);

  mount.innerHTML = `
    <div class="page-head">
      <h1 class="page-title">Attackers</h1>
      <span class="page-sub" id="attackers-note">Loading…</span>
      <button type="button" class="btn btn-sm" data-copy-link>${icon('copy', 15)} Copy investigation link</button>
    </div>
    <div class="filters-note" id="attackers-scope">
      <span id="attackers-basis-note" role="status"></span>
    </div>
    <div class="filters">
      <div class="search">
        ${icon('search', 15)}
        <input id="attackers-q" type="search" placeholder="Search by IP prefix…" aria-label="Search attackers by IP prefix" autocapitalize="none" spellcheck="false">
      </div>
      <select class="select select-inline" id="attackers-basis" aria-label="Choose range time basis" aria-describedby="attackers-basis-note">
        <option value="activity">Range: measured activity</option>
        <option value="observed">Range: exporter observation</option>
      </select>
      <select class="select select-inline" id="attackers-country" aria-label="Filter by country"></select>
      <select class="select select-inline" id="attackers-status" aria-label="Filter by status" aria-describedby="attackers-basis-note">
        ${STATUS_FILTERS.map((option) => `<option value="${esc(option.value)}">${esc(option.label)}</option>`).join('')}
      </select>
    </div>
    ${state.ip === undefined ? '' : `<div class="exact-ip">
      <span>Exact IP <strong class="mono">${esc(state.ip || '(missing)')}</strong></span>
      <button type="button" class="btn btn-sm" data-clear-ip>Clear exact IP</button>
    </div>`}
    <div id="attackers-country-state"></div>
    <span class="filters-note" id="attackers-country-read" hidden></span>
    <p class="filters-note" id="attackers-country-empty" hidden>No known countries in this range and time basis.</p>
    <div class="chips" id="attackers-chips"></div>
    ${rankingControls}
    <div id="attackers-row-state"></div>
    <div class="card" id="attackers-card">
      <div class="card-pad"><div class="skeleton w60"></div></div>
    </div>`;

  const note = mount.querySelector('#attackers-note');
  const card = mount.querySelector('#attackers-card');
  const chips = mount.querySelector('#attackers-chips');
  const basisSelect = mount.querySelector('#attackers-basis');
  const countrySelect = mount.querySelector('#attackers-country');
  const statusSelect = mount.querySelector('#attackers-status');
  const searchInput = mount.querySelector('#attackers-q');
  const syncRanking = bindRanking(mount, sort => {
    state.sort = sort;
    state.order = 'desc';
    state.page = 1;
    load();
  });
  searchInput.value = state.q; statusSelect.value = state.status;
  // Correct old links before either request. An undated row can only fall
  // inside a window by its observation time.
  const syncBasis = () => {
    const unknown = state.status === 'unknown';
    if (unknown && state.basis !== 'observed') {
      state.basis = 'observed';
      state.page = 1;
    }
    basisSelect.value = state.basis;
    basisSelect.querySelector('option[value="activity"]').disabled = unknown;
    mount.querySelector('#attackers-basis-note').textContent = unknown
      ? 'These rows have no measured activity date, so the range uses the last exporter observation. Change status to enable measured activity.'
      : state.basis === 'observed' ? 'The range uses the last exporter observation, even if counters stayed unchanged. Recent ranking lists unknown activity dates last.'
      : 'The range uses the last measured counter increase.';
  };
  syncBasis();

  let countries = [], countryOptions, chipMarkup;
  // A country link must stay visible and clearable even when counts fail.
  const paintCountrySelect = () => {
    const options = ['<option value="">Country: all</option>']
      .concat(countries.map((entry) => `<option value="${esc(entry.country_key)}">${esc(countrySummaryLabel(entry))} · ${esc(fmtNumber(entry.count))} ${entry.count === 1 ? 'IP' : 'IPs'}</option>`))
      .concat(state.country && !countries.some(entry => entry.country_key === state.country) ? [`<option value="${esc(state.country)}">Selected country: ${esc(state.country.replace(/^(code|name):/, ''))} (count unavailable)</option>`] : [])
      .join('');
    if (countryOptions !== options) {
      countrySelect.innerHTML = options;
      countryOptions = options;
    }
    if (countrySelect.value !== state.country) countrySelect.value = state.country;
  };
  paintCountrySelect();
  const rowState = panelState(mount.querySelector('#attackers-row-state'), 'attacker rows', () => load());
  const countryState = panelState(mount.querySelector('#attackers-country-state'), 'country choices', () => loadCountries(), geoReadAt);
  const countryRead = mount.querySelector('#attackers-country-read');
  const describe = context => `${rangeLabel(context.range)}, ${context.basis === 'observed' ? 'exporter observations' : 'measured activity'}`;

  let activeRange;
  const load = async (range = activeRange) => {
    clearTimeout(debounce);
    const request = requests.begin();
    if (!request.isCurrent()) return;
    rememberAttackers(state, machinesParam(true));
    syncRanking(state.sort, state.order, state.status === 'unknown');
    const context = Object.freeze({ ...state, linkMachines: machinesParam(true), range: timeScope() });
    const search = context.ip !== undefined ? `, exact IP ${context.ip}` : context.q ? `, search ${context.q}` : '';
    const description = `${describe(context)}, ${sortLabel(context.sort)} ${context.order}, page ${context.page}${search}${context.country ? `, country ${context.country.replace(/^(code|name):/, '')}` : ''}${context.status ? `, ${activityLabel(context.status)}` : ''}`;
    rowState.start(description);
    try {
      // qs omits empty values. Never drop an explicit but empty exact filter.
      if (context.ip === '') throw new Error('Missing exact IP. Clear the filter or choose a valid address.');
      const data = await api('/attackers' + qs({
        machines: machinesParam(),
        ...range,
        basis: context.basis,
        ip: context.ip,
        q: context.q,
        country_key: context.country,
        status: context.status,
        sort: context.sort,
        order: context.order,
        page: context.page,
        per_page: PER_PAGE,
      }), { signal: request.signal });
      if (!request.isCurrent()) return;
      state.total = data.total;
      paint(data, context);
      rowState.success(data, description);
    } catch (error) {
      if (!request.isCurrent() || isAbortError(error)) return;
      if (error.status === 401) return;
      rowState.failure(error, description);
      if (!rowState.hasValue) { card.innerHTML = ''; note.textContent = ''; }
    }
  };

  let displayedPage;
  const paint = (data, context) => updateWithFocus(card, () => {
    const rows = data.rows || [];
    const description = `${fmtNumber(data.total)} machine/IP ${data.total === 1 ? 'row' : 'rows'} · ${fmtNumber(data.distinct_ips)} distinct ${data.distinct_ips === 1 ? 'IP' : 'IPs'} · sorted by ${sortLabel(context.sort)}`;
    if (note.textContent !== description) note.textContent = description;

    // A saved page can outlive its rows. Keep the link intact until the
    // viewer chooses a new page, even if retention keeps reducing the total.
    const maxPage = Math.max(1, Math.ceil(data.total / data.per_page));
    if (!rows.length && data.page > maxPage) {
      card.innerHTML = emptyState({
        title: `Page ${fmtNumber(data.page)} is unavailable`,
        text: data.total ? `The last page with matching rows is page ${fmtNumber(maxPage)}.` : 'No retained rows match these filters.',
        actionLabel: `Go to page ${fmtNumber(maxPage)}`,
        glyph: 'search',
      });
      card.querySelector('[data-empty-action]').addEventListener('click', () => {
        state.page = maxPage;
        load();
      });
      return;
    }

    displayedPage = data.page;
    if (!card.querySelector('#attackers-table')) {
      card.innerHTML = `<div id="attackers-table"></div>
        <div class="card-foot" id="attackers-foot">
          <span class="filters-note grow"></span>
          <div class="pagination">
            <button type="button" class="btn btn-sm" data-prev>Prev</button>
            <button type="button" class="btn btn-sm btn-primary" data-next>Next</button>
          </div>
        </div>`;
      // Navigate from the displayed page even if the last request failed.
      for (const [selector, step] of [['[data-prev]', -1], ['[data-next]', 1]]) {
        card.querySelector(selector).addEventListener('click', () => {
          state.page = displayedPage + step;
          load();
        });
      }
    }
    paintTable(card.querySelector('#attackers-table'), rows, {
      ...context,
      columns: PAGE_COLUMNS,
      onSort: (key) => {
        if (state.sort === key) state.order = state.order === 'desc' ? 'asc' : 'desc';
        else {
          state.sort = key;
          state.order = 'desc';
        }
        state.page = 1;
        load();
      },
    });

    const first = rows.length ? (data.page - 1) * data.per_page + 1 : 0;
    const last = rows.length ? first + rows.length - 1 : 0;
    const label = card.querySelector('#attackers-foot .filters-note');
    const showing = `Showing ${fmtNumber(first)}–${fmtNumber(last)} of ${fmtNumber(data.total)}`;
    if (label.textContent !== showing) label.textContent = showing;
    const prev = card.querySelector('[data-prev]');
    const next = card.querySelector('[data-next]');
    for (const [button, disabled] of [[prev, data.page <= 1], [next, data.page >= maxPage]]) {
      if (button.disabled === disabled) continue;
      if (disabled) moveFocusFrom(button);
      button.disabled = disabled;
    }
  }, requests.signal);

  const paintChips = () => {
    const top = countries.slice(0, TOP_COUNTRIES);
    const rest = countries.length - top.length;
    const markup = top.map((entry) => `
      <button type="button" class="chip" data-country="${esc(entry.country_key)}" aria-pressed="${state.country === entry.country_key}">
        ${esc(countrySummaryLabel(entry))} · ${esc(fmtNumber(entry.count))} ${entry.count === 1 ? 'IP' : 'IPs'}
      </button>`).join('')
      + (rest > 0 ? `<span class="chip ghost">+${fmtNumber(rest)} more</span>` : '');
    if (chipMarkup === markup) return;
    updateWithFocus(chips, () => { chips.innerHTML = markup; }, requests.signal);
    chipMarkup = markup;

    chips.querySelectorAll('[data-country]').forEach((chip) => {
      chip.addEventListener('click', () => {
        state.country = state.country === chip.dataset.country ? '' : chip.dataset.country;
        state.page = 1;
        countrySelect.value = state.country;
        paintChips();
        load();
      });
    });
  };

  const loadCountries = async (range = activeRange) => {
    const request = countryRequests.begin();
    if (!request.isCurrent()) return;
    const context = { machines: machinesParam(), range: timeScope(), basis: state.basis };
    countryState.start(describe(context));
    try {
      const payload = await api('/attackers/countries' + qs({ machines: context.machines, ...range, basis: context.basis }),
        { signal: request.signal, includeHeaders: true });
      if (!request.isCurrent()) return;
      countries = payload.data.filter(entry => entry.country);
      countryState.success(payload, describe(context));
      countryRead.textContent = geoReadLabel('Country counts', payload);
      countryRead.hidden = !countryRead.textContent;
      mount.querySelector('#attackers-country-empty').hidden = countries.length !== 0;
    } catch (error) {
      if (!request.isCurrent() || isAbortError(error)) return;
      countryState.failure(error, describe(context));
      mount.querySelector('#attackers-country-empty').hidden = true;
      return;
    }
    paintCountrySelect();
    countrySelect.hidden = countries.length === 0 && !state.country;
    paintChips();
  };

  let debounce = null;
  requests.signal.addEventListener('abort', () => clearTimeout(debounce), { once: true });
  const clearExact = () => {
    if (state.ip === undefined) return;
    state.ip = undefined;
    mount.querySelector('.exact-ip').remove();
  };
  mount.querySelector('[data-clear-ip]')?.addEventListener('click', () => {
    clearExact();
    state.page = 1;
    searchInput.focus();
    load();
  });
  searchInput.addEventListener('input', () => {
    requests.cancel();
    clearExact();
    state.q = searchInput.value.trim();
    state.page = 1;
    rememberAttackers(state, machinesParam(true));
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      if (requests.signal.aborted) return;
      load();
    }, SEARCH_DEBOUNCE_MS);
  });

  countrySelect.addEventListener('change', () => {
    state.country = countrySelect.value;
    state.page = 1;
    paintChips();
    load();
  });

  const changeFilter = () => {
    const previousBasis = state.basis;
    state.basis = basisSelect.value;
    state.status = statusSelect.value;
    state.page = 1;
    syncBasis();
    if (state.basis !== previousBasis) reload();
    else load();
  };
  basisSelect.addEventListener('change', changeFilter);
  statusSelect.addEventListener('change', changeFilter);

  const reload = async () => {
    activeRange = beginRange();
    await Promise.all([loadCountries(activeRange), load(activeRange)]);
  };
  onRefresh(({ resetPage } = {}) => {
    if (resetPage) state.page = 1;
    return reload();
  }, requests.signal);
  await reload();
}

export function sortLabel(sort) {
  if (sort === 'ip') return 'client IP';
  if (sort === 'country') return 'country';
  if (sort === SORT_LAST_SEEN) return 'last observed';
  if (sort === SORT_FIRST_SEEN) return 'first observed';
  if (sort === SORT_CONNECTIONS) return 'cumulative connections';
  if (sort === 'last_activity') return 'last measured activity';
  return 'cumulative connection time';
}
