import { CONNECTION_TIME_NOTE } from './metric-notes.js';
import { rangeNote } from './time-range.js';
import { afterPress, focusHeading } from './focus.js';
/* Hand-rolled stacked-area chart for the /api/timeseries payload. No dependencies. */

import { esc, fmtDuration, machineColour } from './app.js';

const VIEW_W = 1000;
const VIEW_H = 220;
const GRID_LINES = [0.25, 0.5, 0.75];
const OPACITY_STEPS = 6;
const AXIS_LABELS = 5;
const NICE_STEPS = [1, 2, 2.5, 5, 10];
const SHORT_SPAN_MS = 36 * 3600 * 1000;

// A machine keeps the same colour whichever machines are shown; machineColour
// owns that. index is only the fallback for a machine whose colour is not known
// here yet.
function seriesClass(entry, index) {
  return machineColour(entry.machine_id, index);
}

// Measure once per request, including refreshes after a resize.
export function chartWidth(host) {
  return Math.min(8192, host.clientWidth || 320);
}

function displayNote(data) {
  const seconds = data?.bucket_seconds;
  const grouped = data?.grouped ? `Combined total for ${data.machine_count} machines. ` : '';
  if (!(seconds > data?.source_bucket_seconds)) return grouped;
  const width = seconds % 86400 === 0 ? `${seconds / 86400}-day`
    : seconds % 3600 === 0 ? `${seconds / 3600}-hour` : `${seconds / 60}-minute`;
  return grouped + `${width} display buckets. `;
}

const legends = new WeakMap();
export function renderLegend(host, series, machineHref) {
  const html = series.map((entry, index) => `
    <span class="legend-item">
      <span class="legend-swatch ${esc(seriesClass(entry, index))}"></span>
      ${machineHref ? `<a href="${esc(machineHref(entry.machine_id))}">${esc(entry.machine_name)}</a>`
        : `<span>${esc(entry.machine_name)}</span>`}
    </span>`).join('');
  if (legends.get(host) === html) return;
  host.innerHTML = html;
  legends.set(host, html);
}

function niceMax(value) {
  if (!(value > 0)) return 1;
  const exponent = Math.pow(10, Math.floor(Math.log10(value)));
  const mantissa = value / exponent;
  const step = NICE_STEPS.find((candidate) => mantissa <= candidate) || 10;
  return step * exponent;
}

function areaPath(values, max) {
  const count = values.length;
  const stepX = count > 1 ? VIEW_W / (count - 1) : VIEW_W;
  const toY = (value) => VIEW_H - (Math.max(0, value) / max) * VIEW_H;

  let path = `M0,${toY(values[0]).toFixed(2)}`;
  for (let i = 1; i < count; i += 1) {
    const x0 = (i - 1) * stepX;
    const x1 = i * stepX;
    const control = stepX / 3;
    path += ` C${(x0 + control).toFixed(2)},${toY(values[i - 1]).toFixed(2)} ${(x1 - control).toFixed(2)},${toY(values[i]).toFixed(2)} ${x1.toFixed(2)},${toY(values[i]).toFixed(2)}`;
  }
  return `${path} L${VIEW_W},${VIEW_H} L0,${VIEW_H} Z`;
}

function timeFormatter(fromMs, toMs) {
  const short = toMs - fromMs <= SHORT_SPAN_MS;
  const options = short
    ? { hour: '2-digit', minute: '2-digit' }
    : { month: 'short', day: 'numeric' };
  const formatter = new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' });
  return (date) => formatter.format(date);
}

function fullTimeFormatter() {
  return new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
  });
}

function coverageDescription(point) {
  const status = point?.coverage;
  let text = status === 'complete' ? 'Observed at expected cadence'
    : status === 'incomplete' ? 'Incomplete observation coverage' : 'Observation coverage unknown';
  if (point?.uncertain_from && point?.uncertain_to) text += `; recovered delta timing uncertain: ${point.uncertain_from} → ${point.uncertain_to} (UTC)`;
  return text;
}

const COVERAGE_NOTE = 'Shading marks incomplete or unknown observations or uncertain recovery timing on any selected machine. Recovered growth stays in the bucket where it was collected, even if it spans earlier buckets.';

// API responses are immutable. Compare only fields that affect the plotted
// metric and accessible values. Other totals update independently of the plot.
const charts = new WeakMap();

