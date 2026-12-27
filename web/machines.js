import { updateWithFocus } from './focus.js';
import { panelState } from './panel-state.js';
import { attackerHash, scopedHash } from './navigation.js';
import { latestRequests, isAbortError } from './requests.js';
import { activityNote, CUMULATIVE_NOTE, CONNECTION_TIME_NOTE } from './metric-notes.js';
import { beginRange, matchesHeadline, rangeLabel, seriesTotals, timeScope } from './time-range.js';
/* Machines page: registry table, add/edit/delete dialogs, and a per-machine drill-down. */

import {
  api, qs, esc, icon, toast, onRefresh, renderError, emptyState, openModal, confirmModal,
  fmtDuration, fmtNumber, fmtRelative, fmtDateTime, fmtBytes,
  loadMachines, currentMachines, machineListKnown, statusBadge, statusDot, navigate,
  STATUS_DOWN, ATTACKER_TRAPPED,
  MACHINE_PALETTE_SIZE,
} from './app.js';
import { chartWidth, renderChart, renderLegend } from './chart.js';
import { renderOpensComparison } from './opens-comparison.js';
import { bindRanking, initialRanking, rankedRows, rankingControls, responsiveAttackersTable, sortLabel } from './attackers.js';

const DEFAULT_PORT = 2112;
const DEFAULT_METRICS_PATH = '/metrics';
const DRILL_ROWS = 25;
const DRILL_COLUMNS = ['country', 'ip', 'location', 'trapped', 'connections', 'last_seen', 'status'];

const FIELD_HINTS = [
  { field: 'host', keywords: ['host', 'address', 'resolve', 'loopback', 'private', 'dns'] },
  { field: 'port', keywords: ['port'] },
  { field: 'metrics_path', keywords: ['path', 'metrics'] },
  { field: 'group_label', keywords: ['group', 'label'] },
  { field: 'colour', keywords: ['colour', 'color'] },
  { field: 'name', keywords: ['name'] },
];

function fieldForMessage(message) {
  const text = String(message || '').toLowerCase();
  const hit = FIELD_HINTS.find((hint) => hint.keywords.some((keyword) => text.includes(keyword)));
  return hit ? hit.field : null;
}

// One swatch per palette slot. Radios rather than buttons: a colour choice is
// exactly a single-selection group, so the arrow keys move through it and a
// screen reader announces it as a choice without any custom key handling.
function colourSwatches(current) {
  const chosen = current || '';
  return Array.from({ length: MACHINE_PALETTE_SIZE }, (unused, index) => {
    const slot = `s-${index + 1}`;
    return `
      <label class="swatch">
        <input type="radio" name="colour" value="${slot}" class="sr-only"
          ${chosen === slot ? 'checked' : ''} aria-label="Colour ${index + 1}">
        <span class="swatch-dot ${slot}" aria-hidden="true"></span>
      </label>`;
  }).join('');
}

