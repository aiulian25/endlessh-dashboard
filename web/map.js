import { countrySummaryLabel } from './country.js';
/* Approximate client IP locations for the /api/geo/points payload.
 *
 * The outline ships with the app, so the map draws with no tile server and no
 * request that could tell a third party who is looking at this dashboard. */

import { esc, fmtNumber, fmtDuration, paletteClass } from './app.js';
import { WORLD_PATH, WORLD_VIEWBOX, project } from './world.js';

const MIN_RADIUS = 2.5;
const MAX_RADIUS = 14;
const SR_ROWS = 12;
const TIP_GAP = 10;
const UNKNOWN_COUNTRY = 'Unknown';

function countryName(point) {
  return countrySummaryLabel(point) || UNKNOWN_COUNTRY;
}

function countryKey(point) {
  return point.country_key || point.country_code || point.country || '';
}

function connectionsOf(point) {
  return Number(point.connections) || 0;
}

// rankCountries orders countries by connections, so the busiest origin takes the
// first palette colour here and in the donut beside it.
function rankCountries(points) {
  const totals = new Map();
  points.forEach((point) => {
    const key = countryKey(point);
    totals.set(key, (totals.get(key) || 0) + connectionsOf(point));
  });
  const ordered = [...totals.entries()].sort((left, right) => right[1] - left[1]);
  return new Map(ordered.map(([key], index) => [key, index]));
}

// Area carries the value, not radius: a bubble drawn twice as wide reads as four
// times the connections. The floor keeps a single-connection origin visible and
// large enough to hit with a pointer, which is the one place this lies.
function radiusFor(connections, peak) {
  if (!(peak > 0)) return MIN_RADIUS;
  return Math.max(MIN_RADIUS, MAX_RADIUS * Math.sqrt(Math.max(0, connections) / peak));
}

function plural(count, word, pluralWord = word + 's') {
  return `${fmtNumber(count)} ${Number(count) === 1 ? word : pluralWord}`;
}

function bubbleLabel(point) {
  return `${countryName(point)}: ${plural(point.attackers, 'distinct IP')}, ${plural(point.connections, 'cumulative connection')}`;
}

function screenReaderRows(points) {
  return [...points]
    .sort((left, right) => connectionsOf(right) - connectionsOf(left))
    .slice(0, SR_ROWS)
    .map((point) => `
      <tr>
        <th scope="row">${esc(countryName(point))}</th>
        <td>${esc(fmtNumber(point.attackers))}</td>
        <td>${esc(fmtNumber(point.connections))}</td>
        <td>${esc(fmtDuration(point.trapped_seconds))}</td>
      </tr>`).join('');
}

// The outline and delegated listeners live as long as their host. Each view
// retains just its latest placed points and the links for that scope.
const maps = new WeakMap();

export function renderMap(host, points, countryHref) {
  const placed = (points || []).filter(
    (point) => Number.isFinite(Number(point.lat)) && Number.isFinite(Number(point.lon)),
  );

  let view = maps.get(host);
  if (!placed.length) {
    if (host.firstChild) host.replaceChildren();
    maps.delete(host);
    return;
  }

  const links = new Map();
  for (const {country_key: key} of placed) {
    if (key && !links.has(key)) links.set(key, countryHref?.(key));
  }
  // A changed time or machine scope can change links even if the points agree.
  const signature = JSON.stringify([placed, [...links]]);
  if (view?.signature === signature) return;
  const ranks = rankCountries(placed);
  const peak = Math.max(...placed.map(connectionsOf));

  // Bubbles are drawn biggest first so a small origin inside a busy region is
  // still on top and still reachable with the pointer.
  const bubbles = placed
    .map((point, index) => ({ point, index, radius: radiusFor(connectionsOf(point), peak) }))
    .sort((left, right) => right.radius - left.radius)
    .map(({ point, index, radius }) => {
      const { x, y } = project(Number(point.lat), Number(point.lon));
      const colour = paletteClass(ranks.has(countryKey(point)) ? ranks.get(countryKey(point)) : -1);
      const shape = `cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${radius.toFixed(2)}"`;
      const bubble = `class="map-bubble ${colour}" tabindex="0" data-point="${index}"`;
      const label = esc(bubbleLabel(point));
      const href = links.get(point.country_key);
      return href
        ? `<a ${bubble} href="${esc(href)}" aria-label="${label}. View attackers for this country"><circle ${shape}></circle></a>`
        : `<circle ${bubble} ${shape} aria-label="${label}"></circle>`;
    }).join('');

  const known = ranks.size - Number(ranks.has(''));
  const summary = `Approximate client IP locations, ${plural(placed.length, 'place')} shown, ${plural(known, 'known country', 'known countries')}`;

  if (!view) {
    view = createMap(host);
    maps.set(host, view);
  }
  view.tip.hidden = true;
  view.points = placed;
  view.svg.setAttribute('aria-label', summary);
  view.bubbles.innerHTML = bubbles;
  view.caption.textContent = `Retained cumulative connection totals for IPs with measured growth in the selected range. ${summary}.`;
  view.rows.innerHTML = screenReaderRows(placed);
  view.signature = signature;
}