function sameSample(a, b, metric) {
  return a?.[metric] === b?.[metric] && a?.coverage === b?.coverage &&
    a?.available === b?.available && a?.uncertain_from === b?.uncertain_from &&
    a?.uncertain_to === b?.uncertain_to;
}

function sameChart(previous, current) {
  return previous.metric === current.metric && previous.format === current.format &&
    previous.label === current.label && previous.note === current.note && previous.from === current.from && previous.to === current.to &&
    previous.series.length === current.series.length && current.series.every((entry, s) => {
      const old = previous.series[s];
      return previous.colours[s] === current.colours[s] && old.machine_id === entry.machine_id &&
        old.machine_name === entry.machine_name && old.points.length === entry.points.length &&
        entry.points.every((point, i) => {
          const before = old.points[i];
          return sameSample(before, point, current.metric) &&
            (s !== 0 || (point.t === before.t && point.to === before.to && point.partial === before.partial));
        });
    });
}

export function renderChart(host, data, options = {}) {
  const metric = options.metric || 'trapped_seconds';
  const format = options.format || fmtDuration;
  const label = options.label || 'Sampled connection time (connection-seconds)';

  const series = (data && Array.isArray(data.series) ? data.series : []).filter(
    (entry) => Array.isArray(entry.points) && entry.points.length,
  );

  const previous = charts.get(host);
  const colours = series.map(seriesClass);
  const note = displayNote(data);
  const current = { series, colours, metric, label, format, note, from:data?.from, to:data?.to };
  if (previous && sameChart(previous, current)) return;
  const helpText = rangeNote(data) + (metric === 'trapped_seconds' ? ' ' + CONNECTION_TIME_NOTE : '');
  const help = `
    <details class="metric-help"${host.querySelector('.metric-help')?.open ? ' open' : ''}>
      <summary data-focus-key="chart-help">How to read this chart</summary>
      <p>${esc(helpText)}</p>
      <p>${esc(COVERAGE_NOTE)}</p>
    </details>`;
  if (!series.length) {
    previous?.dispose?.();
    host.innerHTML = `<p class="empty-text chart-empty">No data for this range yet.</p>${help}`;
    charts.set(host, current);
    return;
  }

  const points = series[0].points;
  const count = points.length;
  const times = points.map((point) => new Date(point.t));
  const fromMs = new Date(data.from || points[0].t).getTime();
  const toMs = new Date(data.to || points[count - 1].to || points[count - 1].t).getTime();

  const values = series.map((entry) => entry.points.map((point) => Number(point[metric]) || 0));
  const cumulative = [];
  for (let s = 0; s < series.length; s += 1) {
    const previous = cumulative[s - 1];
    cumulative[s] = values[s].map((value, i) => value + (previous ? previous[i] : 0));
  }

  const total = cumulative[cumulative.length - 1];
  const max = niceMax(Math.max(...total));

  const uncertainBins = points.map((_, i) => series.some(entry => entry.points[i]?.coverage !== 'complete' || entry.points[i]?.uncertain_from));
  const shading = uncertainBins.map((uncertain, i) => uncertain ? `<rect class="coverage-gap" x="${(i * VIEW_W / count).toFixed(2)}" y="0" width="${(VIEW_W / count + 0.1).toFixed(2)}" height="${VIEW_H}"></rect>` : '').join('');
  const areaClass = s => `area ${colours[s]} o-${Math.min(s, OPACITY_STEPS - 1)}`;
  const areas = () => cumulative.map((layer, s) =>
    `<path class="${esc(areaClass(s))}" d="${areaPath(layer, max)}"></path>`).reverse().join('');

  const grid = GRID_LINES.map((fraction) => {
    const y = (VIEW_H * fraction).toFixed(0);
    return `<line class="grid-line" x1="0" y1="${y}" x2="${VIEW_W}" y2="${y}" stroke-width="1" vector-effect="non-scaling-stroke"></line>`;
  }).join('');

  const formatAxis = timeFormatter(fromMs, toMs);
  const formatFull = fullTimeFormatter();
  const axisIndexes = [];
  for (let i = 0; i < AXIS_LABELS; i += 1) {
    axisIndexes.push(Math.round((count - 1) * (i / (AXIS_LABELS - 1))));
  }
  const axis = [...new Set(axisIndexes)].map((index) => {
    const text = formatAxis(times[index]);
    return `<span>${esc(text)}</span>`;
  }).join('');

  const interval = (index) => {
    const end = points[index].to || points[index + 1]?.t || data.to;
    return `${formatFull.format(times[index])}${end ? ' → ' + formatFull.format(new Date(end)) : ''} UTC${points[index].partial ? ' (partial bucket)' : ''}`;
  };
  const subtotal = (index) => series.every(entry => entry.points[index]?.available === false) ? 'Unavailable'
    : uncertainBins[index] && total[index] === 0 ? '— (recorded 0)' : format(total[index]);
  const valueText = index => `${interval(index)}, recorded subtotal ${subtotal(index)}`;
  const bucketLabel = `${label} bucket${data.grouped ? ', combined for ' + data.machine_count + ' machines' : ''}`;
  const describedTitle = `${label}${data.grouped ? '' : ', stacked per machine'}. ${note}${rangeNote(data)} ${COVERAGE_NOTE}`;

  const cell = (s, i) => {
    const point = series[s].points[i];
    return `${point?.available === false ? 'Unavailable' : format(values[s][i]) + ' recorded'}; ${coverageDescription(point)}`;
  };
  const headings = () => `<tr><th scope="col">Time</th>${series.map((entry) => `<th scope="col">${esc(entry.machine_name)}</th>`).join('')}<th scope="col">Recorded subtotal</th></tr>`;
  // Include every selectable bucket, including partial edges and recovery gaps.
  const rows = () => points.map((_, i) => {
    const cells = series.map((_, s) => `<td>${esc(cell(s, i))}</td>`).join('');
    return `<tr><th scope="row">${esc(interval(i))}</th>${cells}<td>${esc(subtotal(i))}</td></tr>`;
  }).join('');
  const range = `${formatFull.format(fromMs)} → ${formatFull.format(toMs)} UTC (end excluded).
      ${note}Recorded subtotals. Shading marks gaps or uncertain timing.`;
  Object.assign(current, { count, max, cumulative, shading, axis });
  previous?.dispose?.();
  if (previous?.series.length) {
    const svg = host.querySelector('.chart-svg');
    const table = host.querySelector('table');
    const layers = svg.querySelector('.chart-layers');
    host.querySelector('.chart-range').textContent = range;
    host.querySelector('.metric-help p').textContent = helpText;
    host.querySelector('.chart-ymax').textContent = 'scale max ' + format(max);
    svg.setAttribute('aria-label', describedTitle);
    table.caption.textContent = describedTitle;
    if (previous.axis !== axis) host.querySelector('.chart-axis').innerHTML = axis;
    if (previous.shading !== shading) svg.querySelector('.chart-gaps').innerHTML = shading;

    if (count !== previous.count || series.length !== previous.series.length) {
      layers.innerHTML = areas();
      table.tHead.innerHTML = headings();
      table.tBodies[0].innerHTML = rows();
    } else {
      // A late sample can affect the stacked heights above it without
      // changing those machines' own cells. Keep those two diffs separate.
      for (let s = 0; s < series.length; s++) {
        const path = layers.children[series.length - 1 - s];
        const oldLayer = previous.cumulative[s];
        if (colours[s] !== previous.colours[s]) path.setAttribute('class', areaClass(s));
        if (max !== previous.max || cumulative[s].some((n, i) => n !== oldLayer[i])) {
          path.setAttribute('d', areaPath(cumulative[s], max));
        }
        if (series[s].machine_name !== previous.series[s].machine_name) {
          table.tHead.rows[0].cells[s + 1].textContent = series[s].machine_name;
        }
      }
      const reformat = metric !== previous.metric || format !== previous.format;
      for (let i = 0; i < count; i++) {
        const cells = table.tBodies[0].rows[i].cells;
        updateText(cells[0], interval(i));
        for (let s = 0; s < series.length; s++) {
          if (reformat || !sameSample(series[s].points[i], previous.series[s].points[i], metric)) {
            updateText(cells[s + 1], cell(s, i));
          }
        }
        updateText(cells[series.length + 1], subtotal(i));
      }
    }
    const hit = host.querySelector('.chart-hit');
    hit.setAttribute('aria-label', bucketLabel);
    hit.setAttribute('aria-valuemax', String(count));
    hit.setAttribute('aria-valuenow', String(count));
    hit.setAttribute('aria-valuetext', valueText(count - 1));
  } else {
    host.innerHTML = `
    <p class="filters-note chart-range">${esc(range)}</p>
    ${help}
    <div class="chart">
      <div class="chart-plot">
        <span class="chart-ymax">scale max ${esc(format(max))}</span>
        <svg class="chart-svg" viewBox="0 0 ${VIEW_W} ${VIEW_H}" preserveAspectRatio="none" role="img" aria-label="${esc(describedTitle)}">
          ${grid}
          <g class="chart-layers">${areas()}</g>
          <g class="chart-gaps">${shading}</g>
          <line class="chart-cursor" x1="0" y1="0" x2="0" y2="${VIEW_H}" stroke-width="1" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"></line>
        </svg>
        <div class="chart-hit" tabindex="0" role="slider" aria-label="${esc(bucketLabel)}"
          aria-valuemin="1" aria-valuemax="${count}" aria-valuenow="${count}"
          aria-valuetext="${esc(valueText(count - 1))}"></div>
      </div>
      <div class="chart-axis" aria-hidden="true">${axis}</div>
      <div class="chart-actions" hidden>
        <button type="button" tabindex="-1" class="btn btn-sm chart-prev" aria-label="Previous bucket">Previous</button>
        <button type="button" tabindex="-1" class="btn btn-sm chart-next" aria-label="Next bucket">Next</button>
        <button type="button" tabindex="-1" class="btn btn-sm chart-clear" aria-label="Clear bucket selection">Clear</button>
      </div>
      <p class="chart-hint">Tap, click or use the arrow keys to inspect a bucket.</p>
      <div class="chart-tip" id="${esc(host.id)}-bucket" role="status" aria-atomic="true" hidden></div>
      <div class="sr-only"><table>
        <caption>${esc(describedTitle)}</caption>
        <thead>${headings()}</thead>
        <tbody>${rows()}</tbody>
      </table></div>
    </div>`;
  }

  current.dispose = bindInspection(host, {series, colours, values, format, count, interval, subtotal, valueText});
  charts.set(host, current);
}