function formMarkup(machine) {
  const value = (key, fallback = '') => esc(machine && machine[key] !== undefined && machine[key] !== null ? machine[key] : fallback);
  const enabled = !machine || machine.enabled !== false;
  return `
    <div class="form-grid">
      <div class="field span-2">
        <label for="mf-name">Name</label>
        <input class="input" id="mf-name" name="name" value="${value('name')}" required maxlength="64" autocomplete="off">
        <p class="field-error" data-error-for="name" hidden></p>
      </div>
      <div class="field span-2">
        <label for="mf-host">Host</label>
        <input class="input" id="mf-host" name="host" value="${value('host')}" required autocapitalize="none" spellcheck="false" autocomplete="off">
        <p class="field-hint">Hostname or IP of the machine running endlessh-go.</p>
        <p class="field-error" data-error-for="host" hidden></p>
      </div>
      <div class="field">
        <label for="mf-port">Port</label>
        <input class="input" id="mf-port" name="port" type="number" min="1" max="65535" value="${value('port', DEFAULT_PORT)}" required>
        <p class="field-error" data-error-for="port" hidden></p>
      </div>
      <div class="field">
        <label for="mf-path">Metrics path</label>
        <input class="input" id="mf-path" name="metrics_path" value="${value('metrics_path', DEFAULT_METRICS_PATH)}" required autocapitalize="none" spellcheck="false">
        <p class="field-error" data-error-for="metrics_path" hidden></p>
      </div>
      <div class="field span-2">
        <label for="mf-group">Group label</label>
        <input class="input" id="mf-group" name="group_label" value="${value('group_label')}" autocomplete="off">
        <p class="field-error" data-error-for="group_label" hidden></p>
      </div>
      <div class="field span-2">
        <span class="field-label" id="mf-colour-label">Colour</span>
        <div class="swatches" role="radiogroup" aria-labelledby="mf-colour-label" id="mf-colour">
          ${colourSwatches(value('colour'))}
        </div>
        <p class="field-hint">${machine ? 'Used on this machine\u2019s card, its sparkline and its line on the chart.'
          : 'Leave it and an unused colour is chosen for you.'}</p>
        <p class="field-error" data-error-for="colour" hidden></p>
      </div>
      <div class="field span-2">
        <label class="switch"><input type="checkbox" id="mf-enabled" ${enabled ? 'checked' : ''}> Scrape this machine</label>
      </div>
    </div>
    <p class="probe-result" data-probe-result role="status" aria-live="polite" hidden></p>
    <p class="form-error" data-form-error hidden></p>`;
}

function readForm(form) {
  return {
    name: form.querySelector('#mf-name').value.trim(),
    host: form.querySelector('#mf-host').value.trim(),
    port: Number(form.querySelector('#mf-port').value),
    metrics_path: form.querySelector('#mf-path').value.trim(),
    group_label: form.querySelector('#mf-group').value.trim(),
    enabled: form.querySelector('#mf-enabled').checked,
    // Empty when nothing is picked, which the server reads as "choose one for
    // me" and fills with a slot no other machine is using.
    colour: form.querySelector('input[name="colour"]:checked')?.value || '',
  };
}

function clearErrors(form) {
  form.querySelectorAll('[data-error-for]').forEach((node) => {
    node.hidden = true;
    node.textContent = '';
  });
  // Wherever it was set, not only on .input: the colour field marks its
  // radiogroup instead, and a flag left behind would tell a screen reader the
  // field is still wrong after it has been fixed.
  form.querySelectorAll('[aria-invalid]').forEach((node) => node.removeAttribute('aria-invalid'));
  const box = form.querySelector('[data-form-error]');
  box.hidden = true;
  box.textContent = '';
}

function showApiError(form, message) {
  const field = fieldForMessage(message);
  const target = field ? form.querySelector(`[data-error-for="${field}"]`) : null;
  if (target) {
    target.textContent = message;
    target.hidden = false;
    markInvalid(target.closest('.field'));
    return;
  }
  const box = form.querySelector('[data-form-error]');
  box.textContent = message;
  box.hidden = false;
}

// markInvalid flags the control a message belongs to and puts the cursor on it.
// Most fields hold a single .input. The colour field holds a radiogroup, where
// the invalid state belongs to the group rather than to any one swatch, and the
// cursor belongs on the colour that is currently chosen — reaching for .input
// there found nothing and threw, so a rejected colour closed nothing and said
// nothing.
function markInvalid(field) {
  if (!field) return;

  const input = field.querySelector('.input');
  if (input) {
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    return;
  }

  const group = field.querySelector('[role="radiogroup"]');
  if (group) group.setAttribute('aria-invalid', 'true');
  const chosen = field.querySelector('input[type="radio"]:checked')
    || field.querySelector('input[type="radio"]');
  if (chosen) chosen.focus();
}

const endpointHint = `Check the Prometheus metrics port (usually ${DEFAULT_PORT}) and path (usually ${DEFAULT_METRICS_PATH}).`;

function probeAdvice(probe, families) {
  if (!families.length) return endpointHint;
  if (probe.clients === 0) return 'No per-IP samples yet. Client details can appear after traffic.';
  const has = name => families.some(family => family.name === name);
  if (!families.some(family => family.name.endsWith('_total'))) {
    return 'Only per-IP counters appeared. Machine totals need aggregate counters.';
  }
  if (!has('endlessh_client_open_count_total')) return 'Machine connection opens are missing from this reading.';
  if (!has('endlessh_trapped_time_seconds_total')) return 'The connection time chart needs the aggregate time counter.';
  return probe.endlessh_evidence === 'partial' ? 'Missing counters can appear after traffic or a disconnect.' : '';
}

