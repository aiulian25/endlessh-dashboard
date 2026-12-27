// node e2e/render-profile.mjs BEFORE_WEB AFTER_WEB [PAIRS=5] >render.ndjson
// Chromium only. Frozen 90d, all machines selected. No server, SQL or network.
// Refresh starts at the dashboard's refresh button. Paint is estimated with
// two animation frames. Pointer latency starts at synthetic event dispatch.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const { chromium } = createRequire(import.meta.url)(process.env.UI_PLAYWRIGHT_MODULE || 'playwright');
const [before, after, pairs = '5'] = process.argv.slice(2);
assert.ok(before && after && Number.isInteger(+pairs) && +pairs > 0);
const origin = 'http://127.0.0.1:17392';
const to = '2026-11-07T00:00:00.000Z';
const sizes = [10, 100, 1000];
const viewport = {width:1280, height:800};

// Prepare identical serialized payloads in the page before measuring. A 90k
// point response should not include the cost of Playwright's wire protocol.
function install({size, to}) {
  const day = days => new Date(Date.parse(to)-days*86400000).toISOString();
  const from = day(90);
  const ids = Array.from({length:size}, (_,i) => i+1);
  const identity = ids.map(id => ({
    id, name:'Fixture '+id, host:'machine-'+id+'.invalid', port:2112, metrics_path:'/metrics',
    enabled:true, status:'ok', last_ok_at:to, consecutive_failures:0, colour:'s-'+(id%16+1),
  }));
  const points = Array.from({length:90}, (_,i) => ({
    t:day(90-i), to:day(89-i), partial:false, opens:1, trapped_seconds:10+i%2,
    bytes_sent:20, coverage:'complete', observed_seconds:86400,
  }));
  function replies(change) {
    const machines = identity.map(m => ({
      ...m, trapped_now:m.id===1?change:0, activity:Array(11).fill(1).concat(m.id===1?1+change:1),
      activity_coverage:Array(12).fill('complete'),
    }));
    const series = machines.map(m => ({machine_id:m.id,machine_name:m.name,points}));
    series[0].points = [...points.slice(0,-1), {...points.at(-1),trapped_seconds:11+change,opens:1+change}];
    const country = {country:'Germany', country_code:'DE', country_key:'code:DE'};
    const place = {...country, connections:100+change, attackers:1, trapped_seconds:1000+change};
    const rows = machines.slice(0,5).map((m,i) => ({
      machine_id:m.id, machine_name:m.name, ip:'192.0.2.'+m.id, first_seen:from,
      last_seen:day(1), last_observed_at:day(1), last_measured_activity_at:day(1),
      status:i===0 && change?'trapped':'gave_up', connections:i===0?place.connections:100-i,
      trapped_seconds:i===0?place.trapped_seconds:1000-i, ...(i===0?country:{}),
    }));
    const overview = {
      from,to, machine_count:size, unique_attackers:size, countries:1, trapped_now:change,
      time_wasted_seconds:1000*size+change, bytes_sent:2000*size,
      geography:{rows:size,country_ips:1,country_rows:1,coordinate_ips:1,coordinate_rows:1},
      headline:{machine_ids:ids, opens:size*90+change, trapped_seconds:size*945+change,
        bytes_sent:size*1800, incomplete:false, uncertain:false, comparable:true},
      activity:{evaluated_at:to,threshold_seconds:600,oldest_success_at:to,newest_success_at:to,
        failed_latest_scrapes:0,unobserved_machines:0,disabled_machines:0},
    };
    const body = {
      session:{username:'fixture',must_change_password:false}, settings:{scrape_interval_seconds:300},
      identity,machines,overview,timeseries:{from,to,bucket_seconds:86400,series},
      attackers:{from,to,page:1,per_page:5,rows}, 'geo/countries':[place], 'geo/points':[{...place,lat:50,lon:10}],
    };
    return Object.fromEntries(Object.entries(body).map(([key,value])=>[key,JSON.stringify(value)]));
  }
  const payloads = [replies(0),replies(1)];
  const tasks = [];
  const taskObserver = new PerformanceObserver(list => tasks.push(...list.getEntries()));
  taskObserver.observe({entryTypes:['longtask']});
  const now = () => performance.now();
  const frame = () => new Promise(resolve=>requestAnimationFrame(resolve));
  const find = selector => document.querySelector(selector);
  let change = 0, step;
  window.fetch = async path => {
    const url = new URL(path,location.href);
    const name = url.searchParams.get('view')==='identity'?'identity':url.pathname.slice(5);
    const body = payloads[change][name];
    if (!body || url.origin!==location.origin || !url.pathname.startsWith('/api/')) throw Error('Unexpected request');
    const response = new Response(body,{headers:{'Content-Type':'application/json'}});
    if (step) {
      const request = step.requests[name] = {fetch:now()-step.start,bytes:body.length};
      const json = response.json.bind(response);
      response.json = async () => {
        const result = await json();
        request.decoded = now()-step.start;
        return result;
      };
    }
    return response;
  };
  window.accepted = (name, paint) => {
    if (!step) return paint();
    const panel = step.panels[name] = {accepted:now()-step.start};
    paint();
    panel.commit = now()-step.start;
  };
  window.measure = async phase => {
    const cards = [...document.querySelectorAll('.mcard')];
    const rows = [...document.querySelectorAll('#ov-top-table tbody tr')];
    const chart = find('.chart-hit'), map = find('.map-land');
    const button = find('#scope-refresh');
    change = Number(phase==='changed');
    step = {start:now(),requests:{},panels:{}};
    performance.mark('beginRefresh');
    await new Promise((resolve,reject) => {
      const cutoff = setTimeout(()=>reject(Error('Refresh timeout')),30000);
      let activity = false;
      const done = () => {
        if (activity && button.getAttribute('aria-busy')==='false') {
          clearTimeout(cutoff);
          observer.disconnect();
          resolve();
        }
      };
      const observer = new MutationObserver(done);
      observer.observe(button,{attributeFilter:['aria-busy']});
      document.addEventListener('machine-activity',()=>{activity=true;done();},{once:true});
      button.click();
    });
    await frame();
    await frame();
    step.paint = now()-step.start;
    performance.mark('endRefresh');
    step.removed = {cards:cards.filter(node=>!node.isConnected).length, rows:rows.filter(node=>!node.isConnected).length,
      chart:!chart.isConnected, map:!map.isConnected};
    tasks.push(...taskObserver.takeRecords());
    step.longTasks = tasks.filter(t=>t.startTime+t.duration>step.start).map(t=>t.duration);
    return step;
  };
  window.pointer = async () => {
    const hit = find('.chart-hit'), plot = find('.chart-plot'), cursor = find('.chart-cursor');
    hit.scrollIntoView({block:'center'});
    await frame();
    await frame();
    const rect = plot.getBoundingClientRect();
    let reads = 0, updates = 0, last;
    const bounds = plot.getBoundingClientRect.bind(plot);
    plot.getBoundingClientRect = () => { reads++; return bounds(); };
    const observer = new MutationObserver(records => { updates+=records.length; last=now(); });
    observer.observe(cursor,{attributeFilter:['x1']});
    const latencies = [], paints = [];
    // Four final buckets with alternating values and two repeat bursts.
    for (const burst of [[5,5,5,5],[5,5,5,5],[6,7,8,10],[11,12,14,15],[15,15,15,15],[16,17,19,20]]) {
      const start = now();
      last = null;
      burst.forEach((index,i) => hit.dispatchEvent(new PointerEvent('pointermove',{
        pointerType:'mouse', clientX:rect.left+rect.width*(index+i*.05)/89,
      })));
      await frame();
      await frame();
      if (last!==null) { latencies.push(last-start); paints.push(now()-start); }
      const bucket = burst.at(-1);
      if (Math.round(Number(cursor.getAttribute('x1'))*89/1000)!==bucket || find('.chart-tip').hidden ||
          find('.chart-tip-val').textContent!==(10+bucket%2)+'s')
        throw Error('Wrong hover bucket');
    }
    observer.disconnect();
    return {reads,updates,latencies,paints};
  };
}

