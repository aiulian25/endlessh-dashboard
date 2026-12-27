/* Year in review: one calendar year of recorded tarpit activity as a deck of cards. */

import {
  api, qs, esc, emptyState, renderError, navigate,
  fmtBytes, fmtDuration, fmtNumber, machinesParam,
} from './app.js';

const FIRST_YEAR = 1970;
const SPARK_BARS = 36;
const HOURS_PER_DAY = 24;
const MILLISECONDS_PER_DAY = 86400000;
const PERCENT = 100;
const MIN_BAR_PERCENT = 3;
const LOCALE = 'en';
const UTC = 'UTC';
const UNLABELLED_PORT = 'unknown';

const dayFormat = new Intl.DateTimeFormat(LOCALE, { month: 'short', day: 'numeric', timeZone: UTC });
const longDayFormat = new Intl.DateTimeFormat(LOCALE, { month: 'short', day: 'numeric', year: 'numeric', timeZone: UTC });
const monthFormat = new Intl.DateTimeFormat(LOCALE, { month: 'long', timeZone: UTC });

function currentYear() {
  return new Date().getUTCFullYear();
}

function requestedYear(param) {
  const year = Number(param);
  const valid = /^\d{4}$/.test(param || '') && year >= FIRST_YEAR && year <= currentYear();
  return valid ? year : currentYear();
}

function percentOf(value, peak) {
  return peak > 0 ? Math.max(MIN_BAR_PERCENT, (value / peak) * PERCENT) : MIN_BAR_PERCENT;
}

function plural(count, word, many = word + 's') {
  return `${fmtNumber(count)} ${Number(count) === 1 ? word : many}`;
}

function monthName(index) {
  return monthFormat.format(new Date(Date.UTC(2000, index, 1)));
}

function portLabel(name) {
  return name === UNLABELLED_PORT ? 'Unlabelled' : `Port ${name}`;
}

// Folds the recorded days into a fixed number of bars so a full year and a
// single month both fill the cover's sparkline.
function sparkValues(days) {
  if (days.length <= SPARK_BARS) return days.map(day => day.opens);
  const size = Math.ceil(days.length / SPARK_BARS);
  const values = [];
  for (let start = 0; start < days.length; start += size) {
    values.push(days.slice(start, start + size).reduce((sum, day) => sum + day.opens, 0));
  }
  return values;
}

function bars(values, hotIndex = -1) {
  const peak = Math.max(...values, 0);
  return `<div class="rv-bars" aria-hidden="true">${values.map((value, index) =>
    `<i class="${index === hotIndex ? 'hot' : ''}" data-size="${percentOf(value, peak).toFixed(1)}"></i>`).join('')}</div>`;
}

function meter(rows) {
  const peak = Math.max(...rows.map(row => row.value), 0);
  return `<div class="rv-meter">${rows.map(row => `
    <div><b>${esc(row.label)}</b><span>${esc(fmtNumber(row.value))}</span><u data-size="${percentOf(row.value, peak).toFixed(1)}"></u></div>`).join('')}</div>`;
}

function chips(labels) {
  return `<div class="rv-chips">${labels.map(label => `<span class="rv-chip">${esc(label)}</span>`).join('')}</div>`;
}

function coverCard(review) {
  const first = new Date(review.first_recorded_at);
  const last = new Date(review.last_recorded_at);
  return {
    tone: 'ok',
    body: `
      <div class="rv-grow"></div>
      <div class="rv-huge">TARPIT</div>
      <div class="rv-huge sm">WRAPPED</div>
      <div class="rv-huge rv-accent">${esc(review.year)}</div>
      <p class="rv-lead">${esc(longDayFormat.format(first))} — ${esc(longDayFormat.format(last))} · UTC</p>
      <p class="rv-sub">They came for a shell. They got a banner that never ends.</p>
      <div class="rv-grow"></div>
      ${bars(sparkValues(review.days))}`,
  };
}

function connectionsCard(review) {
  return {
    tone: 'ok', eyebrow: 'The headline',
    body: `
      <h2>Connections trapped</h2>
      <div class="rv-huge">${esc(fmtNumber(review.opens))}</div>
      <p class="rv-lead">They knocked ${esc(fmtNumber(review.opens))} times. Every one got the slowest handshake on the internet.</p>
      <p class="rv-sub">Connections opened, as recorded from the tarpit counters.</p>
      <div class="rv-grow"></div>
      ${chips([plural(review.distinct_ips, 'distinct IP'), plural(review.country_count, 'country', 'countries'),
        `${plural(review.machine_count, 'machine')} · 0 logins offered`])}`,
  };
}