// A one-off test never advances the scheduled collector's milestones.
async function testConnection(form, button) {
  const result = form.querySelector('[data-probe-result]');
  const label = button.textContent;
  clearErrors(form);
  button.textContent = 'Testing…';
  result.hidden = false;
  result.className = 'probe-result';
  result.textContent = 'Contacting the host…';

  try {
    const probe = await api('/machines/test', { method: 'POST', body: readForm(form) });
    if (result.hidden) return;
    const positive = probe.endlessh_evidence === 'compatible';
    result.className = `probe-result ${positive ? 'ok' : 'inconclusive'}`;
    const families = probe.metric_families || [];
    const details = families.map(({name, type, samples}) => `${name} (${type}, ${samples} sample${samples === 1 ? '' : 's'})`);
    result.textContent = [probe.message, probeAdvice(probe, families),
      'This test saves no history. Scheduled scrapes establish the baseline.', ...details].filter(Boolean).join('\n');
  } catch (error) {
    if (error.status === 401 || result.hidden) return;
    result.className = 'probe-result bad';
    result.textContent = error.message;
  } finally {
    button.textContent = label;
  }
}

function machineDialog(machine, onDone) {
  const editing = Boolean(machine);
  const dialog = openModal({
    title: editing ? `Edit ${machine.name}` : 'Add machine',
    content: formMarkup(machine),
    submitLabel: editing ? 'Save changes' : 'Add machine',
    secondary: { label: 'Test connection', onClick: testConnection },
    onSubmit: async (form) => {
      clearErrors(form);
      const body = readForm(form);
      try {
        const saved = editing
          ? await api(`/machines/${machine.id}`, { method: 'PUT', body })
          : await api('/machines', { method: 'POST', body });
        toast(editing ? `${saved.name} updated.` : `${saved.name} added.`, 'success');
        onDone(saved);
        return true;
      } catch (error) {
        if (error.status === 401) return true;
        showApiError(form, error.message);
        return false;
      }
    },
  });
  // The test button stays disabled until the request settles. An edit also
  // invalidates any result still in flight for the previous target.
  const result = dialog.querySelector('[data-probe-result]');
  for (const input of dialog.querySelectorAll('#mf-host, #mf-port, #mf-path')) {
    input.addEventListener('input', () => { result.hidden = true; result.textContent = ''; });
  }
}

/* ---------------- list ---------------- */

function collectionStatus(machine) {
  const { collection, last_ok_at: observed } = machine;
  if (machine.enabled === false) return ['Scraping is disabled', 'Enable scraping in Edit to collect new readings.'];
  if (machine.consecutive_failures > 0 || machine.status === STATUS_DOWN) {
    return ['Latest scrape failed', 'Review the error and check the endpoint in Edit.'];
  }
  if (machine.status === 'stale') return ['Last observation is stale', 'Check collection before interpreting a quiet chart.'];
  if (!observed) return machine.last_scrape_at
    ? ['Scrape attempted', 'No successful observation yet.']
    : ['Saved', 'Waiting for the first scheduled scrape.'];
  if (typeof collection?.sampled !== 'boolean' || typeof collection.measured_growth !== 'boolean') {
    return ['Collection progress unavailable', 'Last scrape succeeded.'];
  }
  if (!collection.sampled) return ['No supported counters', 'No counter samples match the last successful scrape. A fresh exporter can be empty. ' + endpointHint];
  if (collection.measured_growth) return ['Growth recorded', 'A later scrape measured a positive counter change. This can be outside the chart range.'];
  return ['No measured growth', 'A baseline without later growth is normal. Only changes between readings count.'];
}

