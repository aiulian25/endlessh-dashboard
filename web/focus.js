/* Redraw a region without losing its semantic keyboard position. */
const pending = new WeakMap();

// A tap or click can blur the plot on mousedown, before the browser has
// picked the mouseup target. Collapsing the readout then moves links below it.
let press;
const chartControls = '.chart-hit,.chart-actions button';
if (typeof window !== 'undefined') {
  const release = () => {
    const waiting = press;
    press = null;
    waiting?.forEach(callback => callback());
  };
  window.addEventListener('mousedown', () => {
    release();
    if (document.activeElement?.matches(chartControls)) press = [];
  }, true);
  window.addEventListener('mouseup', release, true);
  window.addEventListener('dragend', release, true);
  window.addEventListener('keydown', release, true);
  window.addEventListener('blur', release);
}
export function afterPress(callback) {
  if (press) press.push(callback);
  else callback();
}

// Callers reuse children by their domain key. Leave matching runs in place
// so refreshing a list doesn't detach controls or close open disclosures.
export function orderChildren(parent, nodes) {
  const keep = new Set(nodes);
  for (let node = parent.firstElementChild; node;) {
    const next = node.nextElementSibling;
    if (!keep.has(node)) node.remove();
    node = next;
  }
  let next = parent.firstElementChild;
  for (const node of nodes) {
    if (node === next) {
      next = next.nextElementSibling;
    } else if (parent.moveBefore && node.parentNode === parent) {
      parent.moveBefore(node, next);
    } else {
      // insertBefore drops focus on older browsers even when moving a
      // connected node within its own parent.
      const active = node.isConnected && document.activeElement;
      parent.insertBefore(node, next);
      if (active && node.contains(active)) active.focus({ preventScroll: true });
    }
  }
}

export function focusHeading(root) {
  const target = root.matches?.('h1,h2,[data-focus-heading]') ? root : root.querySelector('h1,h2,[data-focus-heading]') || root;
  target.setAttribute('tabindex', '-1');
  target.focus({preventScroll:true});
  return target;
}
export function moveFocusFrom(host) {
  if (typeof document === 'undefined' || !host.contains(document.activeElement)) return;
  focusHeading(host.closest('.card,aside') || host.parentElement);
}
function identity(node) {
  const attributes = ['id','data-focus-key','data-sort','data-prev','data-next','data-window','data-country','data-grip','data-edit','data-delete','href'];
  for (const attribute of attributes) if (node.hasAttribute(attribute)) return [attribute,node.getAttribute(attribute)];
  if (node.matches('input[type="checkbox"]')) return ['value',node.value];
  if (node.matches('h1,h2,[data-focus-heading]')) return ['heading',''];
  return null;
}
export function updateWithFocus(root, paint, signal) {
  if (typeof document === 'undefined') return paint();
  if (signal?.aborted) return;
  const active = document.activeElement;
  const inside = root.contains(active);
  // Keep a chart's inspected bucket/bubble until focus leaves that region.
  // Only its latest publication waits; other panels and fetches keep updating.
  if (inside && active.matches(chartControls + ',.map-bubble')) {
    const existing = pending.get(root);
    if (existing) { existing.paint = paint; return; }
    const item = {paint};
    const clear = () => { root.removeEventListener('focusout',flush); signal?.removeEventListener('abort',clear); pending.delete(root); };
    const flush = () => afterPress(() => queueMicrotask(() => {
      if (pending.get(root) !== item || root.contains(document.activeElement)) return;
      clear();
      if (!signal?.aborted) item.paint();
    }));
    pending.set(root,item);
    root.addEventListener('focusout',flush);
    signal?.addEventListener('abort',clear,{once:true});
    return;
  }
  const key = inside ? identity(active) : null;
  paint();
  if (!inside || active.isConnected || signal?.aborted) return;
  let replacement;
  if (key?.[0] === 'heading') { focusHeading(root); return; }
  if (key) replacement = [...root.querySelectorAll(`[${key[0]}]`)].find(node => node.getAttribute(key[0]) === key[1]);
  if (replacement && !replacement.disabled && replacement.getClientRects().length) replacement.focus({preventScroll:true});
  else focusHeading(root);
}
