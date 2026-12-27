import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { coveredOpens, matchesHeadline, rangeParams, rangeNote, seriesTotals } from './time-range.js';

test('compact readings require matching machines and bounds, and rates require trustworthy coverage', () => {
  const params = { machines: '1,2', window: '24h', as_of: '2026-11-06T23:59:38Z' };
  const data = { from: '2026-11-06T00:00:00Z', to: '2026-11-07T00:00:00Z', machine_count: 2,
    headline: { machine_ids: [2, 1], opens: 0, bytes_sent: 0, trapped_seconds: 0,
      incomplete: false, uncertain: false, comparable: true } };
  assert.deepEqual(coveredOpens(data, params), { opens: 0, minutes: 1440, previousEnd: data.from });
  for (const change of [{ machines: '1,3' }, { window: '7d' }, { as_of: data.from }, { port: '22' }]) {
    assert.equal(matchesHeadline(data, { ...params, ...change }), false);
  }
  for (const change of [{ machine_ids: [1, 1] }, { bytes_sent: null }, { uncertain: undefined }]) {
    assert.equal(matchesHeadline({ ...data, headline: { ...data.headline, ...change } }, params), false);
  }
  for (const change of [{ incomplete: true }, { uncertain: true }, { comparable: false }, { opens: 2 ** 53 }]) {
    const partial = { ...data, headline: { ...data.headline, ...change } };
    assert.ok(matchesHeadline(partial, params));
    assert.equal(coveredOpens(partial, params), null);
  }
});

test('grouping cannot substitute a different fleet or conceal uncertain history', () => {
  const ids = Array.from({ length: 17 }, (_, i) => i + 1);
  const params = { machines: ids.join(','), window: '24h', as_of: '2026-11-07T00:00:00Z' };
  const data = { from: '2026-11-06T00:00:00Z', to: params.as_of, machine_count: ids.length, grouped: true,
    series: [{ machine_id: 0, points: [{ coverage: 'complete', opens: 0 }] }],
    headline: { machine_ids: ids, opens: 17, bytes_sent: 0, trapped_seconds: 0,
      incomplete: false, uncertain: false, comparable: true } };
  assert.deepEqual(coveredOpens(data, params), { opens: 17, minutes: 1440, previousEnd: data.from });
  assert.equal(coveredOpens(data, { ...params, machines: [...ids.slice(1), 18].join(',') }), null);
  data.headline.uncertain = true;
  assert.equal(coveredOpens(data, params), null);
});

test('coarse port readings require matching port, bounds and availability', () => {
  const params = { machines: '1', port: '22', window: '24h', as_of: '2026-11-07T00:00:00Z' };
  const data = { from: '2026-11-06T00:00:00Z', to: params.as_of, port: '22', machine_count: 1,
    series: [{ machine_id: 1, points: [{ available: true }] }],
    headline: { machine_ids: [1], opens: 17, bytes_sent: 0, trapped_seconds: 0,
      incomplete: false, uncertain: false, comparable: true } };
  assert.equal(coveredOpens(data, params).opens, 17);
  for (const change of [{ port: '2222' }, { port: '' }, { as_of: data.from }]) {
    assert.equal(coveredOpens(data, { ...params, ...change }), null);
  }
  for (const points of [[], [{}], [{ available: true }, { available: false }]]) {
    data.series[0].points = points;
    assert.equal(coveredOpens(data, params), null);
  }
});

test('opens use equal minute-rounded UTC bounds, clipped edge buckets and one elapsed fleet period', () => {
  const params = { machines: '1,2', window: '24h', as_of: '2024-10-27T01:30:30+00:00' };
  const from = '2024-10-26T01:31:00Z', to = '2024-10-27T01:31:00Z';
  const split = '2024-10-26T02:00:00Z';
  const data = { from, to, series: [2, 1].map(machine_id => ({ machine_id, points: [
    { t: from, to: split, coverage: 'complete', observed_seconds: 1740, opens: 29, partial: true },
    { t: split, to, coverage: 'complete', observed_seconds: 84660, opens: 1411, partial: true },
  ] })) };
  assert.deepEqual(coveredOpens(data, params), { opens: 2880, minutes: 1440, previousEnd: from });
  assert.equal(coveredOpens(data, { ...params, as_of: from }), null, 'current results cannot serve as the previous day');
  assert.equal(coveredOpens(data, { ...params, window: '7d' }), null);
  assert.equal(coveredOpens(data, { ...params, machines: '1,3' }), null);
  assert.equal(coveredOpens(data, { ...params, port: '22' }), null, 'a port needs explicit availability');
  for (const change of [
    { coverage: 'unknown' }, { coverage: 'incomplete' }, { observed_seconds: 0 }, { uncertain_from: from },
    { uncertain_to: to }, { available: false }, { t: to }, { to: undefined }, { to: from },
    { opens: null }, { opens: -1 }, { opens: Number.MAX_SAFE_INTEGER },
  ]) {
    const altered = structuredClone(data);
    Object.assign(altered.series[1].points[1], change);
    assert.equal(coveredOpens(altered, params), null, JSON.stringify(change));
  }
  data.series[1].machine_id = 2;
  assert.equal(coveredOpens(data, params), null, 'duplicate machine');
  data.series.pop();
  assert.equal(coveredOpens(data, params), null, 'missing machine');
});