function collectionProgress(machine, current, heading = machine.name) {
  const { collection, last_ok_at: observed } = machine;
  const [title, note] = current ? collectionStatus(machine) : ['Status unavailable', 'Retry the machine list to update collection progress.'];
  const steps = [
    ['Saved', true],
    ['Scrape attempted', machine.last_scrape_at || observed || machine.consecutive_failures > 0],
    ['Successful observation', observed],
    ['Baseline stored', collection?.baseline],
    ['Measured growth', collection?.measured_growth],
  ];
  const progress = steps.map(([label, done], i) => {
    const unknown = !done && (!current || (i >= 3 && observed && done == null));
    const state = done ? 'complete' : unknown ? 'unknown' : 'pending';
    return `<li class="${state}"><span aria-hidden="true">${done ? icon('check', 13) : i + 1}</span>${label}<span class="sr-only"> · ${state}</span></li>`;
  }).join('');
  const imported = collection?.undated_ips ? ' Some imported or legacy IP totals have an unknown activity time.' : '';
  return `<section class="card collection-progress" aria-label="Collection progress">
    <h2 class="card-title">${esc(heading)} · ${esc(title)}</h2>
    <ol>${progress}</ol>
    <p>${esc(note + imported)}</p>
  </section>`;
}

function recentCount(machine) {
  return machine.trapped_now == null ? '—' : fmtNumber(machine.trapped_now);
}

function machineRow(machine) {
  const failing = machine.status === STATUS_DOWN || machine.consecutive_failures > 0;
  return `
    <tr>
      <td class="strong">
        <a href="${esc(scopedHash('machines/' + machine.id))}">${esc(machine.name)}</a>
        <div class="health-meta">${esc(collectionStatus(machine)[0])}</div>
        ${failing && machine.last_error ? `<div class="health-meta bad">${esc(machine.last_error)}</div>` : ''}
      </td>
      <td class="mono">${esc(machine.host)}:${esc(machine.port)}</td>
      <td class="mono">${esc(machine.metrics_path)}</td>
      <td>${esc(machine.group_label || '')}</td>
      <td>${statusDot(machine.status)} ${statusBadge(machine.status)}</td>
      <td class="mono num"><a href="${esc(attackerHash({ status: ATTACKER_TRAPPED }, String(machine.id)))}"
        aria-label="${esc(machine.name)} · ${esc(recentCount(machine))} recently active IPs">${esc(recentCount(machine))}</a></td>
      <td><span title="${esc(fmtDateTime(machine.last_scrape_at))}">${esc(fmtRelative(machine.last_scrape_at))}</span></td>
      <td><span title="${esc(fmtDateTime(machine.last_ok_at))}">${esc(fmtRelative(machine.last_ok_at))}</span></td>
      <td>
        <span class="row-actions">
          <button type="button" class="row-btn" data-edit="${machine.id}" aria-label="Edit ${esc(machine.name)}">${icon('pencil', 15)}</button>
          <button type="button" class="row-btn danger" data-delete="${machine.id}" aria-label="Delete ${esc(machine.name)}">${icon('trash', 15)}</button>
        </span>
      </td>
    </tr>`;
}