function timeCard(review) {
  const average = review.opens > 0 ? review.trapped_seconds / review.opens : 0;
  return {
    tone: 'amber', eyebrow: 'Time well wasted',
    body: `
      <h2>You kept them waiting for</h2>
      <div class="rv-huge sm rv-accent">${esc(fmtDuration(review.trapped_seconds))}</div>
      <p class="rv-lead">That much attacker time went nowhere.</p>
      <p class="rv-sub">Connection time adds up concurrent connections, so it can exceed the calendar.</p>
      <div class="rv-grow"></div>
      ${chips([`${fmtDuration(average)} per connection on average`, `${fmtBytes(review.bytes_sent)} of junk served`])}`,
  };
}

function addressesCard(review) {
  if (!review.addresses.length) return null;
  return {
    tone: 'violet', eyebrow: `Top ${review.addresses.length} regulars`,
    body: `
      <h2>Your greatest hits</h2>
      <p class="rv-sub">all-time connection time of addresses active in ${esc(review.year)}</p>
      <ol class="rv-rank">${review.addresses.map((address, index) => `
        <li><span class="n">${index + 1}</span><span class="ip">${esc(address.ip)}</span><span class="v">${esc(fmtDuration(address.trapped_seconds))}</span>
          <span class="who">${esc([address.isp, address.country].filter(Boolean).join(' · ') || 'Location unknown')}</span></li>`).join('')}
      </ol>
      <div class="rv-grow"></div>
      <p class="rv-sub">On hold all year. Nobody ever picked up.</p>`,
  };
}

function networksCard(review) {
  const [top, ...rest] = review.networks;
  if (!top) return null;
  return {
    tone: 'danger', eyebrow: 'Most persistent network',
    body: `
      <h2>${esc(top.name)}</h2>
      <p class="rv-lead rv-accent">${esc(plural(top.connections, 'connection'))} · ${esc(plural(top.addresses, 'address', 'addresses'))}</p>
      <p class="rv-lead">Some call it persistence. The tarpit calls it a steady supply of wasted time.</p>
      <div class="rv-grow"></div>
      ${rest.length ? `<div class="rv-eyebrow">Runners-up</div>${meter(rest.map(network => ({ label: network.name, value: network.connections })))}` : ''}
      <p class="rv-sub">All-time connections of addresses active in ${esc(review.year)}, where the network is known.</p>`,
  };
}

function countriesCard(review) {
  if (!review.countries.length) return null;
  return {
    tone: 'primary', eyebrow: 'Where the knocks come from',
    body: `
      <h2>An international incident</h2>
      <p class="rv-sub">distinct IPs by country, handled by one very patient tarpit</p>
      ${meter(review.countries.map(country => ({ label: country.country || country.country_code, value: country.addresses })))}
      <div class="rv-grow"></div>
      <p class="rv-sub">${esc(plural(review.country_count, 'country', 'countries'))} in total.</p>`,
  };
}

function dayHeading(day) {
  return dayFormat.format(new Date(day.day + 'T00:00:00Z')).toUpperCase();
}

function busiestDayCard(review) {
  const average = review.opens / review.days.length;
  const ratio = average > 0 ? review.busiest_day.opens / average : 0;
  return {
    tone: 'danger', eyebrow: 'Busiest day of the year',
    body: `
      <div class="rv-huge">${esc(dayHeading(review.busiest_day))}</div>
      <div class="rv-lead rv-accent">${esc(review.year)}</div>
      <div class="rv-huge sm rv-accent">${esc(fmtNumber(review.busiest_day.opens))}</div>
      <p class="rv-lead">connections in a single day</p>
      <p class="rv-sub">That is ${esc(ratio.toLocaleString(LOCALE, { maximumFractionDigits: 1 }))}× the daily average. They did not drop by. They queued.</p>
      <div class="rv-grow"></div>`,
  };
}

