import { WINDOWS, frozenBounds } from './time-range.js';

// Keep the native select and its options intact across ordinary refreshes.
export function setOptions(control, choices, value) {
  const options = control.options;
  if (options.length !== choices.length || choices.some(([id, text], i) =>
    options[i].value !== id || options[i].textContent !== text)) {
    control.replaceChildren(...choices.map(([id, text, disabled]) => {
      const option = new Option(text, id);
      option.disabled = Boolean(disabled);
      return option;
    }));
  }
  if (control.value !== value) control.value = value;
}

export function createScope({ choose, select, navigateMachine, changeRange, freeze, refresh }) {
  const element = document.createElement('section');
  element.className = 'card scope-bar';
  element.id = 'scope-bar';
  element.setAttribute('aria-label', 'Machine and time scope');
  element.innerHTML = `
    <div class="scope-controls">
      <select class="select" id="scope-machine" aria-label="Machine"></select>
      <select class="select" id="scope-group" aria-label="Machine group"></select>
      <button class="btn btn-sm" type="button" id="scope-choose">Choose machines</button>
      <div class="seg" id="scope-range" role="group" aria-label="Time range">
        ${WINDOWS.map(value => `<button type="button" data-window="${value}">${value}</button>`).join('')}
      </div>
      <button class="btn btn-sm" type="button" id="scope-freeze"></button>
      <button class="btn btn-sm" type="button" id="scope-refresh" aria-busy="false">Refresh now</button>
    </div>
    <div class="scope-info">
      <strong id="scope-summary"></strong>
      <span id="scope-time"></span>
      <span data-refresh-status role="status"></span>
    </div>
    <div id="scope-explanation" hidden>Only the time boundaries are fixed. Panels read independently and may update.</div>`;

  const machine = element.querySelector('#scope-machine');
  const group = element.querySelector('#scope-group');
  const chooser = element.querySelector('#scope-choose');
  const summary = element.querySelector('#scope-summary');
  const time = element.querySelector('#scope-time');
  const explanation = element.querySelector('#scope-explanation');
  const toggle = element.querySelector('#scope-freeze');
  const refreshButton = element.querySelector('#scope-refresh');
  const buttons = element.querySelectorAll('[data-window]');
  const groups = new Map();

  machine.addEventListener('change', () => navigateMachine(Number(machine.value)));
  group.addEventListener('change', () => select(groups.get(group.value)));
  chooser.addEventListener('click', () => choose());
  buttons.forEach(button => button.addEventListener('click', () => changeRange(button.dataset.window)));
  toggle.addEventListener('click', () => freeze());
  refreshButton.addEventListener('click', async () => {
    if (refreshButton.getAttribute('aria-busy') === 'true') return;
    refreshButton.setAttribute('aria-busy', 'true');
    try { await refresh(); }
    finally { refreshButton.setAttribute('aria-busy', 'false'); }
  });

  function update({ machines, ids, known, detailId, range }) {
    const detail = detailId != null;
    const selected = new Set(detail ? [detailId] : ids);
    const rows = machines.filter(row => selected.has(row.id));
    machine.hidden = !detail;
    chooser.hidden = detail || (ids?.length === 0 && machines.length > 0);
    groups.clear();
    if (detail) {
      const choices = machines.map(row => [String(row.id), row.name]);
      if (!rows.length) choices.unshift([String(detailId), `Machine ${detailId}`, true]);
      setOptions(machine, choices, String(detailId));
    } else {
      groups.set('', machines.map(row => row.id));
      for (const { group_label: label, id } of machines) {
        if (!label) continue;
        if (!groups.has(label)) groups.set(label, []);
        groups.get(label).push(id);
      }
      // A group is a shortcut for its current members. Manual subsets must
      // never appear to represent the whole group.
      const match = [...groups.keys()].find(key => {
        const members = groups.get(key);
        return members.length === selected.size && members.every(id => selected.has(id));
      });
      const choices = [...groups.keys()].map(key => [key, key ? `Group · ${key}` : 'All machines']);
      // Group labels are trimmed on save, so a space cannot be a real label.
      if (match === undefined) choices.push([' ', 'Custom selection', true]);
      setOptions(group, choices, match ?? ' ');
    }
    group.hidden = groups.size < 2;

    let label;
    if (!known && !selected.size) label = 'Machine scope unavailable';
    else if (!machines.length && known) label = 'No registered machines';
    else if (selected.size && selected.size <= 2 && rows.length === selected.size) label = rows.map(row => row.name).join(', ');
    else label = `${selected.size} ${selected.size === 1 ? 'machine' : 'machines'} selected`;
    if (rows.some(row => !row.enabled)) label += ' · includes disabled history';
    summary.textContent = label;
    buttons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.window === range.window)));
    toggle.textContent = range.as_of ? 'Use moving range' : 'Freeze range';
    time.textContent = range.as_of ? `Frozen · ${frozenBounds(range)}` : `Moving ${range.window} · UTC`;
    explanation.hidden = !range.as_of;
  }

  return { element, update };
}