async function renderList(mount, routeSignal) {
  const requests = latestRequests(routeSignal);
  mount.innerHTML = `
    <div class="page-head">
      <h1 class="page-title">Machines</h1>
      <button type="button" class="btn btn-primary" id="add-machine">${icon('plus', 16)} Add machine</button>
    </div>
    <div id="machine-progress" role="status" hidden></div>
    <div class="card" id="machines-card">
      <div class="card-pad"><div class="skeleton w60"></div></div>
    </div>`;

  const card = mount.querySelector('#machines-card');
  const progress = mount.querySelector('#machine-progress');
  let savedId, pendingSave, lastProgress;
  const showProgress = (machine, current) => {
    progress.hidden = !machine;
    const html = machine ? collectionProgress(machine, current) : '';
    if (lastProgress === html) return;
    progress.innerHTML = html;
    lastProgress = html;
  };

  // Paint identity immediately and reuse the sidebar's later activity read.
  const load = async () => {
    try {
      if (requests.signal.aborted) return;
      updateWithFocus(card, () => paint(currentMachines()), requests.signal);
    } catch (error) {
      if (error.status === 401) return;
      renderError(card, error, load);
    }
  };

  // reload is for the paths that have just changed the list themselves: adding,
  // editing and deleting cannot wait for the next tick to show their own work.
  const reload = async saved => {
    if (saved && !requests.signal.aborted) {
      savedId = saved.id;
      pendingSave = saved;
      showProgress(saved, true);
      if (!currentMachines().length) card.hidden = true;
    }
    try {
      await loadMachines();
    } catch (error) {
      if (!requests.signal.aborted && !isAbortError(error) && error.status !== 401) toast(error.message, 'error');
    }
    if (requests.signal.aborted) return;
    await load();
  };

  const paint = (machines) => {
    const known = machineListKnown();
    if (known) pendingSave = null;
    const selected = pendingSave || machines.find(m => m.id === savedId) || (machines.length === 1 ? machines[0] : null);
    showProgress(selected, known);
    card.hidden = !machines.length && Boolean(pendingSave);
    if (!machines.length) {
      if (!known) {
        card.innerHTML = '<p class="card-pad">Machine list unavailable. Retry the machine list in the sidebar.</p>';
        return;
      }
      card.innerHTML = emptyState({
        title: 'No machines registered yet',
        text: 'Add the first endlessh-go machine you want to watch. You need its host, the port its Prometheus metrics listen on, and the metrics path.',
        actionLabel: 'Add your first machine',
      });
      card.querySelector('[data-empty-action]').addEventListener('click', () => machineDialog(null, reload));
      return;
    }

    card.innerHTML = `
      <div class="table-wrap">
        <table class="tbl">
          <thead><tr>
            <th scope="col">Machine</th>
            <th scope="col">Host</th>
            <th scope="col">Metrics path</th>
            <th scope="col">Group</th>
            <th scope="col">Status</th>
            <th scope="col" class="num">Recently active IPs</th>
            <th scope="col">Last attempt</th>
            <th scope="col">Last successful scrape</th>
            <th scope="col"><span class="sr-only">Actions</span></th>
          </tr></thead>
          <tbody>${machines.map(machineRow).join('')}</tbody>
        </table>
      </div>`;

    card.querySelectorAll('[data-edit]').forEach((button) => {
      button.addEventListener('click', () => {
        const machine = machines.find((entry) => entry.id === Number(button.dataset.edit));
        machineDialog(machine, reload);
      });
    });

    card.querySelectorAll('[data-delete]').forEach((button) => {
      button.addEventListener('click', async () => {
        const machine = machines.find((entry) => entry.id === Number(button.dataset.delete));
        const ok = await confirmModal({
          title: `Delete ${machine.name}?`,
          message: `<p>The dashboard stops scraping <strong>${esc(machine.name)}</strong> and its stored history is removed. Attackers seen only on this machine disappear from the tables.</p><p>This cannot be undone.</p>`,
          confirmLabel: 'Delete machine',
        });
        if (!ok) return;
        try {
          await api(`/machines/${machine.id}`, { method: 'DELETE' });
          toast(`${machine.name} deleted.`, 'success');
          reload();
        } catch (error) {
          if (error.status !== 401) toast(error.message, 'error');
        }
      });
    });
  };

  mount.querySelector('#add-machine').addEventListener('click', () => machineDialog(null, reload));
  document.addEventListener('machine-activity', load, { signal: requests.signal });
  onRefresh(load, requests.signal);
  await load();
}

/* ---------------- drill-down ---------------- */

const portLabel = value => value === 'unknown' ? 'Unlabelled' : value;
const portScope = port => port ? `Port ${portLabel(port)}` : 'All ports';

