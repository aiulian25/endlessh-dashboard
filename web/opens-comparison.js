import { api, fmtDelta, fmtNumber, qs } from './app.js';
import { coveredOpens } from './time-range.js';

// Reuse the displayed reading's exact machine and port selection, and use
// its effective start as the previous exclusive end.
export function renderOpensComparison(host, data, params, signal, machineCount = 1) {
  const count = data.headline?.machine_ids?.length ?? data.series?.length;
  const current = count === machineCount && coveredOpens(data, params);
  if (!current) {
    const gap = data.headline ? data.headline.incomplete || data.headline.uncertain :
      !count || count !== machineCount ||
      data.series.some(entry => !entry.points?.length || entry.points.some(point =>
        point.coverage !== 'complete' || point.uncertain_from || point.uncertain_to || point.available === false));
    host.textContent = gap ? 'Incomplete or uncertain coverage · no rate or comparison'
      : 'Rate and comparison need verified coverage';
    return;
  }
  const rate = (current.opens / current.minutes).toLocaleString(undefined, { maximumSignificantDigits: 3 });
  host.textContent = `${rate} opens/min`;
  if (!current.previousEnd) {
    host.append(' · Previous period unavailable');
    return;
  }

  // A comparison needs the exact headline only. Ask for the smallest plot.
  const previous = { ...params, as_of: current.previousEnd, chart_width: 1 };
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.focusKey = 'compare-opens';
  button.textContent = 'Compare previous period';
  const result = document.createElement('span');
  result.setAttribute('role', 'status');
  host.append(button, result);
  signal.addEventListener('abort', () => {
    if (button.getAttribute('aria-disabled') === 'true') result.textContent = 'Comparison cancelled';
    button.setAttribute('aria-disabled', 'true');
  }, { once: true });
  button.addEventListener('click', async () => {
    if (signal.aborted || button.getAttribute('aria-disabled') === 'true') return;
    button.setAttribute('aria-disabled', 'true');
    result.textContent = 'Comparing…';
    try {
      const response = await api('/timeseries' + qs(previous), { signal });
      if (signal.aborted) return;
      const baseline = coveredOpens(response, previous);
      if (!baseline) {
        result.textContent = 'Previous period incomplete or unavailable';
        return;
      }
      const delta = fmtDelta(current.opens - baseline.opens, fmtNumber);
      const label = baseline.opens === 0 ? 'zero baseline' : `${fmtNumber(baseline.opens)} opens`;
      result.textContent = `${delta} opens vs previous ${params.window} (${label})`;
    } catch {
      if (!signal.aborted) result.textContent = 'Comparison unavailable. Try again.';
    } finally {
      if (!signal.aborted) button.removeAttribute('aria-disabled');
    }
  });
}
