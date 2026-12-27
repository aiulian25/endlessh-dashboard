import { timeScope } from './time-range.js';

/* Only frozen presets include a cutoff. A copied moving link advances on open. */
export function scopedHash(path, machines, range = timeScope(), port = '', ranking = '') {
  const query = new URLSearchParams();
  if (machines != null) query.set('machines', machines);
  query.set('window', range.window);
  if (range.as_of) query.set('as_of', range.as_of);
  if (port) query.set('port', port);
  if (ranking === 'last_activity') query.set('sort', ranking);
  return '#/' + path + '?' + query;
}

const sorts = new Set(['trapped_seconds','connections','last_seen','last_activity','first_seen','ip','country']);
const statuses = new Set(['','trapped','gave_up','unknown']);
export function attackerState(query = new URLSearchParams()) {
  const page = Number(query.get('page'));
  // Keep malformed exact links in exact mode. The API will reject a list
  // of addresses rather than silently searching a prefix or the whole fleet.
  const ip = query.has('ip') ? query.getAll('ip').join(',') : undefined;
  return {
    ip, q: ip === undefined ? query.get('q') || '' : '', country: query.get('country_key') || '',
    status: statuses.has(query.get('status')) ? query.get('status') : '',
    basis: query.get('basis') === 'observed' ? 'observed' : 'activity',
    sort: sorts.has(query.get('sort')) ? query.get('sort') : 'trapped_seconds',
    order: query.get('order') === 'asc' ? 'asc' : 'desc',
    page: Number.isSafeInteger(page) && page > 0 ? page : 1, total: 0,
  };
}
export function attackerHash(state, machines, range = timeScope()) {
  const hash = scopedHash('attackers', machines, range);
  const query = new URLSearchParams();
  if (state.ip !== undefined) query.set('ip', state.ip);
  else if (state.q) query.set('q', state.q);
  for (const [key,value] of Object.entries({country_key:state.country,status:state.status,basis:state.basis,sort:state.sort,order:state.order,page:state.page})) {
    if (value !== undefined && value !== '') query.set(key,String(value));
  }
  return query.size ? hash + '&' + query : hash;
}
export function rememberAttackers(state, machines) {
  if (typeof history !== 'undefined' && location.hash.startsWith('#/attackers')) {
    history.replaceState(history.state, '', attackerHash(state, machines));
  }
}