function updateText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

// Keep geometry local to the plot. Window listeners capture no chart or
// response, and the observer only invalidates the particular resized plots.
let geometry = new WeakMap();
const resize = typeof ResizeObserver === 'undefined' ? null :
  new ResizeObserver(entries => entries.forEach(entry => geometry.delete(entry.target)));
if (typeof window !== 'undefined') {
  const invalidate = () => { geometry = new WeakMap(); };
  window.addEventListener('resize', invalidate);
  window.addEventListener('scroll', invalidate, {capture:true, passive:true});
}

function bindInspection(host, {series, colours, values, format, count, interval, subtotal, valueText}) {
  const plot = host.querySelector('.chart-plot');
  const hit = host.querySelector('.chart-hit');
  const tip = host.querySelector('.chart-tip');
  const cursor = host.querySelector('.chart-cursor');
  const actions = host.querySelector('.chart-actions');
  const previous = host.querySelector('.chart-prev');
  const next = host.querySelector('.chart-next');
  const clear = host.querySelector('.chart-clear');
  let activeIndex = -1;
  let frame = null;
  let clientX;
  let fields;
  const events = new AbortController();
  const listen = (node, type, fn) => node.addEventListener(type, fn, {signal:events.signal});
  resize?.observe(plot);
  const cancelHover = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  };
  const fillTip = index => {
    if (!fields) {
      tip.innerHTML = `
        <div class="chart-tip-time"></div>
        ${series.map((entry, s) => `
          <div class="chart-tip-row">
            <span class="legend-swatch ${esc(colours[s])}"></span>
            <span class="chart-tip-name">${esc(entry.machine_name)}</span>
            <span class="chart-tip-val"></span>
          </div><div class="chart-coverage-note"></div>`).join('')}
        <div class="chart-tip-row chart-tip-total">
          <span class="chart-tip-name">Recorded subtotal</span>
          <span class="chart-tip-val"></span>
        </div>`;
      fields = {
        time:tip.querySelector('.chart-tip-time'),
        values:tip.querySelectorAll('.chart-tip-val'),
        notes:tip.querySelectorAll('.chart-coverage-note'),
      };
    }
    updateText(fields.time, interval(index));
    for (let s = 0; s < series.length; s++) {
      const point = series[s].points[index];
      const value = point?.available === false ? 'Unavailable' :
        point?.coverage !== 'complete' && values[s][index] === 0 ? '— (recorded 0)' : format(values[s][index]);
      updateText(fields.values[s], value);
      updateText(fields.notes[s], coverageDescription(point));
    }
    updateText(fields.values[series.length], subtotal(index));
  };

  const showIndex = (index, selected = true) => {
    if (index < 0 || index >= count) return;
    if (selected) cancelHover();
    if (index === activeIndex && selected === !actions.hidden) return;
    const changed = index !== activeIndex;
    activeIndex = index;
    actions.hidden = !selected;
    tip.setAttribute('data-selected', String(selected));
    tip.setAttribute('aria-live', selected ? 'polite' : 'off');
    if (selected) {
      hit.setAttribute('aria-valuenow', String(index + 1));
      hit.setAttribute('aria-valuetext', valueText(index));
      previous.disabled = index === 0;
      next.disabled = index === count - 1;
    }
    if (changed) fillTip(index);
    tip.hidden = false;
    // Make the first selection available on focus too. A newly revealed
    // status region may not announce its initial contents.
    if (selected) hit.setAttribute('aria-describedby', tip.id);

    const ratio = count > 1 ? index / (count - 1) : 0;
    cursor.setAttribute('x1', String(ratio * VIEW_W));
    cursor.setAttribute('x2', String(ratio * VIEW_W));
    cursor.style.visibility = 'visible';
    if (!selected) tip.style.setProperty('--bucket-position', String(ratio));
  };

  const hide = () => {
    cancelHover();
    if (activeIndex < 0) return;
    tip.hidden = true;
    actions.hidden = true;
    cursor.style.visibility = 'hidden';
    hit.removeAttribute('aria-describedby');
    hit.setAttribute('aria-valuenow', String(count));
    hit.setAttribute('aria-valuetext', valueText(count - 1));
    activeIndex = -1;
  };

  const indexAt = x => {
    let rect = geometry.get(plot);
    if (!rect) {
      rect = plot.getBoundingClientRect();
      geometry.set(plot, rect);
    }
    const ratio = rect.width ? (x - rect.left) / rect.width : 0;
    return Math.round(Math.max(0, Math.min(1, ratio)) * (count - 1));
  };
  listen(hit, 'pointermove', event => {
    if (!actions.hidden || event.pointerType !== 'mouse') return;
    clientX = event.clientX;
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (hit.isConnected && actions.hidden) showIndex(indexAt(clientX), false);
    });
  });
  const endHover = () => {
    geometry.delete(plot);
    if (actions.hidden) hide();
  };
  listen(hit, 'pointerleave', endHover);
  listen(hit, 'pointercancel', endHover);

  // Use a completed click for mouse, pen and touch. A native scroll cancels
  // the tap. Keep focus on the slider through the equivalent step buttons.
  const select = (index) => {
    showIndex(index);
    hit.focus({ preventScroll: true });
  };
  const dismiss = () => focusHeading(host.closest('.card'));
  listen(hit, 'mousedown', event => event.preventDefault());
  listen(hit, 'click', event => select(event.detail ? indexAt(event.clientX) : count - 1));
  listen(actions, 'mousedown', event => event.preventDefault());
  listen(previous, 'click', () => select(activeIndex - 1));
  listen(next, 'click', () => select(activeIndex + 1));
  listen(clear, 'click', dismiss);
  const leave = event => {
    if (event.relatedTarget !== hit && !actions.contains(event.relatedTarget)) afterPress(() => { if (!events.signal.aborted) hide(); });
  };
  listen(hit, 'blur', leave);
  listen(actions, 'focusout', leave);
  listen(hit, 'focus', () => showIndex(activeIndex < 0 ? count - 1 : activeIndex));
  const inspect = (event) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') showIndex(Math.max(0, (activeIndex < 0 ? count - 1 : activeIndex) - 1));
    else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') showIndex(Math.min(count - 1, activeIndex + 1));
    else if (event.key === 'Escape') dismiss();
    else if (event.key === 'Home') showIndex(0);
    else if (event.key === 'End') showIndex(count - 1);
    else return;
    event.preventDefault();
  };
  listen(hit, 'keydown', inspect);
  listen(actions, 'keydown', inspect);
  return () => {
    events.abort();
    resize?.unobserve(plot);
    geometry.delete(plot);
    hide();
  };
}