function monthsCard(review) {
  const peak = Math.max(...review.months);
  const busiest = review.months.indexOf(peak);
  return {
    tone: 'pink', eyebrow: 'Busiest month',
    body: `
      <div class="rv-huge sm">${esc(monthName(busiest))}</div>
      <p class="rv-lead rv-accent">${esc(plural(peak, 'connection'))}</p>
      <div class="rv-months" aria-hidden="true">${review.months.map((value, index) => `
        <div class="${index === busiest ? 'hot' : ''}"><i data-size="${percentOf(value, peak).toFixed(1)}"></i>${esc(monthName(index)[0])}</div>`).join('')}
      </div>
      <div class="rv-grow"></div>
      <p class="rv-sub">Months with no bar recorded nothing, or fall outside retained history.</p>`,
  };
}

function quietestDayCard(review) {
  const span = Math.round((new Date(review.last_recorded_at) - new Date(review.first_recorded_at)) / MILLISECONDS_PER_DAY) + 1;
  return {
    tone: 'teal', eyebrow: 'The quietest recorded day',
    body: `
      <div class="rv-huge">${esc(dayHeading(review.quietest_day))}</div>
      <div class="rv-lead rv-accent">${esc(review.year)}</div>
      <p class="rv-lead">still managed ${esc(plural(review.quietest_day.opens, 'connection'))}</p>
      <p class="rv-sub">Days with nothing recorded are left out: a silent day and a collection gap look the same.</p>
      <div class="rv-grow"></div>
      ${chips([`${plural(review.days.length, 'day')} with recorded activity`, `out of ${plural(span, 'day')} covered`])}`,
  };
}

function hoursCard(review) {
  const peak = Math.max(...review.hours);
  const hour = review.hours.indexOf(peak);
  const label = String(hour).padStart(2, '0') + ':00';
  return {
    tone: 'violet', eyebrow: `The ${label} club`,
    body: `
      <div class="rv-huge">${esc(label)}</div>
      <p class="rv-lead rv-accent">peak hour (UTC) · ${esc(plural(peak, 'connection'))}</p>
      ${bars(review.hours, hour)}
      <div class="rv-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>${HOURS_PER_DAY - 1}</span></div>
      <div class="rv-grow"></div>
      <p class="rv-lead">They do not sleep, so the tarpit does not either.</p>`,
  };
}

function doorsCard(review) {
  const [port] = review.ports;
  const [machine] = review.machines;
  if (!port && review.machines.length < 2) return null;
  const machines = review.machines.length > 1 ? `
      <div class="rv-eyebrow">Busiest machine</div>
      <p class="rv-lead">${esc(machine.name)} · ${esc(plural(machine.opens, 'connection'))}</p>` : '';
  const ports = port ? `
      <div class="rv-huge">${esc(port.name === UNLABELLED_PORT ? '?' : ':' + port.name)}</div>
      <p class="rv-lead">${esc(plural(port.opens, 'connection'))} tried this door.</p>
      ${meter(review.ports.map(entry => ({ label: portLabel(entry.name), value: entry.opens })))}` : '';
  return { tone: 'amber', eyebrow: port ? 'Most wanted door' : 'Across your machines', body: `${ports}<div class="rv-grow"></div>${machines}` };
}

function summaryCard(review) {
  const tiles = [
    [fmtNumber(review.opens), 'connections trapped'], [fmtDuration(review.trapped_seconds), 'connection time'],
    [fmtNumber(review.distinct_ips), 'distinct IPs'], [fmtNumber(review.country_count), 'countries'],
    [fmtBytes(review.bytes_sent), 'junk bytes sent'], [fmtNumber(review.days.length), 'days with activity'],
  ];
  return {
    tone: 'ok', eyebrow: 'The greatest hits',
    body: `
      <div class="rv-grid">${tiles.map(([value, label]) => `<div class="rv-tile"><b>${esc(value)}</b><span>${esc(label)}</span></div>`).join('')}</div>
      <div class="rv-grow"></div>
      <div class="rv-huge sm rv-accent">0 LOGINS.</div>
      <div class="rv-huge sm">100% TARPIT.</div>
      <p class="rv-lead">Here's to a quiet ${esc(review.year + 1)}.</p>
      <p class="rv-sub">Sampled from endlessh-go metrics. Totals are recorded counter changes.</p>`,
  };
}

const CARD_BUILDERS = [
  coverCard, connectionsCard, timeCard, addressesCard, networksCard, countriesCard,
  busiestDayCard, monthsCard, quietestDayCard, hoursCard, doorsCard, summaryCard,
];

