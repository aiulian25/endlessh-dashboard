import { updateWithFocus } from './focus.js';
import { panelState } from './panel-state.js';
import { geoReadAt, geoReadLabel } from './country.js';
import { latestRequests, isAbortError } from './requests.js';
import { beginRange, matchesHeadline, rangeLabel, seriesTotals, timeScope } from './time-range.js';
import { attackerHash, scopedHash } from './navigation.js';
/* Overview page: stat cards, activity chart, country donut, origin map, top attackers. */

import {
  api, qs, esc, onRefresh,
  fmtDuration, fmtBytes, fmtNumber, fmtDelta, fmtRelative, fmtShortDuration,
  machinesParam,
  currentMachines, machineListKnown, ATTACKER_TRAPPED,
} from './app.js';
import { chartWidth, renderChart, renderLegend } from './chart.js';
import { setOptions } from './scope.js';
import { renderOpensComparison } from './opens-comparison.js';
import { renderDonut } from './donut.js';
import { renderMap } from './map.js';
import { bindRanking, copyIPButton, initialRanking, rankedRows, rankingControls, responsiveAttackersTable, sortLabel } from './attackers.js';

const TOP_ROWS = 5;
const TOP_COLUMNS = ['country', 'ip', 'location', 'machine', 'trapped', 'connections', 'status'];
const STAT_CARDS = 6;
const NO_VALUE = '—';

function statCard(label, value, note, options = {}) {
  const valueClass = `stat-value${options.accent ? ' amber' : ''}`;
  const content = `
      <span class="stat-label">${esc(label)}</span>
      <span class="${valueClass}">${esc(value)}</span>
      <span class="stat-delta">${esc(note)}</span>
      ${options.compare ? '<div class="opens-comparison" id="ov-opens-comparison"></div>' : ''}`;
  if (options.href) return `<a class="card stat" href="${esc(options.href)}">${content}</a>`;
  return `<div class="card stat">${content}</div>`;
}

function statSkeleton() {
  return `
    <div class="card stat">
      <div class="skeleton w60"></div>
      <div class="skeleton tall w80"></div>
      <div class="skeleton w40"></div>
    </div>`;
}

function countriesNote(count, ips) {
  if (!ips) return 'no IPs with measured growth';
  if (!count) return 'country unknown for all IPs';
  return `${fmtNumber(count)} known ${count === 1 ? 'country' : 'countries'}`;
}