// CDP's ScriptDuration alone misses promise continuations. Time the union of
// main-thread callbacks and microtask checkpoints, including synchronous DOM
// work. Layout and style can be nested, so these times are not additive.
function traceDurations(events) {
  const begin = events.find(e=>e.name==='beginRefresh');
  const end = events.find(e=>e.name==='endRefresh');
  const main = events.filter(e=>e.pid===begin.pid && e.tid===begin.tid && e.dur && e.ts<end.ts && e.ts+e.dur>begin.ts)
    .sort((a,b)=>a.ts-b.ts);
  function duration(...names) {
    let cursor = begin.ts, total = 0;
    for (const event of main) {
      if (!names.includes(event.name)) continue;
      const finish = Math.min(end.ts,event.ts+event.dur);
      total += Math.max(0,finish-Math.max(cursor,event.ts));
      cursor = Math.max(cursor,finish);
    }
    return total/1000;
  }
  const script = duration('RunMicrotasks','FunctionCall','EventDispatch');
  assert.ok(script>0);
  return {script, layout:duration('Layout'), style:duration('UpdateLayoutTree')};
}

async function trial(browser, size, variant, pair) {
  const context = await browser.newContext({viewport,locale:'en-US',timezoneId:'UTC',colorScheme:'dark',reducedMotion:'reduce',serviceWorkers:'block'});
  try {
    const root = variant==='before'?before:after;
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror',error=>errors.push(error.message));
    await page.addInitScript(install,{size,to});
    await context.route('**/*',async route => {
      const url = new URL(route.request().url());
      const name = url.pathname.slice(1)||'index.html';
      if (url.origin!==origin || !/^[a-z-]+\.(html|css|js|png)$/.test(name)) return route.abort();
      if (name!=='overview.js') return route.fulfill({path:join(root,name)});
      const source = await readFile(join(root,name),'utf8');
      const needle = 'paint(data); state.success(data, scope);';
      assert.equal(source.split(needle).length,2);
      const mark = "window.accepted(state===summaryState?'summary':state===topState?'top':state===chartState?'chart':state===pointsState?'points':'countries',()=>paint(data)); state.success(data, scope);";
      return route.fulfill({body:source.replace(needle,mark),contentType:'text/javascript'});
    });
    await page.goto(origin+'/#/overview?window=90d&as_of='+to);
    await page.waitForFunction(size=>document.querySelectorAll('.mcard-check:checked').length===size &&
      document.querySelectorAll('.chart-svg .area').length===size && document.querySelector('.map-land') &&
      document.querySelectorAll('#ov-top-table tbody tr').length===5,size);
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    const cdp = await context.newCDPSession(page);
    const run = {pair,size,variant};
    const events = [];
    cdp.on('Tracing.dataCollected',({value})=>events.push(...value));
    for (const phase of ['unchanged','changed']) {
      events.length = 0;
      await cdp.send('Tracing.start',{categories:'devtools.timeline,v8.execute,blink.user_timing'});
      const step = run[phase] = await page.evaluate(phase=>window.measure(phase),phase);
      const done = new Promise(resolve=>cdp.once('Tracing.tracingComplete', resolve));
      await cdp.send('Tracing.end');
      await done;
      Object.assign(step,traceDurations(events));
      assert.equal(Object.keys(step.panels).length,5);
      assert.equal(Object.keys(step.requests).length,7);
      const delta = Number(phase==='changed');
      assert.equal(await page.locator('.mcard-num').first().textContent(),String(delta));
      assert.match(await page.locator('#ov-chart tbody tr:last-child td:first-of-type').textContent(),new RegExp('^'+(11+delta)+'s recorded'));
      assert.equal(await page.locator('#ov-top-table tbody tr:first-child td:nth-last-child(2)').textContent(),String(100+delta));
      assert.match(await page.locator('.map-bubble').getAttribute('aria-label'),new RegExp((100+delta)+' cumulative'));
    }
    run.pointer = await page.evaluate(()=>window.pointer());
    assert.deepEqual(errors,[]);
    return run;
  } finally { await context.close(); }
}

const browser = await chromium.launch({headless:true});
try {
  console.log(JSON.stringify({browser:browser.version(),node:process.version,viewport,to,sizes,pairs:+pairs,
    mode:'mock JSON, frozen 90d, all selected, 24 synthetic moves in 6 bursts',units:'ms'}));
  for (let pair=1; pair<=+pairs; pair++) {
    for (const size of sizes) {
      for (const variant of pair%2?['before','after']:['after','before']) {
        const run = await trial(browser,size,variant,pair);
        console.log(JSON.stringify(run,(_,v)=>typeof v==='number'?Math.round(v*1000)/1000:v));
      }
    }
  }
} finally { await browser.close(); }