function paintMachineHealth(host, machine) {
  host.innerHTML = `
    <div class="page-head">
      <h1 class="page-title">${statusDot(machine.status)} ${esc(machine.name)}</h1>
      ${statusBadge(machine.status)}
      <span class="page-sub mono">${esc(machine.host)}:${esc(machine.port)}${esc(machine.metrics_path)}</span>
    </div>
    ${machine.target_changed_at ? `<p class="page-sub">Endpoint changed ${esc(fmtDateTime(machine.target_changed_at))}. New readings establish a fresh baseline. Earlier history is preserved.</p>` : ''}
    ${machine.last_error ? `<div class="alert" role="status">${icon('alert', 18)}<span>${esc(machine.last_error)}</span></div>` : ''}
    ${collectionProgress(machine, machineListKnown(), 'Collection progress')}
    <details class="metric-help"${host.querySelector('details.metric-help')?.open ? ' open' : ''}>
      <summary data-focus-key="activity-help">How recent activity is measured</summary>
      <p>${esc(activityNote(machine.activity_threshold_seconds))} Dates use UTC.</p>
    </details>
    <div class="grid-stats">
      <a class="card stat" href="${esc(attackerHash({ status: ATTACKER_TRAPPED }, String(machine.id)))}"><span class="stat-label">Recently active IPs (all ports)</span><span class="stat-value amber">${esc(recentCount(machine))}</span><span class="stat-delta neutral">${machine.trapped_now == null ? 'Activity unavailable' : 'positive sampled growth'}</span></a>
      <div class="card stat"><span class="stat-label">Last scrape</span><span class="stat-value">${esc(fmtRelative(machine.last_scrape_at))}</span><span class="stat-delta neutral">${esc(fmtDateTime(machine.last_scrape_at))}</span></div>
      <div class="card stat"><span class="stat-label">Last success</span><span class="stat-value">${esc(fmtRelative(machine.last_ok_at))}</span><span class="stat-delta neutral">${esc(fmtNumber(machine.consecutive_failures))} failures in a row</span></div>
      <div class="card stat"><span class="stat-label">Group</span><span class="stat-value">${esc(machine.group_label || '—')}</span><span class="stat-delta neutral">${machine.enabled ? 'Scraping enabled' : 'Scraping disabled'}</span></div>
    </div>`;
}

function paintPortTable(host, ports) {
  const portRows = ports.rows;
  const fields = [
    ['Connection opens', row => fmtNumber(row.opens)],
    ['Connection closes', row => fmtNumber(row.closes)],
    ['Sampled time', row => fmtDuration(row.trapped_seconds)],
    ['Bytes sent', row => fmtBytes(row.bytes_sent)],
    ['Observed time', row => `${fmtDuration(row.observed_seconds)} · ${fmtNumber(row.samples)} samples`],
  ];
  host.innerHTML = `
      <div class="filters-note card-pad">
        ${ports.collection_started_at ? `Port collection began ${esc(fmtDateTime(ports.collection_started_at))}.` : 'No per-port samples collected yet.'}
        Recorded window subtotals may have gaps.
        <details class="metric-help"${host.querySelector('details.metric-help')?.open ? ' open' : ''}>
          <summary data-focus-key="port-help">How to read port totals</summary>
          <p>Older merged history cannot be split into ports. Missing samples, resets and gaps are not confirmed zeroes. History includes retained endpoint generations.</p>
        </details>
      </div>
      ${portRows.length ? `<div class="table-wrap">
        <table class="tbl" role="table">
          <caption class="sr-only">Recorded per-port window subtotals</caption>
          <thead role="rowgroup"><tr role="row"><th scope="col">Port</th>${fields.map(([label]) => `<th scope="col">${label}</th>`).join('')}</tr></thead>
          <tbody role="rowgroup">${portRows.map(row => `<tr role="row">
            <th scope="row" role="rowheader"><span aria-hidden="true">Port </span>${esc(portLabel(row.port))}</th>
            ${fields.map(([label, value]) => `<td role="cell"><span aria-hidden="true">${label}</span>${esc(value(row))}</td>`).join('')}
          </tr>`).join('')}</tbody>
        </table>
      </div>` : '<p class="empty-text">Per-port data unavailable for this range.</p>'}`;
}