test('a covered zero remains a reading even when the preceding period predates supported history', () => {
  const from = '1970-01-01T00:00:00Z', to = '1970-01-08T00:00:00Z';
  const point = { t: from, to, coverage: 'complete', observed_seconds: 604800, opens: 0, available: true };
  const data = { from, to, series: [{ machine_id: 1, points: [point] }] };
  const params = { machines: '1', port: '22', window: '7d', as_of: to };
  assert.deepEqual(coveredOpens(data, params), { opens: 0, minutes: 10080, previousEnd: null });
});

test('one cutoff survives offset/DST input and can be shared unchanged', () => {
  const first = rangeParams('7d', new Date('2024-10-27T01:30:30+01:00'));
  const second = rangeParams('7d', new Date('2024-10-27T01:30:30+00:00'));
  assert.equal(first.as_of, '2024-10-27T00:30:30.000Z');
  assert.equal(second.as_of, '2024-10-27T01:30:30.000Z');
  const chart = { ...first, machines: '1' };
  const summary = { ...first, machines: '1' };
  assert.deepEqual(chart, summary);
  assert.match(rangeNote({ from: first.as_of, to: second.as_of }), /UTC.*end excluded.*round forward/);
});

test('chart presents partial UTC intervals in text and keyboard tooltips', async () => {
  const chart = new vm.SourceTextModule(await readFile(new URL('./chart.js', import.meta.url), 'utf8'));
  const range = new vm.SourceTextModule(await readFile(new URL('./time-range.js', import.meta.url), 'utf8'));
  const notes = new vm.SourceTextModule(await readFile(new URL('./metric-notes.js', import.meta.url), 'utf8'));
  const app = new vm.SyntheticModule(['esc', 'fmtDuration', 'machineColour'], function () {
    this.setExport('esc', (v) => String(v ?? ''));
    this.setExport('fmtDuration', (v) => String(v));
    this.setExport('machineColour', () => 'amber');
  });
  const focus = new vm.SourceTextModule(await readFile(new URL('./focus.js', import.meta.url), 'utf8'));
  await chart.link((name) => name === './app.js' ? app : name === './metric-notes.js' ? notes : name === './focus.js' ? focus : range);
  await chart.evaluate();
  const elements = Object.fromEntries(['.chart-plot', '.chart-hit', '.chart-tip', '.chart-cursor', '.chart-actions', '.chart-prev', '.chart-next', '.chart-clear'].map((key) => [key, {
    style: {}, handlers: {}, clientWidth: 1000, offsetWidth: 100,
    addEventListener(name, fn) { this.handlers[name] = fn; }, setAttribute() {}, removeAttribute() {},
  }]));
  const time = {};
  elements['.chart-tip'].querySelector = key => key === '.chart-tip-time' ? time : null;
  elements['.chart-tip'].querySelectorAll = () => [{}, {}];
  const host = { innerHTML: '', querySelector: (key) => elements[key] };
  const data = { from: '2024-03-31T12:02:00Z', to: '2024-03-31T12:03:00Z', bucket_seconds: 3600,
    series: [{ machine_id: 1, machine_name: 'one', points: [{ t: '2024-03-31T12:02:00Z', to: '2024-03-31T12:03:00Z', partial: true, trapped_seconds: 30 }] }] };
  chart.namespace.renderChart(host, data);
  assert.match(host.innerHTML, /partial bucket/);
  assert.match(host.innerHTML, /2024-03-31T12:03:00Z/);
  assert.doesNotMatch(host.innerHTML, />now</);
  elements['.chart-hit'].handlers.focus();
  assert.match(time.textContent, /12:02/);
  assert.match(time.textContent, /12:03/);
  assert.match(time.textContent, /UTC.*partial bucket/);
  assert.equal(elements['.chart-tip'].hidden, false);
  chart.namespace.renderChart(host, { from: data.from, to: data.from, series: [] });
  assert.match(host.innerHTML, /No data for this range/);
  assert.match(host.innerHTML, /end excluded/);
});

test('legacy window deltas are the sums of the plotted response', () => {
  const data = { series: [
    { points: [{ opens: 2, bytes_sent: 30, trapped_seconds: 1.5, partial: true }] },
    { points: [{ opens: 3, bytes_sent: 40, trapped_seconds: 2.5 }] },
  ] };
  assert.deepEqual(seriesTotals(data), { opens: 5, bytes_sent: 70, trapped_seconds: 4 });
  assert.deepEqual(seriesTotals({ series: [] }), { opens: 0, bytes_sent: 0, trapped_seconds: 0 });
});