function deckMarkup(review) {
  const cards = CARD_BUILDERS.map(build => build(review)).filter(Boolean);
  return cards.map((card, index) => `
    <section class="rv-card rv-${card.tone}">
      ${card.eyebrow ? `<div class="rv-eyebrow">${esc(card.eyebrow)}</div>` : ''}
      ${card.body}
      <div class="rv-foot">Tarpit wrapped ${esc(review.year)} · ${String(index + 1).padStart(2, '0')}/${String(cards.length).padStart(2, '0')}</div>
    </section>`).join('');
}

// History that starts after 1 January is retention or a late install, not a
// quiet start to the year, and the page has to say which year it can vouch for.
function coverageNote(review) {
  const first = new Date(review.first_recorded_at);
  const startsLate = first - new Date(review.from) >= MILLISECONDS_PER_DAY;
  if (!startsLate) return '';
  return `Recorded history for ${review.year} starts ${longDayFormat.format(first)}. The dashboard keeps ${plural(review.retention_days, 'day')} of history.`;
}

function wireDeck(mount) {
  const deck = mount.querySelector('.rv-deck');
  const cards = [...deck.children];
  const count = mount.querySelector('#rv-count');
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  // Sizes go through the style object: the page's policy allows no inline style attributes.
  deck.querySelectorAll('[data-size]').forEach(node => node.style.setProperty('--size', node.dataset.size + '%'));

  // Measured on screen: offsetLeft is relative to the page, not to the deck.
  const offCentre = (card) => {
    const frame = deck.getBoundingClientRect();
    const box = card.getBoundingClientRect();
    return box.left + box.width / 2 - (frame.left + frame.width / 2);
  };
  const current = () => {
    const distances = cards.map(card => Math.abs(offCentre(card)));
    return distances.indexOf(Math.min(...distances));
  };
  const show = (index) => {
    const target = cards[Math.max(0, Math.min(cards.length - 1, index))];
    deck.scrollTo({ left: deck.scrollLeft + offCentre(target), behavior: calm.matches ? 'auto' : 'smooth' });
  };
  const paintCount = () => { count.textContent = `${current() + 1} / ${cards.length}`; };

  deck.addEventListener('scroll', paintCount, { passive: true });
  mount.querySelector('#rv-prev').addEventListener('click', () => show(current() - 1));
  mount.querySelector('#rv-next').addEventListener('click', () => show(current() + 1));
  deck.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowRight') show(current() + 1);
    if (event.key === 'ArrowLeft') show(current() - 1);
  });
  paintCount();
}

function headMarkup(year) {
  const next = year < currentYear()
    ? `<a class="btn btn-sm" href="#/review/${year + 1}">${year + 1} ›</a>` : '';
  const previous = year > FIRST_YEAR ? `<a class="btn btn-sm" href="#/review/${year - 1}">‹ ${year - 1}</a>` : '';
  return `
    <div class="page-head">
      <h1 class="page-title">Year in review · ${year}</h1>
      <div class="card-actions">${previous}${next}</div>
    </div>`;
}

export async function render(mount, param, routeSignal) {
  const year = requestedYear(param);
  mount.innerHTML = `${headMarkup(year)}<div id="rv-body"><div class="card card-pad"><div class="skeleton w60"></div></div></div>`;
  const body = mount.querySelector('#rv-body');

  const load = async () => {
    try {
      const review = await api('/review' + qs({ year, machines: machinesParam() }), { signal: routeSignal });
      if (routeSignal.aborted) return;
      if (!review.days.length) {
        body.innerHTML = `<div class="card">${emptyState({
          title: `Nothing recorded for ${year}`,
          text: 'No connections were recorded for the selected machines in this year. Check the machine selection, or pick another year.',
          actionLabel: 'Open overview', glyph: 'info',
        })}</div>`;
        body.querySelector('[data-empty-action]').addEventListener('click', () => navigate('#/overview'));
        return;
      }
      const note = coverageNote(review);
      body.innerHTML = `
        ${note ? `<p class="filters-note">${esc(note)}</p>` : ''}
        <div class="rv-deck" tabindex="0" role="group" aria-label="Year in review cards. Use the arrow keys to move between cards.">${deckMarkup(review)}</div>
        <div class="rv-controls">
          <button type="button" class="btn btn-sm" id="rv-prev">Previous</button>
          <span class="mono" id="rv-count" role="status"></span>
          <button type="button" class="btn btn-sm" id="rv-next">Next</button>
        </div>`;
      wireDeck(body);
    } catch (error) {
      if (routeSignal.aborted || error.status === 401) return;
      renderError(body, error, load);
    }
  };

  await load();
}