function geographyCoverage(overview) {
  const { geography: geo, unique_attackers: ips } = overview;
  // The country and place groups overlap and may be capped. Never estimate
  // a missing denominator or numerator from the visible groups.
  const valid = (count, total = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(count) && count >= 0 && count <= total;
  if (!geo || !valid(geo.rows) || !valid(ips, geo.rows) ||
      !valid(geo.country_ips, ips) || !valid(geo.coordinate_ips, ips) ||
      !valid(geo.country_rows, geo.rows) || !valid(geo.coordinate_rows, geo.rows)) {
    return 'Geography coverage unavailable.';
  }
  if (!ips) return 'No client IPs with measured growth in this range.';

  const share = (known, total, unit) => `<span><strong>${esc(fmtNumber(known))} of ${esc(fmtNumber(total))}</strong>
    ${unit}${total === 1 ? '' : 's'} · ${esc(fmtNumber(total - known))}&nbsp;unknown</span>`;
  const field = (label, knownIPs, knownRows) => `<div>
    <dt>${label}</dt>
    <dd>${share(knownIPs, ips, 'distinct IP')}${share(knownRows, geo.rows, 'machine/IP row')}</dd>
  </div>`;
  const missing = !geo.country_ips && !geo.coordinate_ips
    ? '<p>Activity was recorded, but no matching IP has a known country or coordinates.</p>' : '';
  return `${missing}<dl>${field('Country known', geo.country_ips, geo.country_rows)}
    ${field('Coordinates known', geo.coordinate_ips, geo.coordinate_rows)}</dl>`;
}

function latestAttackerCard(overview, context) {
  const latest = overview.latest_attacker;
  if (!latest) return statCard('Latest measured activity', NO_VALUE, 'no measured activity yet');
  const label = esc(latest.location || latest.country || latest.country_code || 'unknown location');
  const place = latest.country_key
    ? `<a href="${esc(attackerHash({ country: latest.country_key }, context.linkMachines, context.range))}" title="View attackers for this country">${label}</a>`
    : label;
  const at = Date.parse(latest.at);
  const outside = at < Date.parse(overview.from) || at >= Date.parse(overview.to);
  const href = attackerHash({ ip: latest.ip }, context.linkMachines, context.range);
  return `<div class="card stat">
    <span class="stat-label">Latest measured activity</span>
    <span class="stat-value ip ip-actions"><a href="${esc(href)}" title="View this exact IP in the selected range">${esc(latest.ip)}</a>
      ${copyIPButton(latest.ip)}</span>
    <span class="stat-delta">${place} · ${esc(fmtRelative(latest.at))}${outside ? ' · outside selected range' : ''}</span>
  </div>`;
}

// The machine list and the summary are independent reads. Never infer a healthy
// count by subtracting overlapping failure, disabled and never-observed counts.
function collectionHealth(overview, context) {
  const meta = overview.activity;
  if (!context.list && context.machines === '0') return { summary: 'Machine list unavailable' };
  if (overview.machine_count === 0) return { summary: 'No machines selected' };
  const checked = Date.parse(meta?.evaluated_at);
  if (!Number.isFinite(checked) || !Number.isFinite(meta.threshold_seconds) || meta.threshold_seconds <= 0) {
    return { summary: 'Collection health unavailable' };
  }

  const ids = new Set(context.machines.split(','));
  const rows = (context.list || []).filter(machine => ids.has(String(machine.id)));
  let reporting = 0, stale = 0, failures = 0, disabled = 0, never = 0;
  let first = null, last = null, firstEnabled = null;
  const machines = rows.map(machine => {
    const states = [];
    if (machine.consecutive_failures > 0) { failures++; states.push('latest scrape failed'); }
    if (!machine.enabled) { disabled++; states.push('disabled'); }
    if (!machine.last_ok_at) {
      never++;
      states.push('never observed');
    } else {
      const success = Date.parse(machine.last_ok_at);
      if (first === null || success < first) first = success;
      if (last === null || success > last) last = success;
      if (machine.enabled && (firstEnabled === null || success < firstEnabled)) firstEnabled = success;
      // Range changes can reuse a formerly OK row. Recheck at the server's
      // evaluation time using machineStatusAt's inclusive two-interval limit.
      const age = checked - success;
      if (machine.enabled && (!Number.isFinite(age) || age < 0 || age > meta.threshold_seconds * 1000)) {
        stale++;
        states.push('stale');
      }
    }
    if (!states.length) reporting++;
    const href = scopedHash('machines/' + machine.id, null, context.range);
    return `<li><a href="${esc(href)}">${esc(machine.name)}</a> · ${states.join(', ') || 'reporting recently'}</li>`;
  }).join('');
  const oldest = meta.oldest_success_at ? Date.parse(meta.oldest_success_at) : null;
  const newest = meta.newest_success_at ? Date.parse(meta.newest_success_at) : null;
  const matches = rows.length === overview.machine_count && rows.length === ids.size &&
    failures === meta.failed_latest_scrapes && disabled === meta.disabled_machines &&
    never === meta.unobserved_machines && first === oldest && last === newest;
  const summary = matches ? `${fmtNumber(reporting)} of ${fmtNumber(rows.length)} reporting recently`
    : 'Reporting count unavailable';
  const counts = [
    `${fmtNumber(meta.failed_latest_scrapes)} latest scrape${meta.failed_latest_scrapes === 1 ? '' : 's'} failed`,
    `${fmtNumber(meta.unobserved_machines)} never observed`,
    `${fmtNumber(meta.disabled_machines)} disabled`,
  ];
  if (matches && stale) counts.push(`${fmtNumber(stale)} stale`);

  // The aggregate includes history on disabled machines. Only use enabled
  // machines' last successes to describe the current collection delay.
  const enabledSuccess = !meta.disabled_machines ? oldest : matches ? firstEnabled : undefined;
  const age = (checked - enabledSuccess) / 1000;
  const source = enabledSuccess === null ? 'none' : !Number.isFinite(age) ? 'unknown'
    : age < 0 ? 'future timestamp' : `${fmtShortDuration(age)} old`;
  return { summary, counts, source, checked, enabledSuccess, machines: matches ? machines : '', noReports: matches && reporting === 0 };
}

function utcTime(timestamp) {
  return new Date(timestamp).toISOString().slice(11, 19) + ' UTC';
}

// Keep the whole returned membership available without building a second
// fleet-sized list of DOM nodes on every chart request.
function groupedDrilldown(details) {
  const select = details.querySelector('select');
  const link = details.querySelector('a');
  const warning = details.querySelector('p');
  let ids, range;
  const syncLink = () => {
    link.href = scopedHash('machines/' + select.value, null, range);
  };
  const sync = () => {
    if (!details.open || details.hidden) return;
    const names = new Map(currentMachines().map(row => [row.id, row.name]));
    const choices = ids.map(id => [String(id), names.get(id) || `Machine ${id}`]);
    setOptions(select, choices, ids.includes(Number(select.value)) ? select.value : choices[0][0]);
    syncLink();
  };
  details.addEventListener('toggle', sync);
  select.addEventListener('change', syncLink);
  return (data, scope, params) => {
    ids = data.grouped && data.headline?.machine_ids;
    range = scope;
    details.hidden = !ids?.length;
    if (details.hidden) return;
    warning.hidden = matchesHeadline(data, params);
    details.querySelector('summary').textContent = warning.hidden
      ? 'View a machine' : 'Chart selection changed · view included machines';
    sync();
  };
}

export async function render(mount, param, routeSignal, query) {
  const requests = latestRequests(routeSignal);
  const units = Object.fromEntries(['summary', 'chart', 'top', 'map', 'countries'].map(key => [key, latestRequests(requests.signal)]));
  mount.innerHTML = `
    <h1 class="sr-only">Overview</h1>
    <section class="card collection-health" id="ov-health" aria-label="Collection health">
      <div class="health-row">
        <strong id="ov-reporting">Checking collection…</strong>
        <span id="ov-counts"></span>
      </div>
      <div class="health-row">
        <span id="ov-source" hidden></span>
        <span>Dashboard updated <time id="ov-updated">—</time></span>
        <strong id="ov-progress"></strong>
      </div>
      <details hidden>
        <summary>Selected machines</summary>
        <div id="ov-rule"></div>
        <ul></ul>
      </details>
    </section>
    <div class="grid-stats grid-stats-6" id="ov-stats">${statSkeleton().repeat(STAT_CARDS)}</div>
    <div id="ov-summary-state"></div>
    <div class="grid-geo" id="ov-geo-row">
      <div class="card card-pad" id="ov-chart-card">
        <div class="card-head flush">
          <h2 class="card-title">Sampled connection time</h2>
          <div class="legend" id="ov-legend"></div>
        </div>
        <div id="ov-chart-state"></div>
        <details class="metric-help" id="ov-drilldown" hidden>
          <summary>View a machine</summary>
          <p hidden>The chart combines the machines listed here. Refresh to update the selection.</p>
          <div class="card-actions">
            <select class="select select-inline" aria-label="Machine in this chart"></select>
            <a class="btn btn-sm">Open machine</a>
          </div>
        </details>
        <div id="ov-chart"><div class="skeleton block"></div></div>
      </div>
      <div class="card card-pad" id="ov-donut-card" hidden>
        <div class="card-head flush">
          <h2 class="card-title">Cumulative connections by country</h2>
        </div>
        <p class="filters-note">Shares use the country totals shown for rows with measured growth in this range. Connections include earlier cumulative history.</p>
        <div id="ov-country-state"></div>
        <div id="ov-donut"></div>
      </div>
    </div>
    <section class="card geo-coverage" id="ov-geo-coverage" aria-labelledby="ov-geo-title">
      <h2 class="card-title" id="ov-geo-title">Geography coverage</h2>
      <span>Selected machines · Last measured growth in range</span>
      <div id="ov-geo-data">Loading coverage…</div>
      <p id="ov-geo-stale" hidden>Showing previous coverage. Retry the summary above.</p>
      <p id="ov-geo-off" hidden>No country totals or map points to display.</p>
      <p id="ov-geo-reads" hidden></p>
      <p>Each IP counts once per field if any matching row has it. A country label alone gives no coordinates.</p>
      <p>Exporter labels or a local MaxMind database can supply locations. Online lookups are off by default.
        <a href="#/settings">Open settings</a></p>
    </section>
    <div class="card card-pad" id="ov-map-card" hidden>
      <div class="card-head flush">
        <h2 class="card-title">Approximate client IP locations</h2>
        <span class="map-note" id="ov-map-note"></span>
      </div>
      <div id="ov-map-state"></div>
      <div id="ov-map"></div>
    </div>
    <div id="ov-top-state"></div>
    <div class="card" id="ov-top">
      <div class="card-head">
        <h2 class="card-title">Top machine/IP rows</h2>
        ${rankingControls}
        <a id="ov-view-all" hidden></a>
      </div>
      <div id="ov-top-table"><div class="card-pad"><div class="skeleton w60"></div></div></div>
      <p id="ov-top-note" class="filters-note card-pad" hidden></p>
    </div>`;

  const stats = mount.querySelector('#ov-stats');
  const health = mount.querySelector('#ov-health');
  const updated = health.querySelector('#ov-updated');
  const details = health.querySelector('details');
  const chartHost = mount.querySelector('#ov-chart');
  const drilldown = groupedDrilldown(mount.querySelector('#ov-drilldown'));
  const legendHost = mount.querySelector('#ov-legend');
  const geoRow = mount.querySelector('#ov-geo-row');
  const donutCard = mount.querySelector('#ov-donut-card');
  const donutHost = mount.querySelector('#ov-donut');
  const mapCard = mount.querySelector('#ov-map-card');
  const mapHost = mount.querySelector('#ov-map');
  const mapNote = mount.querySelector('#ov-map-note');
  const geoData = mount.querySelector('#ov-geo-data');
  const geoStale = mount.querySelector('#ov-geo-stale');
  const geoEmpty = mount.querySelector('#ov-geo-off');
  const geoReads = mount.querySelector('#ov-geo-reads');
  const topCard = mount.querySelector('#ov-top');
  const topTable = topCard.querySelector('#ov-top-table');
  let ranking = initialRanking(query);
  const syncRanking = bindRanking(topCard, sort => {
    if (ranking === sort) return;
    ranking = sort;
    syncRanking(sort);
    history.replaceState(history.state, '', scopedHash('overview', machinesParam(true), timeScope(), '', sort));
    load(['top']);
  });
  syncRanking(ranking);
  const paintTable = responsiveAttackersTable(requests.signal);

  // Health and ages are recomputed on each response. Keep the potentially
  // long list of drill-down links when the rendered names and states agree.
  let healthList = '';
  const paintHealth = (overview, collection) => {
    const { summary, counts, source, checked, enabledSuccess, machines } = collection;
    health.querySelector('#ov-reporting').textContent = summary;
    health.querySelector('#ov-counts').innerHTML = counts?.map(count => `<span>${esc(count)}</span>`).join(' ') || '';
    const observation = health.querySelector('#ov-source');
    observation.hidden = !source;
    observation.textContent = source ? `Oldest success (enabled) · ${source} at ${utcTime(checked)}` : '';
    observation.title = Number.isFinite(enabledSuccess) ? `${new Date(enabledSuccess).toISOString()} · checked ${overview.activity.evaluated_at}` : '';
    details.hidden = !machines;
    details.querySelector('#ov-rule').textContent = machines
      ? `A machine reports recently if it is enabled and its latest scrape succeeded in the ${overview.activity.threshold_seconds}s before the check. Counts can overlap.` : '';
    if ((machines || '') !== healthList) {
      healthList = machines || '';
      updateWithFocus(details, () => { details.querySelector('ul').innerHTML = healthList; }, requests.signal);
    }
  };

  let displayedCards = [];
  const paintStats = (overview, readings, context, params, signal) => {
    const collection = collectionHealth(overview, context);
    const totals = readings.headline || seriesTotals(readings);
    const entries = readings.series || [];
    const incomplete = readings.headline?.incomplete ?? (!entries.length || entries.length !== overview.machine_count ||
      entries.some(entry => !entry.points?.length || entry.points.some(point => point.coverage !== 'complete')));
    const uncertain = readings.headline?.uncertain ?? entries.some(entry => entry.points?.some(point => point.uncertain_from));
    const qualifier = [incomplete && 'incomplete coverage', uncertain && 'timing uncertain'].filter(Boolean);
    const period = context.range.as_of ? `the frozen ${context.range.window}` : rangeLabel(context.range);
    const recorded = [`recorded in ${period}`, ...qualifier].join(' · ');
    const missingZero = incomplete && totals.opens === 0;
    const noSamples = overview.machine_count === 0 || overview.activity?.unobserved_machines === overview.machine_count;
    let recentNote = `across ${fmtNumber(overview.machine_count)} selected machine${overview.machine_count === 1 ? '' : 's'}`;
    if (overview.machine_count === 0) recentNote = 'no machines selected';
    else if (noSamples) recentNote = 'no successful observations';
    else if (collection.noReports) recentNote = 'no recent reports from selected machines';
    const cards = [
      statCard('Connections opened', missingZero ? NO_VALUE : fmtNumber(totals.opens), missingZero ? `0 ${recorded}` : recorded, { compare: true }),
      statCard('Connection time (cumulative)', fmtDuration(overview.time_wasted_seconds),
        `${fmtDelta(totals.trapped_seconds, fmtDuration)} ${recorded}`),
      statCard('Bytes sent (cumulative)', fmtBytes(overview.bytes_sent),
        `${fmtDelta(totals.bytes_sent, fmtBytes)} ${recorded}`),
      statCard('Distinct IPs in range', fmtNumber(overview.unique_attackers),
        [countriesNote(overview.countries, overview.unique_attackers), ...qualifier].join(' · '),
        { href: attackerHash({}, context.linkMachines, context.range) }),
      statCard('Recently active IPs', noSamples && !overview.trapped_now ? NO_VALUE : fmtNumber(overview.trapped_now),
        recentNote, { accent: true, href: attackerHash({ status: ATTACKER_TRAPPED }, context.linkMachines, context.range) }),
      latestAttackerCard(overview, context),
    ];
    // The six slots have fixed meanings. Compare rendered content so that
    // changing only a relative age or a link still updates the right card.
    if (!displayedCards.length) stats.innerHTML = cards.join('');
    else cards.forEach((html, index) => {
      if (html !== displayedCards[index]) stats.children[index].outerHTML = html;
    });
    displayedCards = cards;
    // Comparison controls belong to the latest request's abort signal.
    renderOpensComparison(stats.querySelector('#ov-opens-comparison'), readings, params, signal, overview.machine_count);
    paintHealth(overview, collection);
  };

  // Empty is authoritative only when both geography requests succeeded for
  // the same range. A failure never becomes a configuration diagnosis.
  const paintGeographyVisibility = () => {
    const sameContext = pointsState.context === countriesState.context;
    const hasPlaces = pointsState.value?.data.length;
    const hasCountries = countriesState.value?.data.length;
    geoEmpty.hidden = !(pointsState.hasValue && countriesState.hasValue &&
      !pointsState.failed && !countriesState.failed && !pointsState.pending && !countriesState.pending && sameContext &&
      !hasPlaces && !hasCountries);
    mapCard.hidden = pointsState.hasValue && !pointsState.failed && !pointsState.pending && !hasPlaces;
    donutCard.hidden = countriesState.hasValue && !countriesState.failed && !countriesState.pending && !hasCountries;
    geoRow.classList.toggle('solo', donutCard.hidden || !hasCountries);
  };

  // The summary already counts the top list's full, unfiltered population.
  // Match the load, not just the preset: even a frozen refresh can see new
  // writes. A late count updates only the labels, never the rows or links.
  let displayedTop, population;
  const paintTopLabels = () => {
    const { rows, ips } = population?.cutoff === displayedTop.cutoff ? population : {};
    // The requests share bounds, not a database snapshot. Suppress counts
    // that conflict with the visible page if an intervening write changed it.
    const known = Number.isSafeInteger(rows) && Math.min(rows, TOP_ROWS) === displayedTop.rows &&
      Number.isSafeInteger(ips) && ips >= displayedTop.ips && ips <= displayedTop.ips + rows - displayedTop.rows;
    const unit = rows === 1 ? 'row' : 'rows';
    const viewAll = topCard.querySelector('#ov-view-all');
    viewAll.textContent = known ? `View all ${fmtNumber(rows)} ${unit}` : 'View all rows';
    const scope = topCard.querySelector('#ov-top-note');
    const counts = known ? `${fmtNumber(ips)} distinct ${ips === 1 ? 'IP' : 'IPs'} across ${fmtNumber(rows)} matching machine/IP ${unit}. ` : '';
    scope.textContent = `${counts}Sorted by ${sortLabel(displayedTop.ranking)}. Totals are cumulative. Per-IP counts for the selected period are unavailable. * Includes undated history.`;
    scope.hidden = false;
  };
  const paintTop = (attackers, context) => {
    const options = rankedRows(context.ranking, TOP_COLUMNS);
    const viewAll = topCard.querySelector('#ov-view-all');
    viewAll.href = attackerHash(options, context.linkMachines, context.range);
    viewAll.hidden = false;
    const rows = attackers.rows || [];
    displayedTop = { cutoff: context.cutoff, ranking: context.ranking, rows: rows.length, ips: new Set(rows.map(row => row.ip)).size };
    paintTopLabels();
    paintTable(topTable, rows, { ...options, linkMachines: context.linkMachines, range: context.range });
  };

  const summaryState = panelState(mount.querySelector('#ov-summary-state'), 'summary', () => load(['summary']));
  const chartState = panelState(mount.querySelector('#ov-chart-state'), 'chart', () => load(['chart']));
  const topState = panelState(mount.querySelector('#ov-top-state'), 'top attackers', () => load(['top']));
  const pointsState = panelState(mount.querySelector('#ov-map-state'), 'map', () => load(['map']), geoReadAt);
  const countriesState = panelState(mount.querySelector('#ov-country-state'), 'countries', () => load(['countries']), geoReadAt);

  const paintUpdateTime = () => {
    const at = summaryState.updatedAt;
    if (!at || document.hidden) return;
    updated.dateTime = at.toISOString();
    updated.textContent = `${utcTime(at)} (${fmtRelative(at)})`;
  };
  const ageTimer = setInterval(paintUpdateTime, 5000);
  requests.signal.addEventListener('abort', () => clearInterval(ageTimer), {once:true});
  document.addEventListener('visibilitychange', paintUpdateTime, {signal:requests.signal});
  const paintProgress = () => {
    health.querySelector('#ov-progress').textContent = summaryState.pending ? 'Updating…'
      : summaryState.failed ? 'Refresh failed' : '';
    if (summaryState.failed && !summaryState.hasValue) health.querySelector('#ov-reporting').textContent = 'Collection health unavailable';
    paintUpdateTime();
  };

  // Coverage needs only the overview response. The time series may arrive
  // later or fail independently. A new machine selection remounts this view.
  let coverageRange;
  const loadOverview = async (params, request, { range, cutoff }) => {
    if (range !== coverageRange) {
      geoData.textContent = 'Loading coverage…';
      geoStale.hidden = true;
    }
    try {
      const data = await api('/overview' + qs({ ...params, compact: 1, headline: 1 }), { signal: request.signal });
      if (request.isCurrent()) {
        population = { cutoff, rows: data.geography?.rows, ips: data.unique_attackers };
        if (displayedTop?.cutoff === cutoff) paintTopLabels();
        geoData.innerHTML = geographyCoverage(data);
        coverageRange = range;
        geoStale.hidden = true;
      }
      return data;
    } catch (error) {
      if (request.isCurrent() && !isAbortError(error) && error.status !== 401) {
        if (range === coverageRange) geoStale.hidden = false;
        else geoData.textContent = 'Geography coverage unavailable. Retry the summary above.';
      }
      throw error;
    }
  };

  let activeRange;
  const load = async (only) => {
    if (requests.signal.aborted) return;
    if (!only) activeRange = beginRange();
    const context = Object.freeze({
      range: timeScope(), cutoff: activeRange, machines: machinesParam(), linkMachines: machinesParam(true), ranking,
      list: machineListKnown() ? currentMachines() : null,
    });
    const description = rangeLabel(context.range);
    const params = { machines: context.machines, ...activeRange };
    const wanted = new Set(only || ['summary', 'chart', 'top', 'map', 'countries']);
    const summary = wanted.has('summary') ? units.summary.begin() : null;
    const chart = wanted.has('chart') ? units.chart.begin() : null;
    const overview = summary && loadOverview(params, summary, context);
    const readChart = request => api('/timeseries' + qs({ ...params, chart_width: chartWidth(chartHost) }), { signal: request.signal });
    const timeseries = chart && readChart(chart);
    const accept = async (request, state, promise, paint) => {
      const scope = state === topState ? `${description}, ${sortLabel(context.ranking)}` : description;
      state.start(scope);
      if (state === summaryState) paintProgress();
      paintGeographyVisibility();
      try {
        const data = await promise;
        if (!request.isCurrent()) return;
        const region = state === summaryState ? stats : state === chartState ? chartHost : state === topState ? topCard : state === pointsState ? mapHost : donutHost;
        updateWithFocus(region, () => {
          if (!request.isCurrent()) return;
          paint(data); state.success(data, scope); paintGeographyVisibility();
          // The map can defer its paint while a bubble has focus. Publish
          // freshness only for the data actually displayed, even when empty.
          if (state === pointsState || state === countriesState) {
            geoReads.textContent = [
              countriesState.hasValue && geoReadLabel('Countries', countriesState.value),
              pointsState.hasValue && geoReadLabel('Map', pointsState.value),
            ].filter(Boolean).join(' · ');
            geoReads.hidden = !geoReads.textContent;
          }
        }, requests.signal);
      } catch (error) {
        if (!request.isCurrent() || isAbortError(error) || error.status === 401) return;
        state.failure(error, scope);
        if (!state.hasValue) {
          if (state === summaryState) stats.innerHTML = '';
          if (state === chartState) chartHost.innerHTML = '';
          if (state === topState) topTable.innerHTML = '<div class="card-pad">Top attackers unavailable.</div>';
        }
      } finally {
        if (request.isCurrent()) {
          if (state === summaryState) paintProgress();
          paintGeographyVisibility();
        }
      }
    };
    const tasks = [];
    if (summary) {
      // Servers predating the headline contract still need the plotted
      // points. Share the in-flight chart, or fetch it on a summary retry.
      const values = overview.then(async data => {
        if (!summary.isCurrent() || matchesHeadline(data, params)) return [data, data];
        const readings = await (timeseries || readChart(summary));
        if (readings.headline && !matchesHeadline(readings, params)) {
          throw new Error('Chart readings do not match this selection and range. Refresh to try again.');
        }
        return [data, readings];
      });
      tasks.push(accept(summary, summaryState, values, ([data, readings]) => paintStats(data, readings, context, params, summary.signal)));
    }
    if (chart) tasks.push(accept(chart, chartState, timeseries, data => {
      drilldown(data, context.range, params);
      updateWithFocus(legendHost, () => renderLegend(legendHost, data.series || [], data.grouped ? null :
        id => scopedHash('machines/' + id, null, context.range)), requests.signal);
      renderChart(chartHost, data, { label:'Sampled connection time (connection-seconds)',format:fmtDuration });
    }));
    const panel = (key, state, path, paint) => {
      if (!wanted.has(key)) return;
      const request = units[key].begin();
      const geography = key === 'map' || key === 'countries';
      const result = api(path, { signal: request.signal, includeHeaders: geography }).then(payload => {
        if (geography && !Array.isArray(payload?.data)) throw new Error('Invalid geography response.');
        return payload;
      });
      tasks.push(accept(request, state, result, paint));
    };
    panel('top', topState, '/attackers' + qs({...params,sort:context.ranking,order:'desc',page:1,per_page:TOP_ROWS,counts:0}), data => paintTop(data, context));
    const countryHref = country => attackerHash({ country }, context.linkMachines, context.range);
    panel('map', pointsState, '/geo/points' + qs(params), ({ data, headers }) => {
      renderMap(mapHost, data, countryHref);
      const truncated = headers.get('X-Geo-Places-Truncated') === 'true';
      const limit = truncated ? `<strong>Only the top ${esc(fmtNumber(data.length))} places by cumulative connections are shown.</strong> ` : '';
      mapNote.innerHTML = `${limit}Bubble size shows retained cumulative connections for IPs with measured growth in ${esc(description)}.`;
    });
    panel('countries', countriesState, '/geo/countries' + qs(params), ({ data }) => renderDonut(donutHost, data, countryHref));
    // Failed first loads replace skeletons, while prior successful payloads stay.
    await Promise.allSettled(tasks);
    if (requests.signal.aborted) return;
    if (summaryState.failed && !summaryState.hasValue) stats.innerHTML = '';
    if (chartState.failed && !chartState.hasValue) chartHost.innerHTML = '';
    paintGeographyVisibility();
  };

  onRefresh(() => load(), requests.signal);
  await load();
}