async function renderDetail(mount, id, routeSignal, selectedPort, ranking) {
  const requests = latestRequests(routeSignal);
  let range;
  let machine;
  mount.innerHTML = `
    <div class="page-head">
      <a href="#/machines" class="btn btn-ghost btn-sm">${icon('chevronLeft', 14)} All machines</a>
    </div>
    <div class="view" id="md-health"></div>
    <div class="card card-pad">
      <div class="card-head flush">
        <h2 class="card-title">Sampled connection time</h2>
        <div class="card-actions">
          <label class="field-label" for="md-port">Port</label>
          <select id="md-port" class="select select-inline" aria-label="Tarpit port"></select>
        </div>
        <div class="legend" id="md-legend"></div>
      </div>
      <div id="md-chart-state"></div>
      <div class="grid-stats grid-stats-3" id="md-port-totals" aria-label="Recorded window subtotals"></div>
      <p class="filters-note" id="md-unavailable" role="status" hidden></p>
      <div id="md-chart"></div>
    </div>
    <div class="card" id="md-ports">
      <div class="card-head">
        <h2 class="card-title">Recorded traffic (all ports)</h2>
        <div id="md-ports-state"></div>
      </div>
      <div id="md-port-table"></div>
    </div>
    <div class="card">
      <div class="card-head">
        <h2 class="card-title">Cumulative IP rows on this machine (all ports)</h2>
        ${rankingControls}
        <a id="md-view-all" hidden></a>
        <div id="md-attackers-state"></div>
      </div>
      <div class="filters-note card-pad">
        <span id="md-ranking-note"></span> * Includes undated history.
        <details class="metric-help">
          <summary>How to read cumulative totals</summary>
          <p>${esc(CUMULATIVE_NOTE)} ${esc(CONNECTION_TIME_NOTE)}</p>
        </details>
      </div>
      <div id="md-table"></div>
    </div>`;

  const health = mount.querySelector('#md-health');
  const portSelect = mount.querySelector('#md-port');
  const chart = mount.querySelector('#md-chart');
  const totals = mount.querySelector('#md-port-totals');
  const portTable = mount.querySelector('#md-port-table');
  const table = mount.querySelector('#md-table');
  const paintTable = responsiveAttackersTable(requests.signal);
  const viewAll = mount.querySelector('#md-view-all');
  const rememberDetail = () => history.replaceState(history.state, '', scopedHash('machines/' + id, null, timeScope(), selectedPort, ranking));
  const syncRanking = bindRanking(mount, sort => {
    if (sort === ranking) return;
    ranking = sort;
    syncRanking(sort);
    rememberDetail();
    loadAttackers();
  });
  syncRanking(ranking);

  // A port list can finish after a selection change. Always keep the current
  // value, including a URL selection absent from the new range.
  const paintOptions = rows => {
    const options = new Set(rows.map(row => row.port));
    if (selectedPort) options.add(selectedPort);
    portSelect.innerHTML = '<option value="">All ports</option>' +
      [...options].map(port => `<option value="${esc(port)}">${esc(portLabel(port))}</option>`).join('');
    portSelect.value = selectedPort;
  };
  paintOptions([]);

  const paintChart = (timeseries, params, time, signal) => {
    const { port } = params;
    // Availability belongs to this response, independent of the ports table.
    const available = !port || timeseries.series.some(entry => entry.points.some(point => point.available));
    const values = timeseries.headline || seriesTotals(timeseries);
    renderChart(chart, timeseries, {
      label: `Sampled connection time (connection-seconds) on ${machine.name}, ${portScope(port)}`, format: fmtDuration,
    });
    renderLegend(mount.querySelector('#md-legend'), timeseries.series);
    const unavailable = mount.querySelector('#md-unavailable');
    unavailable.hidden = available;
    unavailable.textContent = available ? '' : `No observations recorded for ${portScope(port)} in this range.`;
    updateWithFocus(totals, () => {
      totals.innerHTML = `
        <div class="card stat"><span class="stat-label">${esc(portScope(port))} · connection opens</span><span class="stat-value">${available ? esc(fmtNumber(values.opens)) : 'Unavailable'}</span>
          <div class="opens-comparison" id="md-opens-comparison"></div></div>
        <div class="card stat"><span class="stat-label">Sampled connection time</span><span class="stat-value">${available ? esc(fmtDuration(values.trapped_seconds)) : 'Unavailable'}</span></div>
        <div class="card stat"><span class="stat-label">Bytes sent</span><span class="stat-value">${available ? esc(fmtBytes(values.bytes_sent)) : 'Unavailable'}</span></div>`;
      renderOpensComparison(totals.querySelector('#md-opens-comparison'), timeseries, params, signal);
    }, signal);
  };

  // Each loader owns its request generation and last successful scope. Use
  // the same cutoff for retries and port changes until the next full load.
  function panel(key, region, path, paint) {
    const unit = latestRequests(requests.signal);
    const state = panelState(mount.querySelector(`#md-${key}-state`), key, load);
    async function load() {
      const request = unit.begin();
      if (!request.isCurrent()) return;
      const params = { machines: String(id), ...range };
      if (key === 'chart') params.port = selectedPort;
      if (key === 'attackers') params.sort = ranking;
      const time = timeScope();
      const scope = `${rangeLabel(time)}, ${portScope(params.port)}` + (params.sort ? `, ${sortLabel(params.sort)}` : '');
      state.start(scope);
      try {
        const data = await api(path(params), { signal: request.signal });
        if (!request.isCurrent()) return;
        if (!Array.isArray(key === 'chart' ? data?.series : data?.rows)) throw new Error(`Invalid ${key} response.`);
        if (key === 'chart' && data.headline && !matchesHeadline(data, params)) {
          throw new Error('Chart readings do not match this machine, port and range. Refresh to try again.');
        }
        updateWithFocus(region, () => {
          if (!request.isCurrent()) return;
          paint(data, params, time, request.signal);
          state.success(data, scope);
        }, requests.signal);
      } catch (error) {
        if (request.isCurrent() && !isAbortError(error) && error.status !== 401) state.failure(error, scope);
      }
    }
    return load;
  }

  const loadChart = panel('chart', chart, params => '/timeseries' + qs({ ...params, chart_width: chartWidth(chart) }), paintChart);
  const loadPorts = panel('ports', portTable, params => '/ports' + qs(params), data => {
    paintPortTable(portTable, data);
    paintOptions(data.rows);
  });
  const loadAttackers = panel('attackers', table,
    params => '/attackers' + qs({ ...params, order: 'desc', page: 1, per_page: DRILL_ROWS }),
    (data, params, time) => {
      const options = rankedRows(params.sort, DRILL_COLUMNS);
      paintTable(table, data.rows, { ...options, linkMachines: params.machines, range: time });
      mount.querySelector('#md-ranking-note').textContent = `Sorted by ${sortLabel(params.sort)}.`;
      viewAll.href = attackerHash(options, String(id), time);
      viewAll.textContent = `View all ${fmtNumber(data.total)} rows`;
      viewAll.hidden = false;
    });

  // A late activity response must not restart port, chart or IP requests.
  document.addEventListener('machine-activity', () => {
    const updated = currentMachines().find(entry => entry.id === id);
    if (updated) updateWithFocus(health, () => paintMachineHealth(health, updated), requests.signal);
  }, { signal: requests.signal });
  const refresh = async () => {
    if (requests.signal.aborted) return;
    machine = currentMachines().find(entry => entry.id === id);
    if (!machine) {
      // Stop pending and deferred paints before removing the panels.
      requests.dispose();
      const known = machineListKnown();
      mount.innerHTML = `<div class="card">${emptyState({
        title: known ? 'Machine not found' : 'Machine list unavailable',
        text: known ? 'It may have been deleted from another session.' : 'Retry the machine list in the sidebar.',
        actionLabel: 'Back to machines',
      })}</div>`;
      mount.querySelector('[data-empty-action]').addEventListener('click', () => navigate('#/machines'));
      const stop = onRefresh(() => {
        if (machineListKnown() === known && !currentMachines().some(entry => entry.id === id)) return;
        stop();
        return renderDetail(mount, id, routeSignal, selectedPort, ranking);
      }, routeSignal);
      return;
    }
    updateWithFocus(health, () => paintMachineHealth(health, machine), requests.signal);
    range = beginRange();
    await Promise.allSettled([loadChart(), loadAttackers(), loadPorts()]);
  };

  portSelect.addEventListener('change', () => {
    selectedPort = portSelect.value;
    rememberDetail();
    loadChart();
  });
  onRefresh(refresh, requests.signal);
  await refresh();
}

export async function render(mount, param, routeSignal, query) {
  const id = Number(param);
  if (Number.isFinite(id) && param) await renderDetail(mount, id, routeSignal, query?.get('port') || '', initialRanking(query));
  else await renderList(mount, routeSignal);
}