function createMap(host) {
  // Wrap the accessible table so it stays clipped to the card width.
  host.innerHTML = `
    <div class="map">
      <svg class="map-svg" viewBox="0 0 ${WORLD_VIEWBOX.width} ${WORLD_VIEWBOX.height}" role="group">
        <rect class="map-sea" width="${WORLD_VIEWBOX.width}" height="${WORLD_VIEWBOX.height}" rx="8"></rect>
        <path class="map-land" d="${WORLD_PATH}"></path>
        <g class="map-bubbles"></g>
      </svg>
      <div class="map-tip" hidden></div>
      <div class="sr-only"><table>
        <caption></caption>
        <thead>
          <tr>
            <th scope="col">Country</th>
            <th scope="col">Distinct IPs at this place</th>
            <th scope="col">Cumulative connections</th>
            <th scope="col">Cumulative connection time</th>
          </tr>
        </thead>
        <tbody></tbody>
      </table></div>
    </div>`;

  const frame = host.querySelector('.map');
  const svg = host.querySelector('.map-svg');
  const tip = host.querySelector('.map-tip');

  const view = {
    svg, tip, bubbles: svg.querySelector('.map-bubbles'),
    caption: frame.querySelector('caption'), rows: frame.querySelector('tbody'),
  };

  const hide = () => {
    tip.hidden = true;
  };

  const show = (bubble) => {
    const point = view.points[Number(bubble.dataset.point)];
    if (!point) return;

    tip.innerHTML = `
      <div class="map-tip-name">${esc(countryName(point))}</div>
      <div class="map-tip-row"><span>Distinct IPs at this place</span><span>${esc(fmtNumber(point.attackers))}</span></div>
      <div class="map-tip-row"><span>Cumulative connections</span><span>${esc(fmtNumber(point.connections))}</span></div>
      <div class="map-tip-row"><span>Cumulative connection time</span><span>${esc(fmtDuration(point.trapped_seconds))}</span></div>
      ${bubble.hasAttribute('href') ? '<div class="map-tip-row">View attackers for this country</div>' : ''}`;
    tip.hidden = false;

    const frameBox = frame.getBoundingClientRect();
    const bubbleBox = bubble.getBoundingClientRect();
    const centre = bubbleBox.left + bubbleBox.width / 2 - frameBox.left - tip.offsetWidth / 2;
    tip.style.left = `${Math.max(0, Math.min(frameBox.width - tip.offsetWidth, centre))}px`;
    tip.style.top = `${Math.max(0, bubbleBox.top - frameBox.top - tip.offsetHeight - TIP_GAP)}px`;
  };

  const bubbleFrom = (event) => event.target.closest && event.target.closest('.map-bubble');

  svg.addEventListener('mouseover', (event) => {
    const bubble = bubbleFrom(event);
    if (bubble) show(bubble);
  });
  svg.addEventListener('mouseout', hide);
  // focusin/focusout rather than focus/blur: these bubble, so one pair of
  // listeners covers every bubble however many there are.
  svg.addEventListener('focusin', (event) => {
    const bubble = bubbleFrom(event);
    if (bubble) show(bubble);
  });
  svg.addEventListener('focusout', hide);
  return view;
}
