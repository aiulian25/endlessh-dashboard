import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
// Optional offline module path; normal installs use the exactly pinned dev dependency.
const playwrightPath = process.env.UI_PLAYWRIGHT_MODULE || 'playwright';
const { chromium } = require(playwrightPath);
assert.equal(require(playwrightPath + '/package.json').version, '1.62.1');
const webRoot = resolve(process.env.UI_WEB_ROOT || fileURLToPath(new URL('../web', import.meta.url)));
const machine = (id) => ({ id, name: `Fixture ${id}`, host: '192.0.2.1', port: 2112, metrics_path: '/metrics', enabled: true, status: 'ok', trapped_now: 2, consecutive_failures: 0, activity: [], colour: 'm0' });
const identity = ({trapped_now, activity, activity_coverage, collection, ...row}) => row;
// The same rule as the server's readPort, so a bookmark the API refuses is refused here.
const canonicalPort = port => port==='unknown' || (/^[1-9]\d{0,4}$/.test(port) && Number(port)<=65535);
// The country breakdown carries no coordinates; only map points do.
const countryOf = ({lat, lon, ...row}) => row;
const isIdentity = u => u.pathname==='/api/machines' && u.searchParams.get('view')==='identity';
const isActivity = u => u.pathname==='/api/machines' && u.method==='GET' && !isIdentity(u);
const pageData = (ip = '192.0.2.2', extra = {}) => ({ total: 2, distinct_ips: 2, page: 1, per_page: 50, rows: [{ ip, machine_id: 1, machine_name: 'Fixture 1', connections: 2, trapped_seconds: 3, status: 'trapped' }], ...extra });
const series = (value) => ({ from: '2026-11-06T00:00:00Z', to: '2026-11-07T00:00:00Z', bucket_seconds: 86400, series: [{machine_id: 1, machine_name:'Fixture 1', points:[{t:'2026-11-06T00:00:00Z', opens:value, trapped_seconds:value, bytes_sent:0}]}] });
// Field names of the real API's responses, written by the Go test
// TestBrowserFixtureFieldNamesMatchTheAPI. A fake response may leave fields
// out; it may not invent one the API does not send.
const apiShapes = JSON.parse(await readFile(new URL('./api-shapes.json', import.meta.url), 'utf8'));
function unknownFields(path, body) {
  const known = apiShapes[path];
  if (!known) return [];
  const found = new Set();
  (function walk(value) {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) { if (!known.includes(key)) found.add(key); walk(inner); }
  })(body);
  return [...found];
}
function deferred() { let resolve; const promise = new Promise(r => {resolve=r;}); return {promise,resolve}; }

async function fixture(t, hash = '#/overview', options = {}) {
  const held = [];
  const requests = [];
  const pending = [];
  const shapeErrors = new Set();
  const checkShape = (path, body) => { for (const field of unknownFields(path, body)) shapeErrors.add(`${path} fixture sends "${field}", which the API does not`); };
  const server = createServer(async (req,res) => {
    try {
      const url = new URL(req.url,'http://fixture');
      if (url.pathname.startsWith('/api/')) {
        url.method=req.method;url.requestId=req.headers['x-ui-test-request'];url.csrfToken=req.headers['x-csrf-token'];requests.push(url);
        if(held.some(h=>h.transportFailure&&h.id===url.requestId)){res.destroy();return;}
        const match = held.find(h => !h.taken && h.match(url));
        if (match) {
          match.taken=true;match.id=req.headers['x-ui-test-request'];match.seen.resolve(); pending.push(match);
          const result=await match.response.promise;
          if(result.networkError){match.transportFailure=true;res.destroy();return;}
          if((result.status||200)===200)checkShape(url.pathname,result.body);
          res.writeHead(result.status || 200, {'Content-Type':'application/json',...result.headers});res.end(JSON.stringify(result.body));return;
        }
        let body;
        if(url.pathname==='/api/timeseries'&&url.searchParams.has('port')&&!canonicalPort(url.searchParams.get('port'))){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'port must be 1..65535 in canonical form, or unknown for an absent label',field:'port'}));return;}
        switch(url.pathname) {
          case '/api/login': case '/api/session': body={username:'fixture',csrf_token:'fixture-token',must_change_password:false};break;
          case '/api/machines':
            body=[machine(1),{...machine(2),...(options.disabled?{enabled:false,status:'disabled'}:{})}];
            if(isIdentity(url))body=body.map(identity);
            break;
          case '/api/machines/test': body=options.probe;break;
          case '/api/settings': body={scrape_interval_seconds:300,...options.settings};break;
          case '/api/overview': body={unique_attackers: 2,countries:1,machine_count:2,trapped_now:2};break;
          case '/api/ports': body={collection_started_at:options.portRows?'2026-11-06T00:00:00Z':null,available:Boolean(options.portRows),rows:options.portRows || []};break;
          case '/api/timeseries': body=options.portRows ? series(url.searchParams.get('port')==='22'?30:url.searchParams.get('port')==='2222'?70:url.searchParams.has('port')?0:100) : series(url.searchParams.get('machines')==='1'?333:url.searchParams.get('window')==='7d'?222:111);break;
          case '/api/attackers':
            if (options.undated && url.searchParams.get('status')==='unknown') {
              const rows=url.searchParams.get('basis')==='observed' ? [options.undated] : [];
              body=pageData(undefined,{total:rows.length,distinct_ips:rows.length,rows});
            } else body=pageData('192.0.2.2',{total:options.total??2,page:Number(url.searchParams.get('page'))||1});
            if(url.searchParams.get('counts')==='0'){delete body.total;delete body.distinct_ips;}
            break;
          case '/api/attackers/countries': body=[{country:'Germany',country_key:'code:DE',country_code:'DE',count:2}];break;
          case '/api/geo/points': case '/api/geo/countries': case '/api/backups': body=[];break;
          case '/api/logout': body={};break;
          case '/api/backups/previous': if(!options.previous){res.writeHead(204);res.end();return;} body=options.previous;break;
          case '/api/backups/previous/restore': body={message:'Undo staged.'};break;
          case '/api/review': body=options.review?.year===Number(url.searchParams.get('year')) ? options.review : {year:Number(url.searchParams.get('year')),days:[]};break;
          default: res.writeHead(404);res.end();return;
        }
        if(options.portRows && url.pathname==='/api/timeseries') {
          const port=url.searchParams.get('port');
          for(const entry of body.series)for(const point of entry.points){
            point.bytes_sent=point.opens*10;
            if(port)point.available=options.portRows.some(row=>row.port===port);
            if(point.available===false)point.opens=point.trapped_seconds=point.bytes_sent=null;
          }
        }
        checkShape(url.pathname,body);
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(body));return;
      }
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const path=resolve(webRoot,name);if(!path.startsWith(webRoot+'/')) {res.writeHead(403);res.end();return;}
      const content=await readFile(path);
      res.writeHead(200,{'Content-Type':({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png'})[extname(path)] || 'text/plain'});res.end(content);
    } catch { if(!res.headersSent)res.writeHead(500);res.end(); }
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{for(const p of pending)p.response.resolve({body:{}});server.closeAllConnections();await new Promise(r=>server.close(r));});
  const browser=await chromium.launch({headless:true});t.after(()=>browser.close());
  const context=await browser.newContext({hasTouch:!!options.touch,isMobile:!!options.touch,colorScheme:options.theme || 'dark',reducedMotion:'reduce',viewport:options.viewport || {width:1280,height:720}});const page=await context.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>{
    window.__unhandled=[];addEventListener('unhandledrejection',e=>window.__unhandled.push(String(e.reason)));
    // Simulate a transport that cannot cancel: generation/signal checks must
    // still reject stale completed successes, errors and 401s.
    const nativeFetch=window.fetch;let id=0;window.__responses=[];
    window.fetch=async(input,init={})=>{
      const requestId=String(++id);
      try {
        const response=await nativeFetch(input,{...init,signal:undefined,headers:{...init.headers,'X-UI-Test-Request':requestId}});
        await response.clone().text();
        return response;
      } finally { window.__responses.push(requestId); }
    };
  });
  const origin=`http://127.0.0.1:${server.address().port}`;
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin ? route.continue() : route.abort());
  function hold(match){const item={match,seen:deferred(),response:deferred()};held.push(item);return item;}
  async function start(){await page.goto(origin+'/'+hash);}
  async function respond(item,result){
    item.response.resolve(result);
    await page.waitForFunction(id=>window.__responses.includes(id),item.id);
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(r)));
  }
  async function clean(){assert.deepEqual([...shapeErrors],[]);assert.deepEqual(errors,[]);assert.deepEqual(await page.evaluate(()=>window.__unhandled),[]);}
  async function tick(){await page.evaluate(()=>{document.activeElement?.blur();document.dispatchEvent(new Event('visibilitychange'));});}
  return {page,start,hold,requests,clean,respond,tick};
}

const checkedAt = '2026-11-07T00:00:00Z';
function healthSummary(count, activity = {}) {
  return {machine_count:count, trapped_now:0, unique_attackers:0, countries:0, time_wasted_seconds:0, bytes_sent:0,
    activity:{evaluated_at:checkedAt, threshold_seconds:30, oldest_success_at:checkedAt, newest_success_at:checkedAt,
      failed_latest_scrapes:0, unobserved_machines:0, disabled_machines:0, ...activity}};
}

function headline(values = {}) {
  return {...healthSummary(2), from:series(0).from, to:checkedAt,
    headline:{machine_ids:[1,2],opens:2880,bytes_sent:1024,trapped_seconds:90,
      incomplete:false,uncertain:false,comparable:true,...values}};
}

test('startup: delayed activity and chart do not gate readings or the next refresh', {timeout:15000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1,2&window=24h&as_of='+checkedAt);
  const {page}=f;
  const sidebar=f.hold(isActivity);
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  const summary=f.hold(u=>u.pathname==='/api/overview');
  await f.start();
  await page.locator('#ov-top-table tbody').waitFor({timeout:3000});
  assert.ok(sidebar.taken && chart.taken && summary.taken);
  assert.equal(await page.locator('.mcard-num').first().innerText(),'—');
  await f.respond(summary,{body:headline()});
  const stats=page.locator('#ov-stats');
  assert.match(await stats.innerText(),/2,?880.*2 opens\/min.*\+1m 30s.*\+1\.0 KB/is);
  assert.equal(await page.locator('#ov-summary-state').isVisible(),false);
  assert.equal(await page.locator('#ov-chart svg').count(),0);
  const previous=f.hold(u=>u.pathname==='/api/timeseries' && Date.parse(u.searchParams.get('as_of'))===Date.parse(series(0).from));
  await stats.getByRole('button',{name:'Compare previous period'}).click();
  await previous.seen.promise;
  await f.respond(previous,{body:opensDay([1,1],true)});
  assert.match(await stats.innerText(),/\+2,?878 opens/);
  await f.respond(chart,{status:503,body:{error:'Chart delayed'}});
  assert.equal(await page.locator('#ov-chart-state button').isVisible(),true);
  assert.equal(await page.locator('#ov-summary-state').isVisible(),false);
  const retry=f.hold(u=>u.pathname==='/api/timeseries');
  await page.locator('#ov-chart-state button').click();
  await retry.seen.promise;
  await f.respond(retry,{body:opensDay([720,2160])});
  assert.equal(f.requests.filter(u=>u.pathname==='/api/overview').length,1);
  assert.match(await stats.innerText(),/\+2,?878 opens/);

  const next=f.hold(u=>u.pathname==='/api/overview');
  const slow=f.hold(u=>u.pathname==='/api/timeseries');
  await f.tick();
  await Promise.all([next.seen.promise,slow.seen.promise]);
  await f.respond(next,{body:headline({opens:0,incomplete:true,uncertain:true,comparable:false})});
  assert.equal(await stats.locator('.stat-value').first().innerText(),'—');
  assert.match(await stats.innerText(),/0 recorded.*incomplete coverage.*timing uncertain/is);
  assert.equal(await stats.getByRole('button').count(),0);
  assert.equal(f.requests.filter(isIdentity).length,2);
  assert.equal(f.requests.filter(isActivity).length,1);
  await f.respond(slow,{body:opensDay([0,0])});
  await f.respond(sidebar,{body:[{...machine(1),trapped_now:12},machine(2)]});
  assert.equal(await page.locator('.mcard-num').first().innerText(),'12');
  assert.equal(await stats.locator('.stat-value').first().innerText(),'—');
  await f.clean();
});

test('startup: enrichment failure and retry update machine health without reloading detail panels', {timeout:12000}, async t=>{
  const f=await fixture(t,'#/machines/1?port=22',{portRows});
  const {page}=f;
  const sidebar=f.hold(isActivity);
  const list=f.hold(isIdentity);
  const row={...machine(1),last_ok_at:checkedAt,last_scrape_at:checkedAt,
    collection:{baseline:true,sampled:true,measured_growth:true,undated_ips:false}};
  await f.start();await list.seen.promise;
  await f.respond(list,{body:[identity(row)]});
  await page.locator('#md-ports tbody').waitFor({timeout:3000});
  await page.locator('#md-table tbody').waitFor();
  await page.locator('#md-chart svg').waitFor();
  const count=page.locator('#md-health .stat-value').first();
  assert.equal(await count.innerText(),'—');
  await f.respond(sidebar,{status:503,body:{error:'History unavailable'}});
  assert.match(await page.locator('#side-activity-state').innerText(),/History unavailable/);
  assert.equal(await page.locator('#side-refresh-state').isVisible(),false);
  assert.equal(await page.locator('#md-port').inputValue(),'22');
  const before=f.requests.length;
  const retry=f.hold(isActivity);
  await page.locator('#side-activity-state button').click();
  await retry.seen.promise;
  await f.respond(retry,{body:[row]});
  assert.equal(await count.innerText(),'2');
  assert.match(await page.locator('#md-health').innerText(),/Growth recorded/i);
  assert.equal(await page.locator('#side-activity-state').isVisible(),false);
  assert.deepEqual(f.requests.slice(before).map(u=>u.pathname),['/api/machines']);
  await f.clean();
});

test('startup: route import overlaps identity and the latest link owns the first scoped reads', {timeout:12000}, async t=>{
  const f=await fixture(t);
  const {page}=f;
  const list=f.hold(isIdentity);
  const module=page.waitForResponse(response=>new URL(response.url()).pathname==='/overview.js',{timeout:3000});
  await f.start();
  await Promise.all([module,list.seen.promise]);
  await page.locator('[data-route="attackers"]').click();
  await page.evaluate(()=>{location.hash='#/attackers?machines=2,7&window=7d';});
  await f.respond(list,{body:[identity(machine(1)),{...identity(machine(2)),enabled:false,status:'disabled'}]});
  await page.locator('#attackers-table tbody').waitFor();
  assert.equal(f.requests.some(u=>u.pathname==='/api/overview'),false);
  const panels=f.requests.filter(u=>u.pathname.startsWith('/api/attackers'));
  assert.equal(panels.length,2);
  assert.ok(panels.every(u=>u.searchParams.get('machines')==='2' && u.searchParams.get('window')==='7d'));
  assert.equal(f.requests.filter(isIdentity).length,1);
  await f.clean();
});

test('startup: summary retries keep a pending chart and reject an obsolete headline', {timeout:12000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1,2&window=24h&as_of='+checkedAt);
  const {page}=f;
  const old=f.hold(u=>u.pathname==='/api/overview');
  await f.start();await old.seen.promise;
  const fail=f.hold(u=>u.pathname==='/api/overview');
  const slow=f.hold(u=>u.pathname==='/api/timeseries'&&u.searchParams.get('window')==='7d');
  await page.locator('#scope-range [data-window="7d"]').click();
  await Promise.all([fail.seen.promise,slow.seen.promise]);
  await f.respond(fail,{status:503,body:{error:'Summary delayed'}});
  const retry=f.hold(u=>u.pathname==='/api/overview');
  const before=f.requests.length;
  await page.locator('#ov-summary-state button').click();await retry.seen.promise;
  await f.respond(retry,{body:{...headline({opens:77}),from:'2026-10-31T00:00:00Z'}});
  const value=page.locator('#ov-stats .stat-value').first();
  assert.equal(await value.innerText(),'77');
  assert.deepEqual(f.requests.slice(before).map(u=>u.pathname),['/api/overview']);
  await f.respond(old,{body:headline()});
  await f.respond(slow,{body:series(77)});
  assert.equal(await value.innerText(),'77');
  assert.match(await page.locator('#ov-stats').innerText(),/frozen 7d/i);
  assert.equal(await page.locator('#ov-chart svg').count(),1);
  await f.clean();
});

test('startup: deleting selected disabled history cancels obsolete activity and preserves None', {timeout:12000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=2&window=7d',{disabled:true});
  const {page}=f;
  const old=f.hold(isActivity);
  await f.start();
  await page.locator('#attackers-table tbody').waitFor({timeout:3000});
  assert.match(await page.locator('#scope-summary').innerText(),/disabled history/);
  assert.equal(f.requests.find(u=>u.pathname==='/api/attackers').searchParams.get('machines'),'2');
  const list=f.hold(isIdentity);
  const fresh=f.hold(isActivity);
  await f.tick();await list.seen.promise;
  await f.respond(list,{body:[identity(machine(1))]});
  await page.locator('#scope-empty').waitFor();
  await fresh.seen.promise;
  await f.respond(fresh,{body:[machine(1)]});
  await f.respond(old,{body:[{...machine(1),trapped_now:999},machine(2)]});
  assert.equal(await page.locator('.mcard-num').innerText(),'2');
  assert.equal(await page.locator('.mcard-check:checked').count(),0);
  assert.equal(scopeQuery(page).machines,'0');
  await page.locator('#scope-refresh').click();
  await page.locator('#scope-refresh[aria-busy=false]').waitFor();
  assert.equal(await page.locator('.mcard-check').count(),2);
  assert.equal(await page.locator('.mcard-check:checked').count(),0);
  assert.equal(f.requests.filter(u=>u.pathname==='/api/attackers').length,1);
  assert.equal(scopeQuery(page).machines,'0');
  await f.clean();
});

test('startup: late sidebar activity after navigation and login cannot affect the new session', {timeout:12000}, async t=>{
  const f=await fixture(t);
  const {page}=f;
  const old=f.hold(isActivity);
  await f.start();
  await page.locator('#ov-stats .stat-value').first().waitFor({timeout:3000});
  await page.locator('[data-route="machines"]').click();
  await page.locator('#machines-card tbody').waitFor();
  assert.equal(await page.locator('#machines-card .num a').first().innerText(),'—');
  assert.equal(f.requests.filter(isActivity).length,1);
  await page.locator('#logout-btn').click();
  await page.locator('#login-user').fill('fixture');
  await page.locator('#login-pass').fill('fixture-password');
  await page.locator('#login-form button[type=submit]').click();
  await page.locator('#machines-card .num a').filter({hasText:/^2$/}).first().waitFor({timeout:3000});
  await f.respond(old,{status:401,body:{error:'Earlier session'}});
  assert.equal(await page.locator('#app').isVisible(),true);
  assert.equal(await page.locator('#machines-card .num a').first().innerText(),'2');
  await f.clean();
});

test('overview: collection health identifies overlapping problems and respects selection', {timeout:20000}, async t=>{
  const f=await fixture(t);
  await f.page.clock.setFixedTime(new Date(checkedAt));
  const machines=f.hold(u=>u.pathname==='/api/machines');
  const summary=f.hold(u=>u.pathname==='/api/overview');
  const old='2026-11-06T23:50:00Z';
  const disabled='2026-10-01T00:00:00Z';
  await f.start();
  await machines.seen.promise;
  await f.respond(machines,{body:[
    {...machine(1),last_ok_at:checkedAt,trapped_now:0},
    {...machine(2),last_ok_at:null,status:'never_scraped',consecutive_failures:1},
    {...machine(3),last_ok_at:disabled,enabled:false,status:'disabled'},
    {...machine(4),last_ok_at:old,status:'stale'},
    {...machine(5),last_ok_at:checkedAt,status:'degraded',consecutive_failures:1},
  ]});
  await summary.seen.promise;
  await f.respond(summary,{body:healthSummary(5,{oldest_success_at:disabled,failed_latest_scrapes:2,unobserved_machines:1,disabled_machines:1})});
  await f.page.locator('#ov-stats .stat-value').first().waitFor();
  const health=f.page.locator('#ov-health');
  assert.equal(await health.isVisible(),true);
  const text=await health.innerText();
  assert.match(text,/1 of 5 reporting recently/i);
  assert.match(text,/2 (latest )?scrapes failed/i);
  assert.match(text,/1 never observed/i);
  assert.match(text,/1 disabled/i);
  assert.match(text,/1 stale/i);
  assert.match(text,/oldest success.*10m/i);
  await health.locator('summary').click();
  assert.match(await health.innerText(),/Fixture 2.*failed.*never observed/i);
  assert.match(await health.innerText(),/Fixture 3.*disabled/i);
  assert.match(await health.innerText(),/Fixture 4.*stale/i);
  assert.match(await health.innerText(),/Fixture 5.*failed/i);
  await f.page.setViewportSize({width:360,height:800});
  assert.equal(await health.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth),true);
  await f.page.setViewportSize({width:1280,height:720});
  const narrowed=f.hold(u=>u.pathname==='/api/overview'&&u.searchParams.get('machines')==='1,2,4,5');
  await f.page.locator('.mcard-check[value="3"]').uncheck();
  await narrowed.seen.promise;
  await f.respond(narrowed,{body:healthSummary(4,{oldest_success_at:old,failed_latest_scrapes:2,unobserved_machines:1})});
  assert.match(await health.innerText(),/1 of 4 reporting recently/i);
  assert.match(await f.page.locator('#scope-bar').innerText(),/auto-refresh paused/i);
  assert.doesNotMatch(await health.textContent(),/Fixture 3/);
  await f.clean();
});

test('overview: collection health expires cached successes at the server cutoff and rejects inconsistent lists', {timeout:20000}, async t=>{
  const f=await fixture(t);
  const machines=f.hold(u=>u.pathname==='/api/machines');
  const summary=f.hold(u=>u.pathname==='/api/overview');
  await f.start();
  await machines.seen.promise;
  await f.respond(machines,{body:[{...machine(1),last_ok_at:checkedAt}]});
  await summary.seen.promise;
  await f.respond(summary,{body:healthSummary(1,{evaluated_at:'2026-11-07T00:00:30Z'})});
  await f.page.locator('#ov-stats .stat-value').first().waitFor();
  const health=f.page.locator('#ov-health');
  assert.match(await health.innerText(),/1 of 1 reporting recently/i);
  const range=async (window,activity)=>{
    const response=f.hold(u=>u.pathname==='/api/overview');
    await f.page.locator(`#scope-range [data-window="${window}"]`).click();
    await response.seen.promise;
    await f.respond(response,{body:healthSummary(1,activity)});
    await f.page.locator('#ov-summary-state').waitFor({state:'hidden'});
  };
  await range('7d',{evaluated_at:'2026-11-07T00:00:31Z'});
  assert.match(await health.innerText(),/0 of 1 reporting recently.*1 stale/is);
  assert.match(await f.page.locator('#ov-stats .stat').filter({hasText:'Recently active IPs'}).innerText(),/no recent reports/i);
  await range('30d',{evaluated_at:'2026-11-06T23:59:59Z'});
  assert.match(await health.innerText(),/0 of 1 reporting recently.*future timestamp/is);
  await range('24h',{evaluated_at:'2026-11-07T00:01:00Z',oldest_success_at:'2026-11-07T00:00:55Z',newest_success_at:'2026-11-07T00:00:55Z'});
  assert.match(await health.innerText(),/reporting count unavailable/i);
  assert.equal(f.requests.filter(u=>u.pathname==='/api/machines').length,1);
  await f.clean();
});

test('overview: collection health separates never observed from quiet and suspends refresh in a hidden tab', {timeout:20000}, async t=>{
  const f=await fixture(t);
  await f.page.clock.setFixedTime(new Date(checkedAt));
  const machines=f.hold(u=>u.pathname==='/api/machines');
  const summary=f.hold(u=>u.pathname==='/api/overview');
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  await f.start();
  await machines.seen.promise;
  await f.respond(machines,{body:[{...machine(1),last_ok_at:null,status:'never_scraped',trapped_now:0}]});
  await Promise.all([summary.seen.promise,chart.seen.promise]);
  await f.respond(summary,{body:healthSummary(1,{unobserved_machines:1,oldest_success_at:null,newest_success_at:null})});
  await f.respond(chart,{body:{series:[]}});
  const health=f.page.locator('#ov-health');
  assert.match(await health.innerText(),/0 of 1 reporting recently.*1 never observed.*oldest success.*none/is);
  const recent=f.page.locator('#ov-stats .stat').filter({hasText:'Recently active IPs'});
  assert.equal(await recent.locator('.stat-value').innerText(),'—');
  assert.match(await recent.innerText(),/no successful observations/i);
  const before=f.requests.filter(u=>u.pathname==='/api/machines').length;
  const hide=hidden=>f.page.evaluate(hidden=>{
    Object.defineProperty(document,'hidden',{value:hidden,configurable:true});
    document.dispatchEvent(new Event('visibilitychange'));
  },hidden);
  await hide(true);
  assert.match(await f.page.locator('#scope-bar').innerText(),/auto-refresh paused.*hidden/i);
  const resumed=f.hold(u=>u.pathname==='/api/machines');
  await hide(false);
  await resumed.seen.promise;
  assert.equal(f.requests.filter(u=>u.pathname==='/api/machines').length,before+1);
  assert.match(await f.page.locator('#scope-bar').innerText(),/auto-refresh on/i);
  await f.respond(resumed,{body:[machine(1)]});
  await f.clean();
});

test('overview: collection health distinguishes quiet zero, missing samples and uncertain recovery', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview',{theme:'light',viewport:{width:360,height:800}});
  await f.page.clock.setFixedTime(new Date(checkedAt));
  const load=async (coverage,value,extra={},action=f.tick)=>{
    const machines=f.hold(u=>u.pathname==='/api/machines');
    const summary=f.hold(u=>u.pathname==='/api/overview');
    const chart=f.hold(u=>u.pathname==='/api/timeseries');
    await action();
    await machines.seen.promise;
    await f.respond(machines,{body:[{...machine(1),last_ok_at:checkedAt,trapped_now:0}]});
    await Promise.all([summary.seen.promise,chart.seen.promise]);
    const data=series(value);
    Object.assign(data.series[0].points[0],{coverage,partial:true,...extra});
    await f.respond(summary,{body:healthSummary(1)});
    await f.respond(chart,{body:data});
  };
  await load('complete',0,{},f.start);
  const cards=f.page.locator('#ov-stats');
  const opens=cards.locator('.stat-value').first();
  assert.equal(await opens.innerText(),'0');
  assert.doesNotMatch(await cards.innerText(),/incomplete|unknown|uncertain/i);
  await load('unknown',0);
  assert.equal(await opens.innerText(),'—');
  assert.match(await cards.innerText(),/0 recorded/i);
  assert.match(await cards.innerText(),/incomplete|unknown/i);
  await load('incomplete',7);
  assert.equal(await opens.innerText(),'7');
  assert.match(await cards.innerText(),/incomplete/i);
  await load('complete',9,{uncertain_from:'2026-11-05T00:00:00Z',uncertain_to:checkedAt});
  assert.equal(await opens.innerText(),'9');
  assert.match(await cards.innerText(),/uncertain/i);
  await f.clean();
});

test('overview: newest range and labels survive an older success', {timeout:20000}, async t=>{
  const f=await fixture(t);const a=f.hold(u=>u.pathname==='/api/timeseries'&&u.searchParams.get('window')==='24h');
  await f.start();await a.seen.promise;
  await f.page.locator('#scope-range [data-window="7d"]').click();
  await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('222'));
  await f.respond(a,{body:series(111)});

  const text=await f.page.locator('#ov-stats').textContent();assert.match(text,/222/);assert.match(text,/last 7d/);assert.doesNotMatch(text,/111/);
  await f.clean();
});

test('machine selection disposes the older overview batch', {timeout:20000}, async t=>{
 const f=await fixture(t);const a=f.hold(u=>u.pathname==='/api/timeseries'&&u.searchParams.get('machines')==='1,2');await f.start();await a.seen.promise;
 await f.page.locator('.mcard-check[value="2"]').uncheck();
 await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('333'));
 await f.respond(a,{body:series(111)});
 assert.match(await f.page.locator('#ov-stats').textContent(),/333/);await f.clean();
});

const undated = {
  ...pageData('192.0.2.81').rows[0], country:'Germany',country_code:'DE',status:'unknown',
  first_seen:checkedAt,last_observed_at:checkedAt,last_seen:checkedAt,last_measured_activity_at:null,has_undated_history:true,
};
test('attackers: unknown activity switches rows and countries to the same observation range', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=1&window=7d&q=192.0.2&country_key=code%3ADE&sort=connections&order=asc&page=2',{undated,total:100});
  await f.page.clock.setFixedTime(new Date('2026-11-07T12:00:00Z'));
  await f.start();
  await f.page.locator('#attackers-table tbody tr').waitFor();
  await f.page.locator('#attackers-country option[value="code:DE"]').waitFor({state:'attached'});
  const basis=f.page.locator('#attackers-basis');
  const status=f.page.locator('#attackers-status');
  const scope=f.page.locator('#attackers-scope');
  assert.equal(await basis.inputValue(),'activity');
  const before=f.requests.length;
  await status.selectOption('unknown');
  assert.equal(await basis.inputValue(),'observed');
  await f.page.locator('#attackers-table').getByText(undated.ip,{exact:true}).waitFor();
  assert.match(await f.page.locator('#attackers-table tbody').innerText(),/Activity time unknown/);
  assert.match(await scope.innerText(),/no measured activity date.*exporter observation/i);
  assert.equal(await basis.locator('option[value="activity"]').isDisabled(),true);
  const params=new URL(f.page.url()).hash.split('?')[1];
  const expected={machines:'1',window:'7d',q:'192.0.2',country_key:'code:DE',sort:'connections',order:'asc',page:'1',status:'unknown',basis:'observed'};
  assert.deepEqual(Object.fromEntries(new URLSearchParams(params)),expected);
  await f.page.locator('#attackers-country-state').waitFor({state:'hidden'});
  const calls=f.requests.slice(before);
  assert.deepEqual(calls.map(u=>u.pathname).sort(),['/api/attackers','/api/attackers/countries']);
  const rows=calls.find(u=>u.pathname==='/api/attackers').searchParams;
  for (const [key,value] of Object.entries(expected)) assert.equal(rows.get(key),value,key);
  assert.ok(rows.get('as_of'));
  for (const key of ['basis','machines','window','as_of']) assert.equal(calls[0].searchParams.get(key),calls[1].searchParams.get(key));

  await status.selectOption('');
  assert.equal(await basis.inputValue(),'observed');
  assert.equal(await basis.locator('option[value="activity"]').isDisabled(),false);
  assert.doesNotMatch(await scope.innerText(),/no measured activity date/i);
  await f.page.locator('#attackers-table').getByText('192.0.2.2',{exact:true}).waitFor();
  assert.equal(f.requests.filter(u=>u.pathname==='/api/attackers/countries').length,2);
  await basis.selectOption('activity');
  await f.page.locator('#attackers-row-state').waitFor({state:'hidden'});
  assert.equal(f.requests.filter(u=>u.pathname==='/api/attackers').at(-1).searchParams.get('basis'),'activity');
  assert.match(f.page.url(),/basis=activity/);
  assert.doesNotMatch(f.page.url(),/status=unknown/);
  assert.match(await scope.innerText(),/measured counter/i);
  await f.clean();
});

test('attackers: unknown activity repairs old links before loading and preserves valid observed pages', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?status=unknown&basis=activity&page=3',{undated,viewport:{width:360,height:800}});
  await f.page.clock.setFixedTime(new Date('2026-11-07T12:00:00Z'));
  await f.start();
  await f.page.locator('#attackers-foot').waitFor();
  assert.equal(await f.page.locator('#attackers-basis').inputValue(),'observed');
  assert.match(f.page.url(),/basis=observed/);
  assert.match(f.page.url(),/page=1/);
  assert.match(await f.page.locator('#attackers-scope').innerText(),/exporter observation/i);
  assert.equal(await f.page.locator('#attackers-scope').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  for (const select of ['#attackers-basis','#attackers-status']) {
    assert.ok(await f.page.locator(select).evaluate(el=>{
      const ctx=document.createElement('canvas').getContext('2d');
      const style=getComputedStyle(el);
      ctx.font=style.font;
      return ctx.measureText(el.selectedOptions[0].label).width+parseFloat(style.paddingLeft)+parseFloat(style.paddingRight)<=el.clientWidth;
    }),select+' should show its full selection at 360px');
  }
  for (const suffix of ['page=3','basis=observed&page=2']) {
    const next=f.hold(u=>u.pathname==='/api/attackers');
    await f.page.evaluate(s=>{location.hash='#/attackers?status=unknown&'+s;},suffix);
    await next.seen.promise;
    const params=f.requests.filter(u=>u.pathname==='/api/attackers').at(-1).searchParams;
    assert.equal(params.get('page'),suffix.includes('observed')?'2':'1');
    await f.respond(next,{body:pageData(undefined,{rows:[undated],page:Number(params.get('page'))})});
  }
  for (const call of f.requests.filter(u=>u.pathname.startsWith('/api/attackers'))) assert.equal(call.searchParams.get('basis'),'observed');
  await f.clean();
});

test('pagination: Next, Prev and browser Back preserve the filtered numbered page and frozen cutoff', {timeout:15000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=1&window=7d&as_of='+checkedAt+'&q=192&country_key=code%3ADE&status=trapped&basis=observed&sort=connections&order=asc&page=2',{total:150});
  const {page}=f;
  await f.start();
  const foot=page.locator('#attackers-foot');
  await foot.waitFor();
  const scope=scopeQuery(page);
  const params=Object.fromEntries(attackerRead(f));
  assert.equal(params.page,'2');
  assert.equal(Date.parse(params.as_of),Date.parse(checkedAt));
  for (const [button,target] of [['next','3'],['prev','2']]) {
    await foot.locator('[data-'+button+']').click();
    await page.locator('[data-next]:'+(target==='3'?'disabled':'enabled')).waitFor();
    assert.deepEqual(scopeQuery(page),{...scope,page:target});
    assert.deepEqual(Object.fromEntries(attackerRead(f)),{...params,page:target});
  }
  await page.locator('#attackers-table a[href^="#/machines/"]').first().click();
  await page.locator('#md-table tbody').waitFor();
  await page.goBack();
  await foot.waitFor();
  assert.deepEqual(scopeQuery(page),scope);
  assert.deepEqual(Object.fromEntries(attackerRead(f)),params);
  await f.clean();
});

test('pagination: failed Next keeps the visible page and cannot skip a page on retry', {timeout:15000}, async t=>{
  const f=await fixture(t,'#/attackers?page=2',{total:200});
  const {page}=f;
  await f.start();
  const next=page.locator('[data-next]');
  const failed=f.hold(u=>u.pathname==='/api/attackers' && u.searchParams.get('page')==='3');
  await next.click();
  await failed.seen.promise;
  await f.respond(failed,{status:503,body:{error:'Try later'}});
  assert.match(await page.locator('#attackers-row-state').innerText(),/page 3.*Try later.*page 2/is);
  assert.match(await page.locator('#attackers-foot').innerText(),/Showing 51–51 of 200/);
  assert.equal(await next.evaluate(el=>el===document.activeElement),true);
  await next.press('Enter');
  await page.locator('#attackers-row-state').waitFor({state:'hidden'});
  assert.equal(attackerRead(f).get('page'),'3');
  assert.equal(scopeQuery(page).page,'3');
  assert.equal(await next.evaluate(el=>el===document.activeElement),true);
  await f.clean();
});

test('pagination: retention leaves a one-step recovery from a missing page without automatic requests', {timeout:15000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=1&window=7d&as_of='+checkedAt+'&q=192&page=13',{total:601,viewport:{width:360,height:820}});
  const {page}=f;
  await f.start();
  await page.locator('#attackers-foot').waitFor();
  const scope=scopeQuery(page);
  for (const [from,total,target] of [[13,51,2],[2,0,1]]) {
    const stale=f.hold(u=>u.pathname==='/api/attackers');
    await page.locator('#scope-refresh').click();
    await stale.seen.promise;
    await f.respond(stale,{body:pageData(undefined,{total,distinct_ips:total,page:from,rows:[]})});
    await page.locator('#scope-refresh[aria-busy=false]').waitFor();
    const card=page.locator('#attackers-card');
    assert.doesNotMatch(await card.innerText(),/Showing 0–[1-9]/);
    if (total) assert.doesNotMatch(await card.innerText(),/No attackers match/);
    assert.deepEqual(scopeQuery(page),{...scope,page:String(from)});
    assert.equal(attackerRead(f).get('page'),String(from));
    const last=f.hold(u=>u.pathname==='/api/attackers');
    await card.getByRole('button',{name:'Go to page '+target}).click();
    await last.seen.promise;
    assert.equal(attackerRead(f).get('page'),String(target));
    await f.respond(last,{body:pageData(undefined,{total,distinct_ips:total,page:target,...(total?{}:{rows:[]})})});
    assert.deepEqual(scopeQuery(page),{...scope,page:String(target)});
    assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true);
  }
  assert.equal(f.requests.filter(u=>u.pathname==='/api/attackers').length,5);
  await f.clean();
});

test('attackers: reverse filter, sort and page responses without mislabeling', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers');await f.start();await f.page.locator('#attackers-table tbody tr').waitFor();
  const a=f.hold(u=>u.pathname==='/api/attackers'&&u.searchParams.get('status')==='gave_up');
  await f.page.locator('#attackers-status').selectOption('gave_up');await a.seen.promise;
  await f.page.locator('#attackers-status').selectOption('trapped');
  await f.page.waitForFunction(()=>document.querySelector('#attackers-status').value==='trapped');
  await f.respond(a,{body:pageData('192.0.2.99')});
  assert.doesNotMatch(await f.page.locator('#attackers-card').textContent(),/192\.0\.2\.99/);
  const sortA=f.hold(u=>u.pathname==='/api/attackers'&&u.searchParams.get('sort')==='connections');
  await f.page.locator('[data-sort="connections"]').click();await sortA.seen.promise;
  await f.page.locator('[data-sort="last_seen"]').click();
  await f.page.waitForFunction(()=>document.querySelector('#attackers-note').textContent.includes('last observed'));
  await f.respond(sortA,{body:pageData('192.0.2.77')});
  assert.doesNotMatch(await f.page.locator('#attackers-card').textContent(),/192\.0\.2\.77/);
  // Use a count big enough for a next page, then hold page 2 and supersede it.
  const b=f.hold(u=>u.pathname==='/api/attackers'&&u.searchParams.get('page')==='2');
  await f.page.evaluate(async()=>{const app=await import('/app.js');app.navigate('#/attackers');});
  await f.page.locator('#attackers-table tbody tr').waitFor();
  // Fixture page size in the UI is 50; override total through one held load.
  const c=f.hold(u=>u.pathname==='/api/attackers'&&u.searchParams.get('q')==='pages');
  await f.page.locator('#attackers-q').fill('pages');await c.seen.promise;await f.respond(c,{body:pageData('192.0.2.3',{total:150})});
  await f.page.locator('[data-next]:not([disabled])').waitFor();await f.page.locator('[data-next]').click();await b.seen.promise;
  await f.page.locator('#attackers-status').selectOption('unknown');
  await f.page.waitForFunction(()=>document.querySelector('[data-next]')?.disabled);
  await f.respond(b,{body:pageData('192.0.2.88',{page:2,total:150})});
  assert.doesNotMatch(await f.page.locator('#attackers-card').textContent(),/192\.0\.2\.88/);
  await f.clean();
});

test('country summaries reject an older time-basis response', {timeout:20000}, async t=>{
 const f=await fixture(t,'#/attackers');const a=f.hold(u=>u.pathname==='/api/attackers/countries'&&u.searchParams.get('basis')==='activity');
 const b=f.hold(u=>u.pathname==='/api/attackers/countries'&&u.searchParams.get('basis')==='observed');
 await f.start();await a.seen.promise;await f.page.locator('#attackers-basis').selectOption('observed');await b.seen.promise;
 await f.respond(b,{body:[{country:'United States',country_key:'code:US',country_code:'US',count:2}]});
 await f.page.locator('#attackers-country option[value="code:US"]').waitFor({state:'attached'});
 await f.respond(a,{body:[{country:'Germany',country_key:'code:DE',country_code:'DE',count:99}]});
 assert.match(await f.page.locator('#attackers-chips').textContent(),/United States/);assert.doesNotMatch(await f.page.locator('#attackers-chips').textContent(),/Germany/);await f.clean();
});

test('typing invalidates an older row response before the debounce fires', {timeout:20000}, async t=>{
 const f=await fixture(t,'#/attackers');await f.start();await f.page.locator('#attackers-table tbody tr').waitFor();
 const a=f.hold(u=>u.pathname==='/api/attackers'&&u.searchParams.get('status')==='gave_up'&&!u.searchParams.get('q'));
 await f.page.locator('#attackers-status').selectOption('gave_up');await a.seen.promise;
 await f.page.locator('#attackers-q').fill('latest');await f.respond(a,{body:pageData('192.0.2.66')});
 assert.doesNotMatch(await f.page.locator('#attackers-card').textContent(),/192\.0\.2\.66/);
 const b=f.hold(u=>u.pathname==='/api/attackers'&&u.searchParams.get('status')==='unknown'&&u.searchParams.get('q')==='latest');
 await f.page.locator('#attackers-status').selectOption('unknown');await b.seen.promise;
 await f.respond(b,{body:pageData('192.0.2.44')});await f.page.waitForFunction(()=>document.querySelector('#attackers-card').textContent.includes('192.0.2.44'));
 await f.clean();
});

for (const status of [200,500]) test(`route disposal: old detail ${status} never mutates a detached view`, {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1');const a=f.hold(u=>u.pathname==='/api/timeseries'&&u.searchParams.get('machines')==='1');await f.start();await a.seen.promise;
  await f.page.locator('#md-table tbody').waitFor();
  await f.page.locator('#md-ports .empty-text').waitFor();
  await f.page.evaluate(()=>{const old=document.querySelector('#view > div');window.__oldMutations=0;new MutationObserver(()=>window.__oldMutations++).observe(old,{childList:true,subtree:true,characterData:true});location.hash='#/machines/2';});
  await f.page.waitForFunction(()=>document.querySelector('#view h1')?.textContent.includes('Fixture 2'));
  await f.respond(a,{status,body:status===200?series(999):{error:'obsolete failure'}});
  assert.match(await f.page.locator('#view h1').textContent(),/Fixture 2/);assert.equal(await f.page.evaluate(()=>window.__oldMutations),0);await f.clean();
});

test('logout and a later login ignore old 401s and canceled debounces', {timeout:20000}, async t=>{
 const f=await fixture(t,'#/attackers');const a=f.hold(u=>u.pathname==='/api/attackers');await f.start();await a.seen.promise;
 await f.page.locator('#attackers-q').fill('obsolete');await f.page.locator('#logout-btn').click();await f.page.locator('#login-user').waitFor({state:'visible'});
 await f.page.waitForTimeout(400);assert.equal(f.requests.some(u=>u.searchParams.get('q')==='obsolete'),false);
 await f.page.locator('#login-user').fill('fixture');await f.page.locator('#login-pass').fill('fixture-password');await f.page.locator('#login-form button[type=submit]').click();
 await f.page.locator('#attackers-table tbody tr').waitFor();
 await f.respond(a,{status:401,body:{error:'old session'}});await f.page.waitForTimeout(400);
 assert.equal(await f.page.locator('#app').isVisible(),true);await f.clean();
});

test('a startup settings response cannot sign out a later session', {timeout:20000}, async t=>{
 const f=await fixture(t);const a=f.hold(u=>u.pathname==='/api/settings');await f.start();await a.seen.promise;
 await f.page.locator('#ov-stats .stat-value').first().waitFor();await f.page.locator('#logout-btn').click();await f.page.locator('#login-user').waitFor({state:'visible'});
 await f.page.locator('#login-user').fill('fixture');await f.page.locator('#login-pass').fill('fixture-password');await f.page.locator('#login-form button[type=submit]').click();
 await f.page.locator('#ov-stats .stat-value').first().waitFor();await f.respond(a,{status:401,body:{error:'old settings session'}});
 assert.equal(await f.page.locator('#app').isVisible(),true);await f.clean();
});

for (const failure of ['transport', 'revocation']) test(`logout: ${failure} failure stays uncertain until an explicit successful retry`, {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.locator('#ov-stats .stat-value').first().waitFor();
 await f.page.context().addCookies([{name:'endlessh_session',value:'fixture-session',url:new URL(f.page.url()).origin}]);
 const fail=f.hold(u=>u.pathname==='/api/logout');await f.page.locator('#logout-btn').click();await fail.seen.promise;
 await f.respond(fail,failure==='transport'?{networkError:true}:{status:500,body:{error:'Could not revoke the session'}});
 assert.equal(await f.page.locator('#login-form').isVisible(),false);
 assert.match(await f.page.locator('#view').textContent(),/Sign-out could not be confirmed.*session may still be active/s);
 assert.doesNotMatch(await f.page.locator('#auth').textContent(),/You have been signed out/);
 assert.equal((await f.page.context().cookies()).some(cookie=>cookie.name==='endlessh_session'),true);
 assert.equal(await f.page.evaluate(async()=>Boolean((await import('/app.js')).getSession())),true);
 assert.equal(await f.page.locator('#view [data-retry]').textContent(),'Retry sign out');
 const before=f.requests.length;await f.tick();
 assert.equal(f.requests.length,before,'uncertain sign-out must keep background refresh paused');
 const retry=f.hold(u=>u.pathname==='/api/logout');await f.page.locator('#view [data-retry]').click();await retry.seen.promise;
 await f.respond(retry,{status:204,headers:{'Set-Cookie':'endlessh_session=; Path=/; Max-Age=0'}});
 await f.page.locator('#login-form').waitFor({state:'visible'});
 assert.match(await f.page.locator('#login-error').textContent(),/You have been signed out/);
 assert.equal((await f.page.context().cookies()).some(cookie=>cookie.name==='endlessh_session'),false);
 await f.clean();
});

test('logout: repeated clicks share one pending attempt', {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.locator('#ov-stats .stat-value').first().waitFor();
 const post=f.hold(u=>u.pathname==='/api/logout');await f.page.locator('#logout-btn').click();await post.seen.promise;
 assert.equal(await f.page.locator('#logout-btn').isDisabled(),true);
 await f.page.locator('#logout-btn').evaluate(button=>{button.click();button.click();});
 assert.equal(f.requests.filter(u=>u.pathname==='/api/logout').length,1);
 await f.respond(post,{status:204});await f.page.locator('#login-form').waitFor({state:'visible'});await f.clean();
});

test('logout: stale-tab CSRF refreshes session state and retries once with the fresh token', {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.locator('#ov-stats .stat-value').first().waitFor();
 const stale=f.hold(u=>u.pathname==='/api/logout');const refresh=f.hold(u=>u.pathname==='/api/session');const retry=f.hold(u=>u.pathname==='/api/logout');
 await f.page.locator('#logout-btn').click();await stale.seen.promise;assert.equal(stale.taken,true);
 await f.respond(stale,{status:403,body:{error:'your page is out of date'}});await refresh.seen.promise;
 await f.respond(refresh,{body:{username:'fixture',csrf_token:'replacement-token',must_change_password:false}});await retry.seen.promise;
 const posts=f.requests.filter(u=>u.pathname==='/api/logout');
 assert.deepEqual(posts.map(u=>u.csrfToken),['fixture-token','replacement-token']);
 assert.equal(await f.page.locator('#login-form').isVisible(),false);
 await f.respond(retry,{status:204});await f.page.locator('#login-form').waitFor({state:'visible'});
 assert.match(await f.page.locator('#login-error').textContent(),/You have been signed out/);await f.clean();
});

for (const expiry of ['logout', 'session refresh']) test(`logout: confirmed expiry during ${expiry} is shown as signed out`, {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.locator('#ov-stats .stat-value').first().waitFor();
 const post=f.hold(u=>u.pathname==='/api/logout');const refresh=expiry==='session refresh'?f.hold(u=>u.pathname==='/api/session'):null;
 await f.page.locator('#logout-btn').click();await post.seen.promise;
 await f.respond(post,{status:refresh?403:401,body:{error:'session unavailable'}});
 if(refresh){await refresh.seen.promise;await f.respond(refresh,{status:401,body:{error:'expired'}});}
 await f.page.locator('#login-form').waitFor({state:'visible'});
 assert.match(await f.page.locator('#login-error').textContent(),/session has expired.*signed out/s);await f.clean();
});

for (const failure of ['transport', 'server']) test(`logout: ${failure} failure refreshing stale session state does not claim expiry`, {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.locator('#ov-stats .stat-value').first().waitFor();
 const post=f.hold(u=>u.pathname==='/api/logout');const refresh=f.hold(u=>u.pathname==='/api/session');
 await f.page.locator('#logout-btn').click();await post.seen.promise;await f.respond(post,{status:403,body:{error:'stale token'}});await refresh.seen.promise;
 await f.respond(refresh,failure==='transport'?{networkError:true}:{status:500,body:{error:'Could not verify session'}});
 assert.equal(await f.page.locator('#login-form').isVisible(),false);
 assert.match(await f.page.locator('#view').textContent(),/Sign-out could not be confirmed/);
 assert.equal(f.requests.filter(u=>u.pathname==='/api/logout').length,1);await f.clean();
});

test('logout: repeated CSRF rejection stops recovery and leaves an explicit retry', {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.locator('#ov-stats .stat-value').first().waitFor();
 const stale=f.hold(u=>u.pathname==='/api/logout');const retry=f.hold(u=>u.pathname==='/api/logout');
 await f.page.locator('#logout-btn').click();await stale.seen.promise;await f.respond(stale,{status:403,body:{error:'stale token'}});await retry.seen.promise;
 await f.respond(retry,{status:403,body:{error:'token changed again'}});
 assert.equal(await f.page.locator('#login-form').isVisible(),false);assert.equal(await f.page.locator('#view [data-retry]').isVisible(),true);
 assert.equal(f.requests.filter(u=>u.pathname==='/api/logout').length,2);
 assert.equal(f.requests.filter(u=>u.pathname==='/api/session').length,2,'bootstrap plus one CSRF recovery');await f.clean();
});

for (const arrival of ['pending', 'uncertain']) test(`logout: an older settings 401 cannot replace the ${arrival} sign-out state`, {timeout:20000}, async t=>{
 const f=await fixture(t);const settings=f.hold(u=>u.pathname==='/api/settings');await f.start();await settings.seen.promise;
 await f.page.locator('#ov-stats .stat-value').first().waitFor();const post=f.hold(u=>u.pathname==='/api/logout');
 await f.page.locator('#logout-btn').click();await post.seen.promise;
 if(arrival==='uncertain')await f.respond(post,{status:500,body:{error:'revocation failed'}});
 await f.respond(settings,{status:401,body:{error:'old request session expired'}});
 assert.equal(await f.page.locator('#login-form').isVisible(),false);
 if(arrival==='pending')await f.respond(post,{status:500,body:{error:'revocation failed'}});
 assert.match(await f.page.locator('#view').textContent(),/Sign-out could not be confirmed/);
 assert.equal(await f.page.locator('#view [data-retry]').isVisible(),true);await f.clean();
});

for (const status of [204,500]) test(`logout: an obsolete ${status} response cannot sign out a later login`, {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.locator('#ov-stats .stat-value').first().waitFor();
 const old=f.hold(u=>u.pathname==='/api/logout');await f.page.locator('#logout-btn').click();await old.seen.promise;
 await f.page.evaluate(async()=>{(await import('/app.js')).signOutAfterPasswordChange();});
 await f.page.locator('#login-user').fill('fixture');await f.page.locator('#login-pass').fill('fixture-password');await f.page.locator('#login-form button[type=submit]').click();
 await f.page.locator('#ov-stats .stat-value').first().waitFor();await f.respond(old,{status,body:{error:'obsolete failure'}});
 assert.equal(await f.page.locator('#app').isVisible(),true);assert.equal(await f.page.locator('#login-form').isVisible(),false);
 assert.equal(await f.page.locator('#logout-btn').isDisabled(),false);await f.clean();
});

test('refresh rounds await async callbacks, isolate rejection and never overlap', {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.locator('#ov-stats .stat-value').first().waitFor();
 await f.page.evaluate(async()=>{
  document.activeElement?.blur();const app=await import('/app.js');window.__starts=0;window.__peers=0;
  app.onRefresh(async()=>{window.__starts++;await new Promise(r=>window.__release=r);});
  app.onRefresh(async()=>{throw Error('intentional fixture rejection');});app.onRefresh(()=>window.__peers++);
  document.dispatchEvent(new Event('visibilitychange'));document.dispatchEvent(new Event('visibilitychange'));
 });
 await f.page.waitForFunction(()=>window.__starts===1&&window.__peers===1);
 await f.page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await f.page.waitForTimeout(50);assert.equal(await f.page.evaluate(()=>window.__starts),1);
 await f.page.evaluate(()=>window.__release());await f.page.waitForTimeout(50);
 await f.page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await f.page.waitForFunction(()=>window.__starts===2);await f.page.evaluate(()=>window.__release());await f.clean();
});


test('geography freshness: empty panels keep discovering places and read times follow the displayed map', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview',{viewport:{width:360,height:820}});
  const {page}=f;
  await page.clock.setFixedTime(new Date(checkedAt));
  const points=()=>f.hold(u=>u.pathname==='/api/geo/points');
  const countries=()=>f.hold(u=>u.pathname==='/api/geo/countries');
  const headers=(seconds,cache)=>({'X-Geo-Read-At':`2026-11-06T23:59:${seconds}.123456789Z`,'X-Geo-Cache':cache});
  const first=points(), initial=countries();
  await f.start();await Promise.all([first.seen.promise,initial.seen.promise]);
  await f.respond(first,{body:[],headers:headers(41,'hit')});
  await f.respond(initial,{body:[],headers:headers(45,'shared')});
  await page.locator('#ov-geo-off').waitFor();
  const reads=page.locator('#ov-geo-coverage');
  assert.match(await reads.innerText(),/map.*23:59:41 UTC.*cached/i);
  assert.match(await reads.innerText(),/countr.*23:59:45 UTC.*shared/i);
  assert.ok(await reads.evaluate(el=>el.scrollWidth<=el.clientWidth));
  const row={lat:50,lon:10,country:'Germany',country_code:'DE',country_key:'code:DE',connections:20,attackers:2};
  const discovered=points(), next=countries();
  await page.locator('#scope-refresh').click();
  await Promise.all([discovered.seen.promise,next.seen.promise]);
  await f.respond(discovered,{body:[row],headers:headers(51,'miss')});
  await f.respond(next,{body:[countryOf(row)],headers:headers(54,'hit')});
  await page.locator('#scope-refresh[aria-busy=false]').waitFor();
  assert.match(await reads.innerText(),/map.*23:59:51 UTC/i);
  assert.equal(await page.locator('#ov-map-card').isVisible(),true);
  await page.locator('.map-bubble').focus();
  const held=points(), failed=countries();
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await Promise.all([held.seen.promise,failed.seen.promise]);
  await f.respond(held,{body:[{...row,connections:99}],headers:headers(58,'hit')});
  await f.respond(failed,{status:503,body:{error:'Country data unavailable'}});
  assert.match(await reads.innerText(),/map.*23:59:51 UTC/i);
  assert.doesNotMatch(await reads.innerText(),/23:59:58 UTC/);
  assert.match(await page.locator('#ov-country-state').innerText(),/23:59:54 UTC/);
  await page.keyboard.press('Tab');
  await page.waitForFunction(()=>document.querySelector('#ov-map table')?.textContent.includes('99'));
  assert.match(await reads.innerText(),/map.*23:59:58 UTC.*cached/i);
  await f.clean();
});

test('geography freshness: country choices reject obsolete read times and clear missing metadata', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers');
  const {page}=f;
  const countries=()=>f.hold(u=>u.pathname==='/api/attackers/countries');
  const first=countries(), current=countries();
  await f.start();await first.seen.promise;
  await page.locator('#attackers-basis').selectOption('observed');await current.seen.promise;
  const body=[{country:'Germany',country_key:'code:DE',country_code:'DE',count:2}];
  await f.respond(current,{body,headers:{'X-Geo-Read-At':checkedAt,'X-Geo-Cache':'hit'}});
  await f.respond(first,{body:[],headers:{'X-Geo-Read-At':'2026-11-06T23:59:45Z','X-Geo-Cache':'shared'}});
  const view=page.locator('#view');
  assert.match(await view.innerText(),/countr.*00:00:00 UTC.*cached/i);
  assert.doesNotMatch(await view.innerText(),/23:59:45 UTC/);
  const next=countries();
  await page.locator('#attackers-basis').selectOption('activity');await next.seen.promise;
  await f.respond(next,{body});
  assert.doesNotMatch(await view.innerText(),/00:00:00 UTC|cached/i);
  assert.match(await page.locator('#attackers-chips').innerText(),/Germany/);
  await f.clean();
});

test('geography: shared IPs, place overlaps and missing labels use independent summary counts', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1,2&window=7d&as_of='+checkedAt);
  const summary=f.hold(u=>u.pathname==='/api/overview');
  const points=f.hold(u=>u.pathname==='/api/geo/points');
  const countries=f.hold(u=>u.pathname==='/api/geo/countries');
  await f.start();
  await Promise.all([summary.seen.promise,points.seen.promise,countries.seen.promise]);
  const de={country:'Germany',country_code:'DE',country_key:'code:DE',connections:10,attackers:2};
  const fr={country:'France',country_code:'FR',country_key:'code:FR',connections:3,attackers:1};
  await f.respond(countries,{body:[de,fr]});
  // The same IP contributes to both countries and places. One other IP
  // has coordinates without a country and a third only has a country.
  await f.respond(points,{body:[{...de,attackers:1,lat:51,lon:13},{...fr,lat:48,lon:2},
    {lat:21,lon:10,country_key:'',country:'',attackers:1,connections:1}]});
  await f.respond(summary,{body:{...healthSummary(2),unique_attackers:4,countries:2,
    geography:{rows:6,country_ips:2,country_rows:3,coordinate_ips:2,coordinate_rows:3}}});
  const {page}=f;
  assert.equal(await page.getByRole('heading',{name:'Approximate client IP locations'}).count(),1);
  const coverage=page.locator('#ov-geo-coverage');
  const text=(await coverage.innerText()).replaceAll('\u00a0',' ');
  assert.match(text,/country known.*2 of 4 distinct IPs.*2 unknown.*3 of 6 machine\/IP rows.*3 unknown/is);
  assert.match(text,/coordinates known.*2 of 4 distinct IPs.*2 unknown.*3 of 6 machine\/IP rows.*3 unknown/is);
  assert.match(text,/measured growth/i);
  assert.match(await page.locator('#ov-map svg').getAttribute('aria-label'),/3 places.*2 known countr/i);
  assert.equal(await page.locator('#ov-geo-off').isVisible(),false);
  const reads=f.requests.filter(u=>['/api/overview','/api/geo/countries','/api/geo/points'].includes(u.pathname));
  assert.equal(reads.length,3);
  for(const u of reads){
    assert.equal(u.searchParams.get('machines'),'1,2');
    assert.equal(u.searchParams.get('window'),'7d');
    assert.equal(u.searchParams.get('as_of'),new Date(checkedAt).toISOString());
  }
  await f.clean();
});

test('geography: missing coordinates, no known geography and no measured rows stay distinct at 360px', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview',{theme:'light',viewport:{width:360,height:800}});
  const {page}=f;
  const coverage=page.locator('#ov-geo-coverage');
  const empty=page.locator('#ov-geo-off');
  const load=async (action,ips,known)=>{
    const summary=f.hold(u=>u.pathname==='/api/overview');
    const countries=f.hold(u=>u.pathname==='/api/geo/countries');
    await action();
    await Promise.all([summary.seen.promise,countries.seen.promise]);
    await f.respond(summary,{body:{...healthSummary(2),unique_attackers:ips,countries:known ? 1 : 0,
      geography:{rows:ips,country_ips:known,country_rows:known,coordinate_ips:0,coordinate_rows:0}}});
    await f.respond(countries,{body:known ? [{country_key:'name:test',country:'Test',connections:8,attackers:known}] : []});
    await page.locator('#ov-map-state').waitFor({state:'hidden'});
  };
  await load(f.start,3,2);
  assert.equal(await coverage.count(),1);
  assert.match(await coverage.innerText(),/country known.*2 of 3 distinct IPs.*1\sunknown.*coordinates known.*0 of 3 distinct IPs.*3\sunknown/is);
  assert.equal(await page.locator('#ov-donut-card').isVisible(),true);
  assert.equal(await page.locator('#ov-map-card').isVisible(),false);
  assert.ok(await coverage.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth));
  await load(f.tick,3,0);
  await empty.waitFor();
  assert.match(await coverage.innerText(),/activity was recorded.*country known.*0 of 3 distinct IPs.*3\sunknown/is);
  assert.match(await coverage.innerText(),/MaxMind.*online lookups.*off by default/i);
  assert.doesNotMatch(await coverage.innerText(),/no traffic|no measured growth/i);
  await load(f.tick,0,0);
  assert.match(await coverage.innerText(),/no client IPs with measured growth/i);
  assert.doesNotMatch(await coverage.innerText(),/0 of 0|NaN|no traffic|0%/i);
  await f.clean();
});

test('geography: only a truncated map discloses the limit and the notice follows the displayed data through retries', {timeout:20000}, async t=>{
  const f=await fixture(t);
  const points=Array.from({length:500},(_,i)=>({lat:0,lon:(i-250)/5,attackers:1,connections:500-i,country_key:'code:DE',country_code:'DE'}));
  const map=()=>f.hold(u=>u.pathname==='/api/geo/points');
  const reply=(h,truncated)=>f.respond(h,{body:points,headers:{'X-Geo-Places-Truncated':String(truncated)}});
  const first=map();
  await f.start();
  await first.seen.promise;
  await reply(first,false);
  const {page}=f;
  const card=page.locator('#ov-map-card');
  assert.equal(await card.locator('.map-bubble').count(),500);
  assert.doesNotMatch(await card.innerText(),/top 500|omitted/i);
  const extra=map();
  await f.tick();
  await extra.seen.promise;
  await reply(extra,true);
  assert.match(await card.innerText(),/top 500 places.*cumulative connections/i);
  const fail=map();
  await f.tick();
  await fail.seen.promise;
  await f.respond(fail,{status:503,body:{error:'Unavailable'}});
  assert.match(await card.innerText(),/top 500 places/i);
  const retry=map();
  await page.locator('#ov-map-state button').click();
  await retry.seen.promise;
  await reply(retry,false);
  assert.doesNotMatch(await card.innerText(),/top 500|omitted/i);
  await f.clean();
});

test('geography: coverage follows the accepted summary through chart failure, late data and summary retry', {timeout:20000}, async t=>{
  const f=await fixture(t);
  const {page}=f;
  const summary=()=>f.hold(u=>u.pathname==='/api/overview');
  const body=ips=>({...healthSummary(2),unique_attackers:ips,countries:1,
    geography:{rows:ips+1,country_ips:1,country_rows:1,coordinate_ips:ips,coordinate_rows:ips}});
  const first=summary();
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  const fromOldRange=f.hold(u=>u.pathname==='/api/geo/points');
  await f.start();
  await Promise.all([first.seen.promise,chart.seen.promise,fromOldRange.seen.promise]);
  await f.respond(chart,{status:503,body:{error:'Chart unavailable'}});
  await f.respond(first,{body:body(3)});
  const coverage=page.locator('#ov-geo-data');
  assert.match(await coverage.innerText(),/1 of 3 distinct IPs.*3 of 3 distinct IPs/is);
  const old=summary();
  await page.locator('#scope-range [data-window="7d"]').click();
  await old.seen.promise;
  assert.doesNotMatch(await coverage.innerText(),/1 of 3/);
  const current=summary();
  const newMap=f.hold(u=>u.pathname==='/api/geo/points' && u.searchParams.get('window')==='30d');
  await page.locator('#scope-range [data-window="30d"]').click();
  await Promise.all([current.seen.promise,newMap.seen.promise]);
  const point={lat:0,lon:1,country:'',country_key:'',connections:7,attackers:1};
  await f.respond(newMap,{body:[point],headers:{'X-Geo-Places-Truncated':'false'}});
  await f.respond(current,{body:body(4)});
  await f.respond(old,{body:body(99)});
  await f.respond(fromOldRange,{body:[point],headers:{'X-Geo-Places-Truncated':'true'}});
  assert.match(await coverage.innerText(),/1 of 4 distinct IPs.*4 of 4 distinct IPs/is);
  assert.doesNotMatch(await page.locator('#ov-map-note').innerText(),/top|24h/i);
  const failed=summary();
  await page.locator('#scope-range [data-window="90d"]').click();
  await failed.seen.promise;
  await f.respond(failed,{status:503,body:{error:'Summary unavailable'}});
  assert.match(await coverage.innerText(),/unavailable/i);
  assert.doesNotMatch(await coverage.innerText(),/1 of 4|0 of|no client IPs/i);
  const retry=summary();
  await page.locator('#ov-summary-state button').click();
  await retry.seen.promise;
  await f.respond(retry,{body:body(8)});
  assert.match(await coverage.innerText(),/1 of 8 distinct IPs/);
  const refresh=summary();
  await f.tick();
  await refresh.seen.promise;
  await f.respond(refresh,{status:503,body:{error:'Summary unavailable'}});
  assert.match(await coverage.innerText(),/1 of 8 distinct IPs/);
  assert.match(await page.locator('#ov-geo-coverage').innerText(),/showing previous coverage/i);
  await f.clean();
});

test('partial failure: first map error never claims geography is unconfigured', {timeout:20000}, async t=>{
 const f=await fixture(t);const a=f.hold(u=>u.pathname==='/api/geo/points');await f.start();await a.seen.promise;
 await f.respond(a,{status:503,body:{error:'Map request unavailable'}});
 await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('111'));
 assert.equal(await f.page.locator('#ov-geo-off').isVisible(),false);
 assert.match(await f.page.locator('#ov-map-state').textContent(),/refresh failed.*No successful data yet/s);
 assert.equal(await f.page.locator('#ov-top-table').isVisible(),true);
 if(process.env.UI_SCREENSHOT_PATH)await f.page.screenshot({path:process.env.UI_SCREENSHOT_PATH,fullPage:true});
 await f.clean();
});

test('partial failure: map retains data through repeated errors and retries only its GET', {timeout:20000}, async t=>{
 const f=await fixture(t);const seed=f.hold(u=>u.pathname==='/api/geo/points');await f.start();await seed.seen.promise;
 await f.respond(seed,{body:[{lat:50,lon:10,country:'Germany',country_code:'DE',country_key:'code:DE',attackers:2,connections:20}]});
 await f.page.locator('#ov-map svg').waitFor();const original=await f.page.locator('#ov-map').innerHTML();
 const fail=f.hold(u=>u.pathname==='/api/geo/points');await f.tick();await fail.seen.promise;await f.respond(fail,{status:503,body:{error:'Request timed out'}});
 assert.equal(await f.page.locator('#ov-map').innerHTML(),original);assert.match(await f.page.locator('#ov-map-state').textContent(),/last successful.*updated.*ago/s);
 const again=f.hold(u=>u.pathname==='/api/geo/points');let before=f.requests.length;await f.page.locator('#ov-map-state button').click();await again.seen.promise;await f.respond(again,{networkError:true});
 assert.deepEqual([...new Map(f.requests.slice(before).map(u=>[u.requestId,[u.pathname,u.method]])).values()],[['/api/geo/points','GET']]);assert.equal(await f.page.locator('#ov-map').innerHTML(),original);
 const recover=f.hold(u=>u.pathname==='/api/geo/points');await f.page.locator('#ov-map-state button').click();await recover.seen.promise;await f.respond(recover,{body:[]});
 assert.equal(await f.page.locator('#ov-map-state').isVisible(),false);await f.page.locator('#ov-geo-off').waitFor({state:'visible'});await f.clean();
});

test('partial failure: primary summary preserves cards and controls while healthy chart updates', {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('111'));
 const original=await f.page.locator('#ov-stats').innerHTML();const fail=f.hold(u=>u.pathname==='/api/overview');const chart=f.hold(u=>u.pathname==='/api/timeseries');await f.tick();await Promise.all([fail.seen.promise,chart.seen.promise]);
 await f.respond(fail,{status:500,body:{error:'Summary unavailable'}});await f.respond(chart,{body:series(777)});
 assert.equal(await f.page.locator('#ov-stats').innerHTML(),original);assert.match(await f.page.locator('#ov-summary-state').textContent(),/refresh failed.*last successful/s);
 assert.equal(await f.page.locator('#scope-range button').count(),4);assert.match(await f.page.locator('#ov-chart').textContent(),/12m 57s/);
 const before=f.requests.length;await f.page.locator('#ov-summary-state button').click();await f.page.locator('#ov-summary-state').waitFor({state:'hidden'});
 assert.deepEqual(f.requests.slice(before).map(u=>u.pathname).sort(),['/api/overview','/api/timeseries']);
 const nextFail=f.hold(u=>u.pathname==='/api/overview');await f.tick();await nextFail.seen.promise;await f.respond(nextFail,{status:500,body:{error:'Again'}});await f.tick();
 await f.page.locator('#ov-summary-state').waitFor({state:'hidden'});await f.clean();
});

test('partial failure: country and row retries preserve filters and last data', {timeout:20000}, async t=>{
 const f=await fixture(t,'#/attackers');await f.start();await f.page.locator('#attackers-country option[value="code:DE"]').waitFor({state:'attached'});
 await f.page.locator('#attackers-country').selectOption('code:DE');await f.page.locator('#attackers-status').selectOption('trapped');
 const search=f.hold(u=>u.pathname==='/api/attackers'&&u.searchParams.get('q')==='investigate');await f.page.locator('#attackers-q').fill('investigate');await search.seen.promise;await f.respond(search,{body:pageData('192.0.2.12')});
 const choices=await f.page.locator('#attackers-country').innerHTML();const fail=f.hold(u=>u.pathname==='/api/attackers/countries');await f.tick();await fail.seen.promise;await f.respond(fail,{status:500,body:{error:'Countries unavailable'}});
 assert.equal(await f.page.locator('#attackers-country').innerHTML(),choices);assert.equal(await f.page.locator('#attackers-country').inputValue(),'code:DE');assert.match(await f.page.locator('#attackers-country-state').textContent(),/last successful.*updated/s);
 let before=f.requests.length;await f.page.locator('#attackers-country-state button').click();await f.page.locator('#attackers-country-state').waitFor({state:'hidden'});
 assert.deepEqual(f.requests.slice(before).map(u=>[u.pathname,u.method]),[['/api/attackers/countries','GET']]);
 const oldRows=await f.page.locator('#attackers-card').innerHTML();const rowFail=f.hold(u=>u.pathname==='/api/attackers');await f.tick();await rowFail.seen.promise;await f.respond(rowFail,{status:500,body:{error:'Rows unavailable'}});
 assert.equal(await f.page.locator('#attackers-card').innerHTML(),oldRows);assert.equal(await f.page.locator('#attackers-q').inputValue(),'investigate');assert.equal(await f.page.locator('#attackers-status').inputValue(),'trapped');
 before=f.requests.length;await f.page.locator('#attackers-row-state button').click();await f.page.locator('#attackers-row-state').waitFor({state:'hidden'});
 const retried=f.requests.slice(before);assert.equal(retried.length,1);assert.equal(retried[0].method,'GET');assert.equal(retried[0].searchParams.get('country_key'),'code:DE');assert.equal(retried[0].searchParams.get('q'),'investigate');
 const empty=f.hold(u=>u.pathname==='/api/attackers/countries'&&u.searchParams.get('basis')==='observed');await f.page.locator('#attackers-basis').selectOption('observed');await empty.seen.promise;await f.respond(empty,{body:[]});
 assert.equal(await f.page.locator('#attackers-country').inputValue(),'code:DE');assert.equal(await f.page.locator('#attackers-country-empty').isVisible(),true);await f.clean();
});

for(const first of [false,true])test(`partial failure: machine cache failure first=${first} is visible and recovers`,{timeout:20000},async t=>{
 const f=await fixture(t);let fail, slow;
 if(first)fail=f.hold(isIdentity);
 await f.start();
 if(!first){
   await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('111'));
   fail=f.hold(isIdentity);
   slow=f.hold(u=>u.pathname==='/api/geo/countries');
   await f.tick();
 }
 await fail.seen.promise;await f.respond(fail,{status:503,body:{error:'Fleet metadata unavailable'}});
 await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('111'));
 assert.match(await f.page.locator('#side-refresh-state').textContent(),first?/No successful data yet/:/last successful.*updated/s);
 if(!first)assert.equal(await f.page.locator('.mcard').count(),2);
 if(slow)await slow.seen.promise;
 await f.page.locator('#side-refresh-state button').click();
 if(slow)await f.respond(slow,{body:[]});
 await f.page.locator('#side-refresh-state').waitFor({state:'hidden',timeout:3000});
 assert.equal(await f.page.locator('.mcard').count(),2);await f.clean();
});


test('partial failure: an old empty machine list does not hide healthy overview data', {timeout:20000}, async t=>{
 const f=await fixture(t);const empty=f.hold(u=>u.pathname==='/api/machines');await f.start();await empty.seen.promise;await f.respond(empty,{body:[]});
 await f.page.locator('#view').getByText('No machines registered yet',{exact:true}).waitFor();
 const fail=f.hold(u=>u.pathname==='/api/machines');await f.tick();await fail.seen.promise;await f.respond(fail,{status:503,body:{error:'Machine list unavailable'}});
 await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('111'));
 assert.match(await f.page.locator('#side-refresh-state').textContent(),/last successful.*updated/s);await f.clean();
});


test('partial failure: a first summary failure leaves healthy panels and range controls usable', {timeout:20000}, async t=>{
 const f=await fixture(t);const fail=f.hold(u=>u.pathname==='/api/overview');await f.start();await fail.seen.promise;await f.respond(fail,{status:503,body:{error:'Summary unavailable'}});
 await f.page.locator('#ov-chart svg').waitFor();assert.match(await f.page.locator('#ov-summary-state').textContent(),/No successful data yet/);
 await f.page.locator('#scope-range [data-window="7d"]').click();await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('222'));
 assert.equal(await f.page.locator('#ov-summary-state').isVisible(),false);await f.clean();
});

test('partial failure: an active geography 401 still returns to login', {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('111'));
 const fail=f.hold(u=>u.pathname==='/api/geo/points');await f.tick();await fail.seen.promise;await f.respond(fail,{status:401,body:{error:'Session expired'}});
 await f.page.locator('#login-user').waitFor({state:'visible'});assert.equal(await f.page.locator('#app').isVisible(),false);await f.clean();
});


test('navigation: default and All include disabled history; None skips all panel reads', {timeout:20000}, async t=>{
 const f=await fixture(t,'#/overview',{disabled:true});await f.start();await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('111'));
 assert.equal(await f.page.locator('.mcard-check:checked').count(),2);
 assert.equal(f.requests.find(u=>u.pathname==='/api/overview').searchParams.get('machines'),'1,2');
 assert.match(await f.page.locator('.mcard-check[value="2"]').getAttribute('aria-label'),/disabled history/);
 await f.page.locator('#ov-top-table').waitFor();
 const before=f.requests.length;
 await f.page.locator('#side-none').click();
 await f.page.locator('#scope-empty').waitFor();
 assert.equal(scopeQuery(f.page).machines,'0');
 assert.equal(await f.page.locator('.mcard-check:checked').count(),0);
 assert.equal(await f.page.locator('#ov-stats').count(),0);
 await f.page.locator('#scope-empty [data-choose]').click();
 assert.equal(await f.page.evaluate(()=>document.activeElement.matches('.mcard-check')),true);
 assert.equal(f.requests.length,before);
 await f.page.locator('#side-all').click();
 await f.page.locator('#ov-stats .stat-value').first().waitFor();
 assert.equal(await f.page.locator('.mcard-check:checked').count(),2);
 assert.equal(f.requests.filter(u=>u.pathname==='/api/overview').at(-1).searchParams.get('machines'),'1,2');await f.clean();
});

test('navigation: filters survive scope changes and Back; detail View all carries scope and range', {timeout:20000}, async t=>{
 const f=await fixture(t,'#/attackers?window=7d',{disabled:true,total:150});await f.start();await f.page.locator('#attackers-country option[value="code:DE"]').waitFor({state:'attached'});
 await f.page.locator('#attackers-country').selectOption('code:DE');await f.page.locator('#attackers-status').selectOption('trapped');await f.page.locator('#attackers-q').fill('trace');
 await f.page.locator('[data-sort="connections"]').click();await f.page.waitForFunction(()=>location.hash.includes('sort=connections'));
 await f.page.locator('[data-next]:not([disabled])').click();await f.page.waitForFunction(()=>location.hash.includes('page=2'));
 await f.page.locator('#side-all').click();await f.page.locator('#attackers-q').waitFor();
 await f.page.waitForFunction(()=>location.hash.includes('page=2'));
 const saved=await f.page.evaluate(()=>location.hash);
 await f.page.locator('.mcard-link[href="#/machines/2?window=7d"]').click();await f.page.locator('#view h1').waitFor();
 await f.page.goBack();await f.page.locator('#attackers-q').waitFor();
 assert.equal(await f.page.locator('#attackers-q').inputValue(),'trace');assert.equal(await f.page.locator('#attackers-status').inputValue(),'trapped');
 await f.page.locator('#attackers-country option[value="code:DE"]').waitFor({state:'attached'});assert.equal(await f.page.locator('#attackers-country').inputValue(),'code:DE');
 assert.equal(await f.page.evaluate(()=>location.hash),saved);
 await f.page.locator('.mcard-check[value="1"]').uncheck();await f.page.waitForFunction(()=>location.hash.includes('machines=2')&&location.hash.includes('page=1'));
 assert.equal(await f.page.locator('#attackers-q').inputValue(),'trace');assert.match(await f.page.locator('#scope-bar').innerText(),/Fixture 2.*disabled history.*7d/is);
 await f.page.locator('.mcard-link[href="#/machines/2?window=7d"]').click();await f.page.locator('#view h1').waitFor();
 await f.page.getByRole('link',{name:/View all .* rows/}).click();await f.page.locator('#attackers-scope').waitFor();
 assert.equal(await f.page.locator('.mcard-check:checked').count(),1);assert.equal(await f.page.locator('.mcard-check[value="2"]').isChecked(),true);
 const last=f.requests.filter(u=>u.pathname==='/api/attackers').at(-1);assert.equal(last.searchParams.get('machines'),'2');assert.equal(last.searchParams.get('window'),'7d');await f.clean();
});

test('navigation: an unknown route scope remains None instead of falling back to all', {timeout:20000},async t=>{
 const f=await fixture(t,'#/attackers?machines=999&sort=bad&page=-1');await f.start();await f.page.locator('#scope-empty').waitFor();
 assert.equal(await f.page.locator('.mcard-check:checked').count(),0);assert.match(await f.page.locator('#scope-empty').innerText(),/no machines selected/i);
 const params=scopeQuery(f.page);
 assert.equal(params.machines,'0');assert.equal(params.sort,'trapped_seconds');assert.equal(params.page,'1');
 assert.equal(f.requests.filter(u=>u.pathname.startsWith('/api/attackers')).length,0);await f.clean();
});

test('accessibility: refresh preserves pagination and sidebar focus without stopping data', {timeout:20000}, async t=>{
 const f=await fixture(t,'#/attackers',{total:150});await f.start();await f.page.locator('[data-next]:not([disabled])').waitFor();
 await f.page.locator('[data-next]').focus();
 const a=f.hold(u=>u.pathname==='/api/attackers');
 await f.page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await a.seen.promise;
 await f.respond(a,{body:pageData('192.0.2.55',{total:150})});
 assert.match(await f.page.locator('#attackers-card').textContent(),/192\.0\.2\.55/);
 assert.equal(await f.page.evaluate(()=>document.activeElement.hasAttribute('data-next')),true);
 await f.page.locator('.mcard-link[href="#/machines/1?window=24h"]').focus();
 const b=f.hold(u=>u.pathname==='/api/attackers');
 await f.page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await b.seen.promise;
 await f.respond(b,{body:pageData('192.0.2.56',{total:150})});
 assert.equal(await f.page.evaluate(()=>document.activeElement.getAttribute('href')),'#/machines/1?window=24h');
 await f.page.keyboard.press('Enter');await f.page.waitForFunction(()=>document.activeElement.matches('#view h1')&&document.activeElement.textContent.includes('Fixture 1'));
 const headingRefresh=f.hold(u=>u.pathname==='/api/timeseries');
 await f.page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await headingRefresh.seen.promise;await f.respond(headingRefresh,{body:series(333)});
 assert.equal(await f.page.evaluate(()=>document.activeElement.matches('#view h1')),true);
 const c=f.hold(u=>u.pathname==='/api/timeseries');await f.page.locator('#scope-range [data-window="7d"]').click();await c.seen.promise;
 await f.respond(c,{body:series(222)});assert.equal(await f.page.evaluate(()=>document.activeElement.dataset.window),'7d');await f.clean();
});

for (const width of [360,390]) test(`mobile: ${width}px chart selection persists and agrees across tap, keyboard and table`, {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview',{touch:true,viewport:{width,height:820},theme:width===390?'light':'dark'});
  const {page}=f;
  const response=f.hold(u=>u.pathname==='/api/timeseries');
  await f.start(); await response.seen.promise;
  const data=series(0);
  data.bucket_seconds=900;
  const at=i=>new Date(Date.parse(data.from)+i*900000).toISOString();
  // More than 60 buckets so skipping every other table row would drop the selected interval.
  data.series=[1,2].map(id=>({
    machine_id:id,machine_name:'Fixture '+id,
    points:Array.from({length:96},(_,i)=>({
      t:at(i),to:at(i+1),opens:0,bytes_sent:0,
      trapped_seconds:i===31 ? (id===1?22:0) : i===32 ? 0 : id,
      coverage:i===31 ? (id===1?'incomplete':'unknown') : 'complete',
    })),
  }));
  await f.respond(response,{body:data});
  const chart=page.locator('#ov-chart');
  const hit=chart.locator('.chart-hit');
  await hit.evaluate(el=>el.scrollIntoView({block:'center'}));
  const box=await hit.boundingBox();
  await page.touchscreen.tap(box.x+box.width*31/95,box.y+box.height/2);
  await page.mouse.move(0,0);
  const tip=chart.locator('.chart-tip');
  assert.equal(await tip.isVisible(),true);
  assert.equal(await chart.getByRole('slider').getAttribute('aria-valuenow'),'32');
  assert.match(await hit.getAttribute('aria-valuetext'),/UTC.*recorded subtotal 22s/i);
  const cdp=await page.context().newCDPSession(page);
  const {nodes}=await cdp.send('Accessibility.getFullAXTree');
  const slider=nodes.find(node=>node.role.value==='slider');
  assert.match(slider.description.value,/Fixture 1.*22s.*coverage.*Fixture 2.*recorded 0/i);
  await cdp.detach();
  const selected=await chart.getByRole('status').innerText();
  assert.match(selected,/Fixture 1.*22s.*Incomplete observation coverage/is);
  assert.match(selected,/Fixture 2.*recorded 0.*coverage unknown.*Recorded subtotal.*22s/is);
  const rows=chart.getByRole('table').locator('tbody tr');
  assert.equal(await rows.count(),96);
  assert.equal(await rows.nth(31).locator('th').textContent(),await tip.locator('.chart-tip-time').textContent());
  assert.match(await rows.nth(31).textContent(),/22s recorded.*incomplete.*0s recorded.*coverage unknown.*22s/is);
  assert.ok(await chart.evaluate(el=>el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth));

  await chart.locator('.chart-next').tap();
  assert.match(await tip.innerText(),/0s.*Observed at expected cadence/is);
  await chart.locator('.chart-prev').tap();
  assert.equal(await tip.innerText(),selected);
  await hit.press('Home');
  assert.equal(await hit.getAttribute('aria-valuenow'),'1');
  await hit.press('End');
  assert.equal(await hit.getAttribute('aria-valuenow'),'96');
  await hit.tap({position:{x:box.width*32/95,y:box.height/2}});
  await page.keyboard.press('ArrowLeft');
  assert.equal(await tip.innerText(),selected);
  await page.keyboard.press('Escape');
  assert.equal(await tip.isVisible(),false);
  await hit.click({position:{x:box.width*31/95,y:box.height/2}});
  await page.mouse.move(0,0);
  assert.equal(await tip.isVisible(),true);
  assert.equal(await tip.innerText(),selected);
  await chart.locator('.chart-clear').tap();
  assert.equal(await tip.isVisible(),false);

  // The readout must not collapse under the finger between press and release,
  // even if a replacement chart is waiting for focus to leave the plot.
  await hit.tap();
  const refresh=f.hold(u=>u.pathname==='/api/timeseries');
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await refresh.seen.promise;
  await f.respond(refresh,{body:series(15)});
  assert.equal(await rows.count(),96);
  const link=page.getByRole('link',{name:'Open settings'});
  await link.evaluate(el=>el.scrollIntoView({block:'center'}));
  await link.tap();
  await page.locator('#pw-form').waitFor({timeout:3000});
  await f.clean();
});

test('rendering: sidebar keeps cards, selection and focus across reorder and delayed activity', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=2');
  const {page}=f;
  await f.start();
  await page.locator('#attackers-table tbody').waitFor();
  await page.locator('.mcard svg.spark').first().waitFor({state:'attached'});
  const second=page.locator('.mcard[data-machine="2"]');
  await second.locator('.mcard-link').focus();
  await page.evaluate(()=>{
    window.cards=[...document.querySelectorAll('.mcard')];
    window.activeLink=document.activeElement;
  });
  const list=f.hold(isIdentity);
  const activity=f.hold(isActivity);
  const two={...machine(2),colour:null,name:'Changed <name>',trapped_now:15,activity:[8]};
  const one={...machine(1),colour:null};
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await list.seen.promise;
  await f.respond(list,{body:[identity(two),identity(one)]});
  await activity.seen.promise;
  const save=f.hold(u=>u.pathname==='/api/machines/order' && u.method==='PUT');
  const grip=second.locator('.mcard-grip');
  assert.deepEqual(await page.evaluate(()=>[...document.querySelectorAll('.mcard')].map(card=>cards.indexOf(card))),[1,0]);
  assert.equal(await page.evaluate(()=>document.activeElement===activeLink),true);
  assert.equal(await second.locator('.mcard-link').innerText(),two.name);
  assert.match(await grip.getAttribute('aria-label'),/Changed <name>/);
  assert.equal(await page.locator('.mcard-check:checked').count(),1);
  assert.equal(await second.locator('.mcard-check').isChecked(),true);
  await grip.press('ArrowDown');
  await save.seen.promise;
  await f.respond(save,{body:{}});
  await f.respond(activity,{body:[two,one]});
  assert.equal(await page.evaluate(()=>document.activeElement===cards[1].querySelector('.mcard-grip')),true);
  assert.deepEqual(await page.locator('.mcard-num').allTextContents(),['2','15']);
  assert.match(await second.locator('.mcard-count').getAttribute('aria-label'),/15 recently active IPs/);
  assert.equal(await second.locator('.spark.s-2').count(),1);
  assert.equal(await page.locator('.mcard[data-machine="1"] .spark.s-1').count(),1);
  assert.equal(await page.locator('#side-count').textContent(),'1 of 2');
  assert.match(await page.locator('#live').textContent(),/position 2 of 2/);
  assert.equal(f.requests.filter(u=>u.pathname==='/api/machines/order').length,1);
  await f.clean();
});

for (const width of [1280,360]) test(`rendering: ${width}px refresh keeps unchanged rows and patches reordered machine/IP pairs`, {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers',{viewport:{width,height:820}});
  const {page}=f;
  const first=f.hold(u=>u.pathname==='/api/attackers');
  await page.clock.setFixedTime(new Date(checkedAt));
  const row={...pageData().rows[0],last_measured_activity_at:'2026-11-06T23:59:00Z'};
  const other={...row,machine_id:2,machine_name:'Fixture 2'};
  const data=pageData(row.ip,{distinct_ips:1,rows:[row,other]});
  await f.start();
  await first.seen.promise;
  await f.respond(first,{body:data});
  const table=page.locator('#attackers-table');
  const compact=width===360;
  if(compact) await table.locator('summary').first().click();
  await table.locator(compact?'summary':'.copy-ip').first().focus();
  await page.locator('.mcard svg.spark').first().waitFor({state:'attached'});
  await page.evaluate(()=>{
    window.rows=[...document.querySelectorAll('#attackers-table tbody tr')];
    window.control=document.activeElement;
    window.changes=0;
    const watch=new MutationObserver(records=>{window.changes+=records.length;});
    for (const id of ['side-list','attackers-table','attackers-foot']) {
      watch.observe(document.getElementById(id),{childList:true,attributes:true,characterData:true,subtree:true});
    }
  });
  const refresh=async body=>{
    const response=f.hold(u=>u.pathname==='/api/attackers');
    await page.evaluate(()=>document.getElementById('scope-refresh').click());
    await response.seen.promise;
    await f.respond(response,{body});
    await page.locator('#scope-refresh[aria-busy=false]').waitFor();
  };
  await refresh(data);
  assert.equal(await page.evaluate(()=>window.changes),0);
  assert.match(await table.locator('tbody tr').first().textContent(),/1m ago/);
  await page.clock.setFixedTime(new Date(Date.parse(checkedAt)+60000));
  await refresh({...data,rows:[{...other,connections:57},row]});
  assert.match(await table.locator('tbody tr').last().textContent(),/2m ago/);
  assert.deepEqual(await table.locator('tbody tr').evaluateAll(nodes=>nodes.map(n=>window.rows.indexOf(n))),[1,0]);
  assert.equal(await page.evaluate(()=>document.activeElement===control),true);
  assert.match(await table.locator('tbody tr').first().textContent(),/57/);
  if(compact) assert.equal(await table.locator('tbody tr').last().locator('details[open]').count(),1);
  await f.clean();
});

test('rendering: stable chart values, map and summary keep their nodes, then publish changed coverage and links', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?window=24h&as_of='+checkedAt);
  const {page}=f;
  const point={lat:50,lon:10,country:'Germany',country_code:'DE',country_key:'code:DE',attackers:2,connections:20};
  const timeseries=series(111);
  const refresh=async (start,chartData)=>{
    const places=f.hold(u=>u.pathname==='/api/geo/points');
    const chart=f.hold(u=>u.pathname==='/api/timeseries');
    const summary=f.hold(u=>u.pathname==='/api/overview');
    await start();
    await Promise.all([places.seen.promise,chart.seen.promise,summary.seen.promise]);
    await f.respond(summary,{body:healthSummary(2,{unobserved_machines:2,oldest_success_at:null,newest_success_at:null})});
    await f.respond(places,{body:[point]});
    await f.respond(chart,{body:chartData});
    await page.locator('#scope-refresh[aria-busy=false]').waitFor();
  };
  await refresh(f.start,timeseries);
  const saved=['#ov-stats .stat','#ov-health li a','#ov-legend a','.chart-svg .area','.chart-hit','.chart-tip','#ov-chart table td','.map-land','.map-bubble'];
  await page.evaluate(selectors=>{
    window.original=selectors.map(selector=>document.querySelector(selector));
    document.querySelector('#ov-chart .metric-help').open=true;
  },saved);
  await refresh(()=>page.locator('#scope-refresh').click(),timeseries);
  assert.deepEqual(await page.evaluate(selectors=>selectors.filter((selector,i)=>
    !window.original[i] || document.querySelector(selector)!==window.original[i]),saved),[]);
  const changed=series(111);
  changed.series[0].points[0].coverage='complete';
  await refresh(()=>page.locator('#scope-range [data-window="7d"]').click(),changed);
  assert.match(await page.locator('#ov-chart table').textContent(),/Observed at expected cadence/);
  assert.equal(await page.locator('.chart-svg .coverage-gap').count(),0);
  assert.equal(await page.locator('#ov-chart .metric-help').evaluate(node=>node.open),true);
  for(const selector of ['.map-bubble','#ov-health li a','#ov-legend a','#ov-top-table .ip-actions a']) {
    assert.match(await page.locator(selector).first().getAttribute('href'),/window=7d/);
  }
  await f.clean();
});

test('rendering: mouse bursts publish the latest bucket once, reuse rows and respect resize and dismissal', {timeout:20000}, async t=>{
  const f=await fixture(t);
  const {page}=f;
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  await f.start();
  await chart.seen.promise;
  const data=series(1);
  data.series[0].points=Array.from({length:5},(_,i)=>({
    t:new Date(Date.parse(data.from)+i*3600000).toISOString(),trapped_seconds:i+1,coverage:'complete',
  }));
  await f.respond(chart,{body:data});
  const result=await page.locator('#ov-chart').evaluate(async host=>{
    const plot=host.querySelector('.chart-plot');
    const hit=host.querySelector('.chart-hit');
    const cursor=host.querySelector('.chart-cursor');
    const tip=host.querySelector('.chart-tip');
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
    // Let the initial ResizeObserver notification settle before counting.
    await frame();await frame();
    const rect=plot.getBoundingClientRect.bind(plot);
    let reads=0,updates=0;
    plot.getBoundingClientRect=()=>{reads++;return rect();};
    const observer=new MutationObserver(records=>{updates+=records.length;});
    observer.observe(cursor,{attributeFilter:['x1']});
    const move=x=>hit.dispatchEvent(new PointerEvent('pointermove',{pointerType:'mouse',clientX:x}));
    const value=()=>tip.querySelector('.chart-tip-val')?.textContent;
    const {left,width}=rect();
    for(const ratio of [0,.25,.5,.75]) move(left+width*ratio);
    await frame();
    const row=tip.querySelector('.chart-tip-row');
    const first=value();
    const readsAtFirst=reads;
    for(const ratio of [.74,.76,.75]) move(left+width*ratio);
    await frame();
    const repeated={updates,reads:reads-readsAtFirst};
    plot.style.width='50%';
    await frame();await frame();
    move(left+width*.5);
    await frame();
    const resized=value();
    const sameRow=row===tip.querySelector('.chart-tip-row');
    move(left);
    hit.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse'}));
    await frame();
    const hidden=tip.hidden;
    move(left);
    hit.focus();
    hit.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft'}));
    await frame();
    observer.disconnect();
    return {first,repeated,resized,sameRow,hidden,selected:value(),bucket:hit.getAttribute('aria-valuenow')};
  });
  assert.deepEqual(result,{first:'4s',repeated:{updates:1,reads:0},resized:'5s',sameRow:true,hidden:true,selected:'4s',bucket:'4'});
  await f.clean();
});

test('accessibility: inspecting a chart defers only its paint and retains its accessible table', {timeout:20000}, async t=>{
 const f=await fixture(t);await f.start();await f.page.locator('.chart-hit').waitFor();
 await f.page.locator('.chart-hit').focus();await f.page.keyboard.press('ArrowRight');
 await f.page.evaluate(()=>window.__inspected=document.activeElement);
 const a=f.hold(u=>u.pathname==='/api/timeseries');
 await f.page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await a.seen.promise;
 await f.respond(a,{body:series(444)});
 assert.match(await f.page.locator('#ov-stats').textContent(),/444/);
 assert.equal(await f.page.evaluate(()=>document.activeElement===window.__inspected&&window.__inspected.isConnected),true);
 assert.match(await f.page.locator('#ov-chart table').textContent(),/1m 51s recorded/);
 await f.page.keyboard.press('Tab');
 await f.page.waitForFunction(()=>document.querySelector('#ov-chart table')?.textContent.includes('7m 24s recorded'));
 assert.equal(await f.page.evaluate(()=>document.querySelector('.chart-hit')===window.__inspected),true);
 assert.match(await f.page.locator('.chart-hit').getAttribute('aria-valuetext'),/7m 24s/);
 await f.clean();
});

test('layout: the shell fills a wide screen and back to top returns to the page heading',{timeout:20000},async t=>{
 const f=await fixture(t,'#/overview',{viewport:{width:1920,height:400}});await f.start();
 await f.page.waitForFunction(()=>document.querySelector('#ov-stats')?.textContent.includes('111'));
 assert.equal(await f.page.evaluate(()=>Math.round(document.querySelector('.app').getBoundingClientRect().width)===document.documentElement.clientWidth),true);
 const button=f.page.locator('#back-to-top');assert.equal(await button.isHidden(),true);assert.equal(await button.getAttribute('aria-label'),'Back to top');
 for(const reducedMotion of ['reduce','no-preference']){
   await f.page.emulateMedia({reducedMotion});
   await f.page.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));await button.waitFor();
   await button.click();
   if(reducedMotion==='reduce')assert.equal(await f.page.evaluate(()=>window.scrollY),0);
   await f.page.waitForFunction(()=>window.scrollY===0);await button.waitFor({state:'hidden'});
   assert.equal(await f.page.evaluate(()=>document.activeElement.matches('#view h1')),true);
   await f.page.evaluate(()=>document.activeElement.blur());
 }
 await f.clean();
});

test('settings: effective configuration includes the scrape timeout and concurrency',{timeout:20000},async t=>{
 const f=await fixture(t,'#/settings',{settings:{scrape_interval_seconds:15,scrape_timeout_seconds:5,scrape_concurrency:4,session_lifetime_seconds:43200,retention_days:365,backup_keep_last:7,version:'test'}});
 await f.start();const card=f.page.locator('#config-card');await card.locator('table').waitFor();
 const rows=Object.fromEntries(await card.locator('tr').evaluateAll(nodes=>nodes.map(n=>[n.querySelector('th').textContent,n.querySelector('td').textContent])));
 assert.equal(rows['Scrape interval'],'every 15s');assert.equal(rows['Scrape timeout'],'5s');assert.equal(rows['Scrape concurrency'],'4 at a time');assert.equal(rows['History retention'],'365 days');
 await f.clean();
});

test('backups: the database from before the last restore can be downloaded and put back',{timeout:20000},async t=>{
 const none=await fixture(t,'#/settings');await none.start();await none.page.getByText('No backups yet').waitFor();
 assert.equal(await none.page.locator('#backup-previous').count(),0);await none.clean();
 const f=await fixture(t,'#/settings',{previous:{name:'endlessh.db.previous',size:155648,created_at:'2026-11-06T00:00:00Z'},viewport:{width:390,height:844}});
 await f.start();const row=f.page.locator('#backup-previous');await row.waitFor();
 assert.match(await row.textContent(),/Database before the last restore/);assert.match(await row.textContent(),/152 KB/);
 assert.equal(await row.getByRole('link',{name:'Download'}).getAttribute('href'),'api/backups/previous/download');
 assert.equal(await f.page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth),true);
 await row.getByRole('button',{name:'Undo restore'}).click();
 const dialog=f.page.locator('dialog');assert.match(await dialog.textContent(),/Anything recorded since that restore is lost/);
 await dialog.getByRole('button',{name:'Cancel'}).click();await dialog.waitFor({state:'hidden'});
 assert.equal(f.requests.some(u=>u.pathname==='/api/backups/previous/restore'),false);
 await row.getByRole('button',{name:'Undo restore'}).click();await dialog.getByRole('button',{name:'Undo restore and restart'}).click();
 await f.page.getByText('Undo staged.').first().waitFor();
 const sent=f.requests.filter(u=>u.pathname==='/api/backups/previous/restore');assert.equal(sent.length,1);assert.equal(sent[0].method,'POST');
 await f.clean();
});

const reviewYear = new Date().getUTCFullYear();
const reviewData = {year:reviewYear,from:`${reviewYear}-01-01T00:00:00Z`,to:`${reviewYear+1}-01-01T00:00:00Z`,retention_days:365,machine_count:2,
  first_recorded_at:`${reviewYear}-03-01T00:00:00Z`,last_recorded_at:`${reviewYear}-03-02T23:59:00Z`,opens:40,trapped_seconds:7200,bytes_sent:2048,distinct_ips:3,country_count:2,
  days:[{day:`${reviewYear}-03-01`,opens:30},{day:`${reviewYear}-03-02`,opens:10}],busiest_day:{day:`${reviewYear}-03-01`,opens:30},quietest_day:{day:`${reviewYear}-03-02`,opens:10},
  months:[0,0,40,0,0,0,0,0,0,0,0,0],hours:Array.from({length:24},(_,i)=>i===20?25:i===3?15:0),
  machines:[{name:'Fixture 1',opens:30},{name:'Fixture 2',opens:10}],ports:[{name:'22',opens:35},{name:'unknown',opens:5}],
  countries:[{country:'Germany',country_code:'DE',country_key:'code:DE',addresses:2}],
  addresses:[{ip:'2001:db8:1234:5678:90ab:cdef:1234:5678',country:'Germany',isp:'',trapped_seconds:3600}],networks:[]};
test('review: one year of recorded activity as a deck that hides cards without data',{timeout:20000},async t=>{
 const f=await fixture(t,'#/review',{review:reviewData,viewport:{width:390,height:844}});await f.start();await f.page.locator('.rv-deck').waitFor();
 const text=await f.page.locator('.rv-deck').textContent();
 for(const expected of [/Connections trapped/,/40/,/2h 00m/,/MAR 1/,/March/,/20:00/,/Port 22/,/Unlabelled/,/Fixture 1/,/Germany/,/0 LOGINS/])assert.match(text,expected);
 assert.doesNotMatch(text,/Most persistent network/);
 assert.equal(await f.page.locator('.rv-card').count(),11);
 assert.match(await f.page.locator('#view .filters-note').textContent(),/starts Mar 1/);
 assert.equal(await f.page.locator('#rv-count').textContent(),'1 / 11');
 assert.equal(await f.page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth),true);
 assert.equal(await f.page.evaluate(()=>getComputedStyle(document.querySelector('.rv-months .hot i')).height!==getComputedStyle(document.querySelector('.rv-months div:first-child i')).height),true);
 await f.page.locator('#rv-next').click();await f.page.waitForFunction(()=>document.querySelector('#rv-count').textContent==='2 / 11');
 await f.page.locator('.rv-deck').focus();await f.page.keyboard.press('ArrowLeft');await f.page.waitForFunction(()=>document.querySelector('#rv-count').textContent==='1 / 11');
 assert.equal(await f.page.evaluate(()=>document.querySelector('.nav-link[data-route="review"]').getAttribute('aria-current')),'page');
 await f.page.getByRole('link',{name:new RegExp(String(reviewYear-1))}).click();
 await f.page.getByText(`Nothing recorded for ${reviewYear-1}`).waitFor();
 assert.equal(f.requests.filter(u=>u.pathname==='/api/review').at(-1).searchParams.get('year'),String(reviewYear-1));
 await f.clean();
});

test('settings: the Docs tab holds the metric notes the dashboard pages no longer show',{timeout:20000},async t=>{
 const f=await fixture(t,'#/overview');await f.start();
 const ready={'#/overview':'#ov-stats .stat-value','#/machines':'#machines-card table','#/attackers':'#attackers-table table'};
 for(const [hash,selector] of Object.entries(ready)){
   await f.page.evaluate(h=>{location.hash=h;},hash);await f.page.locator(selector).first().waitFor();
   assert.doesNotMatch(await f.page.locator('#view').textContent(),/Recent-activity threshold|scrape age|About sampled|About activity|Window totals|stale after/);
 }
 assert.equal(await f.page.locator('#view details').count(),0,'Attackers carries no help panel; its notes live under Settings → Docs');
 await f.page.evaluate(()=>{location.hash='#/settings';});await f.page.locator('#pw-form').waitFor();
 await f.page.getByRole('link',{name:'Docs',exact:true}).click();
 await f.page.waitForFunction(()=>location.hash==='#/settings/docs'&&document.querySelector('.docs'));
 assert.equal(await f.page.locator('#pw-form').count(),0);
 assert.deepEqual(await f.page.locator('.docs-grid .card-title').allTextContents(),['Activity','Totals and time','Machines and attackers']);
 const docs=await f.page.locator('.docs-grid').textContent();assert.match(docs,/Twice the scrape interval/);assert.match(docs,/connection-seconds/);assert.match(docs,/Dates use UTC/);assert.match(docs,/Freezing the time range keeps its boundaries fixed/);
 assert.equal(await f.page.getByRole('link',{name:'Docs',exact:true}).getAttribute('aria-current'),'page');
 assert.equal(await f.page.evaluate(()=>document.querySelector('.nav-link[data-route="settings"]').getAttribute('aria-current')),'page');
 assert.equal(await f.page.evaluate(()=>document.activeElement.matches('#view h1')),true);
 await f.page.getByRole('link',{name:'General',exact:true}).click();await f.page.locator('#pw-form').waitFor();
 assert.equal(await f.page.getByRole('link',{name:'General',exact:true}).getAttribute('aria-current'),'page');
 await f.clean();
});

for(const width of [900,520]) test(`accessibility: ${width}px drawer keyboard boundary, return and route context`,{timeout:20000},async t=>{
 const f=await fixture(t,'#/overview',{viewport:{width,height:800}});await f.start();await f.page.locator('.chart-hit').waitFor();
 await f.page.locator('#drawer-btn').focus();await f.page.keyboard.press('Enter');
 assert.equal(await f.page.evaluate(()=>document.activeElement.id),'drawer-close');
 assert.equal(await f.page.locator('#sidebar').getAttribute('aria-modal'),'true');
 assert.equal(await f.page.evaluate(()=>document.querySelector('#view').inert&&document.querySelector('.topbar').inert&&document.querySelector('#back-to-top').inert),true);
 const first=await f.page.evaluate(()=>[...document.querySelectorAll('#sidebar button,#sidebar a[href],#sidebar input,#sidebar [tabindex="0"]')].filter(n=>!n.disabled&&n.getClientRects().length)[0].id);
 await f.page.locator('#'+first).focus();await f.page.keyboard.press('Shift+Tab');
 assert.equal(await f.page.evaluate(()=>document.querySelector('#sidebar').contains(document.activeElement)),true);
 await f.page.keyboard.press('Tab');assert.equal(await f.page.evaluate(()=>document.activeElement.id),first);
 await f.page.keyboard.press('Escape');assert.equal(await f.page.evaluate(()=>document.activeElement.id),'drawer-btn');
 await f.page.keyboard.press('Enter');await f.page.locator('#drawer-close').press('Enter');assert.equal(await f.page.evaluate(()=>document.activeElement.id),'drawer-btn');
 await f.page.keyboard.press('Enter');await f.page.locator('.mcard-link[href="#/machines/1?window=24h"]').focus();await f.page.keyboard.press('Enter');
 await f.page.waitForFunction(()=>document.activeElement.matches('#view h1')&&document.activeElement.textContent.includes('Fixture 1'));
 assert.equal(await f.page.evaluate(()=>document.querySelector('#view').inert),false);
 await f.page.locator('#drawer-btn').press('Enter');await f.page.setViewportSize({width:1280,height:800});
 await f.page.waitForFunction(()=>!document.querySelector('#sidebar').hasAttribute('aria-modal'));
 assert.equal(await f.page.locator('#sidebar').getAttribute('aria-modal'),null);
 assert.equal(await f.page.evaluate(()=>document.activeElement.id),'side-all');await f.clean();
});

for(const theme of ['dark','light']) test(`accessibility: ${theme} search focus, rendered contrast and long content at 200% CSS zoom`,{timeout:20000},async t=>{
 const f=await fixture(t,'#/attackers',{theme,viewport:{width:1040,height:900}});
 const a=f.hold(u=>u.pathname==='/api/attackers');await f.start();await a.seen.promise;
 const long='A very long country and organisation name '.repeat(6);
 await f.respond(a,{body:pageData('2001:0db8:1234:5678:90ab:cdef:1234:5678',{rows:[{...pageData().rows[0],ip:'2001:0db8:1234:5678:90ab:cdef:1234:5678',country:long,country_code:'DE',location:long,isp:long}]})});
 const columns=await f.page.locator('#attackers-table th').count();
 await f.page.evaluate(()=>document.body.style.zoom='2');await f.page.locator('#attackers-q').focus();
 const measured=await f.page.evaluate(()=>{
   const input=document.querySelector('#attackers-q'),box=input.closest('.search'),style=getComputedStyle(box),tokens=getComputedStyle(document.documentElement);
   const lum=hex=>{const rgb=hex.trim().slice(1).match(/../g).map(v=>parseInt(v,16)/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4);return rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;};
   const ratio=(a,b)=>{a=lum(tokens.getPropertyValue(a));b=lum(tokens.getPropertyValue(b));return (Math.max(a,b)+.05)/(Math.min(a,b)+.05);};
   return {outline:style.outlineWidth,focus:ratio('--primary','--card'),text:ratio('--ink','--card'),muted:ratio('--muted','--card'),columns:[...document.querySelectorAll('#attackers-table th')].filter(n=>getComputedStyle(n).display!=='none').length,scrollable:document.querySelector('#attackers-table .table-wrap').scrollWidth>document.querySelector('#attackers-table .table-wrap').clientWidth,reduced:matchMedia('(prefers-reduced-motion: reduce)').matches};
 });
 assert.equal(measured.outline,'2px');assert.ok(measured.focus>=3);assert.ok(measured.text>=4.5);assert.ok(measured.muted>=4.5);assert.equal(measured.columns,columns);assert.equal(measured.scrollable,true);assert.equal(measured.reduced,true);
 console.log('FIX-025 contrast',theme,JSON.stringify(measured));await f.clean();
});

test('accessibility: map focus survives refresh and long error retry returns to a heading',{timeout:20000},async t=>{
 const f=await fixture(t);const a=f.hold(u=>u.pathname==='/api/geo/points');await f.start();await a.seen.promise;
 const point={lat:50,lon:10,country:'Germany',country_code:'DE',country_key:'code:DE',attackers:2,connections:20};
 await f.respond(a,{body:[point]});await f.page.locator('.map-bubble').focus();
 assert.ok(await f.page.locator('#ov-map table caption').count());
 await f.page.evaluate(()=>{window.__bubble=document.activeElement;window.land=document.querySelector('.map-land');});
 const b=f.hold(u=>u.pathname==='/api/geo/points');await f.page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));await b.seen.promise;
 await f.respond(b,{body:[{...point,connections:99}]});assert.equal(await f.page.evaluate(()=>document.activeElement===window.__bubble),true);
 assert.match(await f.page.locator('#ov-map table').textContent(),/20/);
 await f.page.keyboard.press('Tab');
 await f.page.waitForFunction(()=>document.querySelector('#ov-map table')?.textContent.includes('99'));
 assert.equal(await f.page.evaluate(()=>document.querySelector('.map-land')===window.land),true);
 assert.match(await f.page.locator('.map-bubble').getAttribute('aria-label'),/99 cumulative/);
 assert.match(await f.page.locator('#ov-map table').textContent(),/99/);
 const c=f.hold(u=>u.pathname==='/api/geo/points');await f.tick();await c.seen.promise;
 await f.respond(c,{status:503,body:{error:'A long provider error message '.repeat(30)}});
 const d=f.hold(u=>u.pathname==='/api/geo/points');await f.page.locator('#ov-map-state button').focus();await f.page.keyboard.press('Enter');await d.seen.promise;
 await f.respond(d,{body:[point]});assert.equal(await f.page.evaluate(()=>document.activeElement.matches('h1,h2,[data-focus-heading]')),true);await f.clean();
});

for (const [host,scheme,enabled] of [['ip-api.com','http',true],['geo.internal:8443','https',true],['192.168.1.8:8080','http',false]]) test(`provider disclosure: ${host} ${scheme} enabled=${enabled}`,{timeout:20000},async t=>{
 const f=await fixture(t,'#/settings',{settings:{geoip_online_enabled:enabled,geoip_online_rate_per_minute:40,geoip_online_provider_host:host,geoip_online_scheme:scheme}});
 await f.start();const card=f.page.locator('.card').filter({has:f.page.getByRole('heading',{name:'Geography',exact:true})});await card.waitFor();
 const text=await card.textContent();assert.ok(text.includes(host));assert.ok(text.includes(scheme==='https'?'HTTPS (encrypted in transit)':'HTTP (unencrypted)'));
 assert.ok(text.includes(enabled?'Online lookups are on':'Online lookups are off'));
 assert.doesNotMatch(text,/third party/);if(host!=='ip-api.com')assert.doesNotMatch(text,/ip-api\.com/);
 if(!enabled)assert.ok(text.includes('no online lookup requests are sent'));
 await f.clean();
});

for (const state of ['inconclusive','partial','compatible']) test(`connection evidence: ${state} feedback keeps registration available`,{timeout:20000},async t=>{
 const names=['client_open_count_total','client_closed_count_total','sent_bytes_total','trapped_time_seconds_total','client_open_count','client_trapped_time_seconds'];
 const families=names.slice(0,{inconclusive:0,partial:1,compatible:6}[state]).map(name=>({name:'endlessh_'+name,type:'counter',samples:1}));
 const probe={reachable:true,exposition_valid:true,endlessh_evidence:state,clients:state==='compatible'?1:0,message:state==='inconclusive'?'Reachable metrics endpoint. No Endlessh samples yet; result is inconclusive.':'Supported Endlessh metric samples found.',metric_families:families};
 const f=await fixture(t,'#/machines',{probe});await f.start();await f.page.locator('#add-machine').click();
 await f.page.locator('#mf-name').fill('Fixture candidate');await f.page.locator('#mf-host').fill('192.0.2.8');
 await f.page.getByRole('button',{name:'Test connection',exact:true}).click();
 await f.page.waitForFunction(message=>document.querySelector('[data-probe-result]')?.textContent.includes(message),probe.message);
 const result=f.page.locator('[data-probe-result]');assert.match(await result.getAttribute('class'),state==='compatible'?/\bok\b/:/inconclusive/);
 assert.equal(await result.getAttribute('role'),'status');assert.ok((await result.textContent()).includes(probe.message));
 if(state!=='inconclusive')assert.match(await result.textContent(),/endlessh_client_open_count_total \(counter, 1 sample\)/);
 assert.match(await result.textContent(),/test saves no history/i);
 if(state==='inconclusive')assert.match(await result.textContent(),/metrics port.*\/metrics/i);
 if(state==='partial')assert.match(await result.textContent(),/no per-IP samples/i);
 if(state==='compatible')assert.match(await result.textContent(),/scheduled scrapes/i);
 const save=f.hold(u=>u.pathname==='/api/machines'&&u.method==='POST');await f.page.locator('dialog button[type="submit"]').click();await save.seen.promise;
 await f.respond(save,{body:{id:3,name:'Fixture candidate'}});await f.page.locator('dialog').waitFor({state:'hidden'});await f.clean();
});

test('onboarding: saved machine progresses through failure, empty metrics, import and measured growth', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines',{viewport:{width:360,height:800}});
  const {page}=f;
  const list=()=>f.hold(u=>u.pathname==='/api/machines' && u.method==='GET');
  const first=list();
  await f.start();await first.seen.promise;await f.respond(first,{body:[]});
  await page.getByRole('button',{name:'Add your first machine'}).click();
  await page.locator('#mf-name').fill('Edge');
  await page.locator('#mf-host').fill('192.0.2.1');
  const saved={...machine(3),name:'Edge',status:'never_scraped',trapped_now:0,last_scrape_at:null,last_ok_at:null};
  const create=f.hold(u=>u.pathname==='/api/machines' && u.method==='POST');
  const reload=list();
  await page.locator('dialog button[type="submit"]').click();await create.seen.promise;
  await f.respond(create,{status:201,body:saved});await reload.seen.promise;
  const progress=page.locator('#view [aria-label="Collection progress"]');
  assert.equal(await progress.count(),1);
  assert.match(await progress.innerText(),/waiting for the first scheduled scrape/i);
  await f.respond(reload,{status:503,body:{error:'Delayed list'}});
  assert.match(await progress.innerText(),/status unavailable/i);
  assert.match(await progress.textContent(),/Saved · complete/);
  assert.equal(await page.getByText('No machines registered yet').count(),0);
  const empty={baseline:false,sampled:false,undated_ips:false,measured_growth:false};
  const update=async row=>{
    const next=list();await f.tick();await next.seen.promise;await f.respond(next,{body:[row]});
    return progress.innerText();
  };
  const failed={...saved,last_scrape_at:checkedAt,consecutive_failures:1,last_error:'metrics endpoint returned 404',collection:empty};
  assert.match(await update(failed),/scrape failed/i);
  assert.match(await page.locator('#machines-card').innerText(),/404/);
  const ok={...saved,status:'ok',last_scrape_at:checkedAt,last_ok_at:checkedAt,collection:empty};
  assert.match(await update(ok),/no supported counters.*metrics port/is);
  const baseline={...empty,baseline:true,sampled:true};
  assert.match(await update({...ok,collection:baseline}),/no measured growth.*normal/is);
  const imported={...baseline,undated_ips:true};
  const text=await update({...ok,collection:imported});
  assert.match(text,/imported.*unknown activity time/is);
  assert.match(text,/no measured growth/i);
  const milestones=await progress.getByRole('listitem').allTextContents();
  assert.deepEqual(milestones.map(s=>s.replace(/^\d+/,'')),['Saved · complete','Scrape attempted · complete',
    'Successful observation · complete','Baseline stored · complete','Measured growth · pending']);
  assert.equal(await progress.evaluate(el=>el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth),true);
  const growing={...ok,collection:{...baseline,measured_growth:true}};
  assert.match(await update(growing),/growth recorded/i);
  assert.match(await update({...growing,consecutive_failures:1,status:'degraded'}),/latest scrape failed/i);
  assert.match(await progress.textContent(),/Measured growth · complete/);
  assert.equal(f.requests.some(u=>u.pathname==='/api/machines/test'),false);
  await f.clean();
});

test('onboarding: detail keeps disabled, unsampled, stale and missing evidence distinct from quiet', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1?port=22&window=7d',{portRows,theme:'light'});
  const list=()=>f.hold(u=>u.pathname==='/api/machines');
  const first=list();await f.start();await first.seen.promise;
  const observed={...machine(1),trapped_now:0,last_ok_at:checkedAt,last_scrape_at:checkedAt,
    collection:{baseline:true,sampled:true,undated_ips:false,measured_growth:false}};
  await f.respond(first,{body:[{...observed,enabled:false,status:'disabled'}]});
  await f.page.locator('#md-chart svg').waitFor();
  const progress=f.page.locator('#md-health [aria-label="Collection progress"]');
  assert.equal(await progress.count(),1);
  assert.match(await progress.innerText(),/scraping is disabled/i);
  const update=async row=>{
    // Refresh rounds are serialized. Wait for all three panel reads to settle
    // before asking for another round, even though progress updates first.
    const panels=['timeseries','ports','attackers'].map(name=>f.hold(u=>u.pathname==='/api/'+name));
    const next=list();await f.tick();await next.seen.promise;await f.respond(next,{body:[row]});
    await Promise.all(panels.map(p=>p.seen.promise));
    await Promise.all(panels.map((p,i)=>f.respond(p,{body:[series(0),{rows:[]},pageData()][i]})));
    return progress.innerText();
  };
  assert.match(await update({...observed,status:'stale'}),/stale/i);
  assert.match(await update({...observed,collection:{...observed.collection,sampled:false}}),/no supported counters/i);
  assert.match(await update({...observed,collection:undefined}),/unavailable/i);
  const quiet=await update(observed);
  assert.match(quiet,/no measured growth/i);
  assert.doesNotMatch(quiet,/imported|growth recorded/i);
  const failure=list();await f.tick();await failure.seen.promise;await f.respond(failure,{status:503,body:{error:'Retry later'}});
  assert.match(await progress.innerText(),/previous|unavailable/i);
  await f.clean();
});

test('onboarding: probe advice belongs only to the tested target', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines',{viewport:{width:360,height:800}});
  await f.start();await f.page.locator('[data-edit="1"]').click();
  const button=f.page.getByRole('button',{name:'Test connection',exact:true});
  const probe=()=>f.hold(u=>u.pathname==='/api/machines/test');
  const pending=probe();await button.click();await pending.seen.promise;
  const result=f.page.locator('[data-probe-result]');
  await f.page.locator('#mf-port').fill('3000');
  await f.respond(pending,{status:502,body:{error:'Old target failed'}});
  assert.equal(await result.isVisible(),false);
  const client=probe();await button.click();await client.seen.promise;
  await f.respond(client,{body:{endlessh_evidence:'partial',clients:1,message:'One family.',
    metric_families:[{name:'endlessh_client_trapped_time_seconds',type:'counter',samples:2}]}});
  assert.match(await result.innerText(),/machine totals/i);
  assert.match(await result.innerText(),/2 samples/);
  assert.equal(await result.evaluate(el=>el.closest('dialog').scrollWidth<=el.closest('dialog').clientWidth),true);
  await f.page.locator('#mf-path').fill('/other');
  assert.equal(await result.isVisible(),false);
  const bad=probe();await button.click();await bad.seen.promise;
  await f.respond(bad,{status:502,body:{error:'Answered with HTTP 404. Check the metrics path.'}});
  assert.match(await result.innerText(),/404.*metrics path/);
  assert.equal(await f.page.locator('dialog button[type="submit"]').isEnabled(),true);
  await f.clean();
});

const portRows = [{port:'22',opens:30,closes:3,bytes_sent:300,trapped_seconds:30,observed_seconds:60,samples:2},{port:'2222',opens:70,closes:7,bytes_sent:700,trapped_seconds:70,observed_seconds:60,samples:2}];

test('machine panels: a port change and chart retry each issue one read and keep the previous scope visible', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1',{portRows});
  await f.page.clock.setFixedTime(new Date(checkedAt));
  await f.start();
  await f.page.locator('#md-ports tbody').waitFor();
  await f.page.locator('#md-table tbody').waitFor();
  await f.page.locator('#md-chart svg').waitFor();
  const select=f.page.locator('#md-port');
  const totals=f.page.locator('#md-port-totals');
  const state=f.page.locator('#md-chart-state');
  const cutoff=f.requests.find(u=>u.pathname==='/api/ports').searchParams.get('as_of');
  await f.page.clock.setFixedTime(new Date('2026-11-07T00:02:00Z'));
  await f.page.evaluate(()=>window.oldPanels=['#md-ports tbody','#md-table tbody','#view h1'].map(s=>document.querySelector(s)));
  const before=f.requests.length;
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  await select.focus();
  await select.selectOption('22');
  await chart.seen.promise;
  const reads=()=>f.requests.slice(before).map(u=>[u.method,u.pathname,u.searchParams.get('port'),u.searchParams.get('as_of')]);
  const one=['GET','/api/timeseries','22',cutoff];
  assert.deepEqual(reads(),[one]);
  assert.match(await state.innerText(),/loading.*port 22.*last successful.*all ports/is);
  assert.match(await totals.innerText(),/all ports.*100/is);
  assert.equal(await f.page.evaluate(()=>document.activeElement.id),'md-port');
  await f.respond(chart,{status:503,body:{error:'Chart unavailable'}});
  assert.match(await state.innerText(),/refresh failed.*port 22.*all ports/is);
  assert.match(await totals.innerText(),/all ports.*100/is);
  assert.equal(await select.inputValue(),'22');
  const retry=f.hold(u=>u.pathname==='/api/timeseries');
  await state.locator('button').click();
  await retry.seen.promise;
  assert.match(await state.innerText(),/loading.*port 22.*last successful.*all ports/is);
  const data=series(30);
  Object.assign(data.series[0].points[0],{available:true,bytes_sent:300});
  await f.respond(retry,{body:data});
  await state.waitFor({state:'hidden'});
  assert.deepEqual(reads(),[one,one]);
  assert.match(await totals.innerText(),/port 22.*30s.*300 B/is);
  assert.match(await f.page.locator('#md-chart table').textContent(),/30s recorded/);
  assert.equal(await f.page.evaluate(()=>window.oldPanels.every(panel=>panel.isConnected)),true);
  await f.clean();
});

test('machine panels: changing port during a range refresh keeps all-port results and rejects stale chart errors', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1',{portRows});
  await f.start();
  await f.page.locator('#md-ports tbody').waitFor();
  await f.page.locator('#md-table tbody').waitFor();
  await f.page.locator('#md-chart svg').waitFor();
  const old=f.hold(u=>u.pathname==='/api/timeseries');
  const attackers=f.hold(u=>u.pathname==='/api/attackers');
  const ports=f.hold(u=>u.pathname==='/api/ports');
  await f.page.locator('#scope-range [data-window="7d"]').click();
  await Promise.all([old.seen.promise,attackers.seen.promise,ports.seen.promise]);
  const rowsState=f.page.locator('#md-attackers-state');
  assert.equal(await rowsState.isVisible(),true);
  assert.match(await rowsState.innerText(),/loading.*7d.*last successful.*24h/is);
  const select=f.page.locator('#md-port');
  await select.focus();
  await select.selectOption('2222');
  await f.page.locator('#md-port-totals').getByText('70',{exact:true}).waitFor();
  await f.respond(ports,{body:{collection_started_at:checkedAt,rows:portRows.slice(0,1)}});
  await f.respond(attackers,{status:503,body:{error:'Rows failed'}});
  await f.respond(old,{status:500,body:{error:'Obsolete chart'}});
  assert.equal(await f.page.evaluate(()=>document.activeElement.id),'md-port');
  assert.equal(await select.inputValue(),'2222');
  assert.equal(await f.page.locator('#md-ports tbody tr').count(),1);
  assert.match(await f.page.locator('#md-port-totals').innerText(),/port 2222.*70/is);
  assert.equal(await f.page.locator('#md-chart-state').isVisible(),false);
  assert.match(await rowsState.innerText(),/Rows failed.*last successful.*24h/is);
  assert.match(await f.page.locator('#md-table').innerText(),/192\.0\.2\.2/);
  const link=f.page.getByRole('link',{name:/View all .* rows/});
  const exact=f.page.locator('#md-table').getByRole('link',{name:'192.0.2.2'});
  assert.match(await link.getAttribute('href'),/window=24h/);
  assert.equal((await linkParams(exact)).window,'24h');
  await rowsState.locator('button').click();
  await rowsState.waitFor({state:'hidden'});
  assert.match(await link.getAttribute('href'),/window=7d/);
  assert.equal((await linkParams(exact)).window,'7d');
  await f.clean();
});

test('port detail: selection scopes chart and totals, preserves context and ignores stale responses',{timeout:20000},async t=>{
 const f=await fixture(t,'#/machines/1',{portRows});await f.start();await f.page.locator('#md-ports tbody').waitFor();await f.page.locator('#md-chart svg').waitFor();
 assert.match(await f.page.locator('#md-port-totals').textContent(),/100/);assert.equal(await f.page.locator('#md-ports tbody tr').count(),2);
 const old=f.hold(u=>u.pathname==='/api/timeseries'&&u.searchParams.get('port')==='22');
 await f.page.locator('#md-port').selectOption('22');await old.seen.promise;
 await f.page.locator('#md-port').selectOption('2222');await f.page.waitForFunction(()=>document.querySelector('#md-port-totals')?.textContent.includes('70'));
 const obsolete=series(999);obsolete.series[0].points[0].available=true;
 await f.respond(old,{body:obsolete});assert.equal(await f.page.locator('#md-port').inputValue(),'2222');assert.doesNotMatch(await f.page.locator('#md-port-totals').textContent(),/999/);
 assert.match(await f.page.locator('#md-chart table').textContent(),/1m 10s recorded/);assert.match(await f.page.locator('#md-port-totals').textContent(),/700 B/);assert.match(await f.page.locator('#view h1').textContent(),/Fixture 1/);
 assert.equal(await f.page.evaluate(()=>location.hash),'#/machines/1?window=24h&port=2222');
 const chart7d=f.hold(u=>u.pathname==='/api/timeseries'&&u.searchParams.get('window')==='7d');
 const ports7d=f.hold(u=>u.pathname==='/api/ports'&&u.searchParams.get('window')==='7d');
 await f.page.locator('#scope-range [data-window="7d"]').click();await Promise.all([chart7d.seen.promise,ports7d.seen.promise]);
 const scoped=series(70);Object.assign(scoped.series[0].points[0],{available:true,bytes_sent:700});
 await f.respond(chart7d,{body:scoped});await f.respond(ports7d,{body:{collection_started_at:checkedAt,rows:portRows}});
 assert.equal(await f.page.locator('#scope-range [data-window="7d"]').getAttribute('aria-pressed'),'true');
 assert.equal(await f.page.locator('#md-port').inputValue(),'2222');
 const last=f.requests.filter(u=>u.pathname==='/api/timeseries').at(-1);assert.equal(last.searchParams.get('machines'),'1');assert.equal(last.searchParams.get('window'),'7d');assert.equal(last.searchParams.get('port'),'2222');assert.equal(f.requests.filter(u=>u.pathname==='/api/ports').at(-1).searchParams.get('as_of'),last.searchParams.get('as_of'));
 assert.ok(f.requests.filter(u=>u.pathname==='/api/attackers').every(u=>!u.searchParams.has('port')));
 if(process.env.UI_PORT_SCREENSHOT_PATH){await f.page.evaluate(()=>window.scrollTo(0,0));await f.page.screenshot({path:process.env.UI_PORT_SCREENSHOT_PATH+'-desktop.png',fullPage:true});}await f.clean();
});
test('port detail: unknown URL selection stays selected and displays unavailable at narrow width',{timeout:20000},async t=>{
 const f=await fixture(t,'#/machines/1?port=65535',{portRows,viewport:{width:520,height:900}});await f.start();await f.page.locator('#md-ports tbody').waitFor();await f.page.locator('#md-chart svg').waitFor();
 assert.equal(await f.page.locator('#md-port').inputValue(),'65535');assert.match(await f.page.locator('#md-port-totals').textContent(),/Unavailable/);
 assert.match(await f.page.locator('#md-chart table').textContent(),/Unavailable/);assert.equal(await f.page.locator('#md-ports th[scope="col"]').count(),6);
 if(process.env.UI_PORT_SCREENSHOT_PATH)await f.page.screenshot({path:process.env.UI_PORT_SCREENSHOT_PATH+'-mobile.png',fullPage:true});
 await f.page.setViewportSize({width:1081,height:800});
 assert.equal(await f.page.locator('#md-port-totals .stat').evaluateAll(cards=>cards.every(card=>card.scrollWidth<=card.clientWidth)),true);
 await f.page.setViewportSize({width:520,height:900});
 await f.page.locator('#md-port').focus();await f.page.locator('#md-port').selectOption('22');await f.page.waitForFunction(()=>document.querySelector('#md-port-totals')?.textContent.includes('30'));
 assert.equal(await f.page.evaluate(()=>document.activeElement.id),'md-port');await f.clean();
});

test('attackers: search focus explains the auto-refresh pause without blocking searches', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers');
  await f.page.clock.setFixedTime(new Date('2026-11-07T00:00:00Z'));
  await f.start();
  await f.page.locator('#attackers-table tbody tr').waitFor();
  const status=f.page.locator('[data-refresh-status]');
  const input=f.page.locator('#attackers-q');
  const machineLoads=()=>f.requests.filter(isIdentity).length;
  const before=machineLoads();
  assert.match(await status.innerText(),/Auto-refresh on/);
  await input.focus();
  assert.equal(await status.isVisible(),true);
  assert.match(await status.innerText(),/Auto-refresh paused.*field/i);

  // The fixture's normal tick blurs the active control. Keep focus for this one.
  await f.page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  const queried=u=>u.pathname==='/api/attackers'&&u.searchParams.get('q')==='192.0.2';
  const search=f.hold(queried);
  await input.fill('192.0.2');
  await search.seen.promise;
  await f.respond(search,{body:pageData('192.0.2.77')});
  await f.page.locator('#attackers-table').getByText('192.0.2.77',{exact:true}).waitFor();
  assert.equal(machineLoads(),before);
  assert.equal(await status.isVisible(),true);

  await input.blur();
  assert.match(await status.innerText(),/Auto-refresh on/);
  const resumed=f.hold(queried);
  await f.tick();
  await resumed.seen.promise;
  assert.equal(machineLoads(),before+1);
  await f.respond(resumed,{body:pageData()});
  await f.clean();
});

test('overview: health advances the dashboard timestamp only for the latest successful summary', {timeout:20000}, async t=>{
  const f=await fixture(t);
  const first=new Date('2026-11-07T00:00:00Z');
  await f.page.clock.setFixedTime(first);
  await f.start();
  const health=f.page.locator('#ov-health');
  await f.page.locator('#ov-stats .stat-value').first().waitFor();
  assert.equal(await health.isVisible(),true);
  const updated=health.locator('time#ov-updated[datetime]');
  const receipt=async()=>Date.parse(await updated.getAttribute('datetime'));
  assert.equal(await receipt(),first.getTime());

  const old=f.hold(u=>u.pathname==='/api/timeseries'&&u.searchParams.get('window')==='24h');
  await f.tick();
  await old.seen.promise;
  await f.page.clock.setFixedTime(new Date(first.getTime()+60000));
  const failed=f.hold(u=>u.pathname==='/api/timeseries'&&u.searchParams.get('window')==='7d');
  await f.page.locator('#scope-range [data-window="7d"]').click();
  await failed.seen.promise;
  assert.match(await health.innerText(),/updating/i);
  assert.equal(await receipt(),first.getTime());
  await f.respond(failed,{status:503,body:{error:'Timeseries unavailable'}});
  await f.page.locator('#ov-summary-state button').waitFor();
  assert.match(await health.innerText(),/refresh failed/i);
  assert.equal(await receipt(),first.getTime());

  const retried=new Date(first.getTime()+120000);
  await f.page.clock.setFixedTime(retried);
  await f.page.locator('#ov-summary-state button').click();
  await f.page.locator('#ov-summary-state').waitFor({state:'hidden'});
  assert.equal(await receipt(),retried.getTime());
  assert.doesNotMatch(await health.innerText(),/refresh failed/i);
  await f.page.clock.setFixedTime(new Date(first.getTime()+180000));
  await f.respond(old,{body:series(999)});
  assert.equal(await receipt(),retried.getTime());
  assert.match(await f.page.locator('#ov-stats').textContent(),/222/);
  await f.clean();
});

test('machine panels: slow or failed attackers leave health, ports and chart usable through keyboard retry', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1',{portRows});
  await f.page.clock.setFixedTime(new Date(checkedAt));
  const attackers=f.hold(u=>u.pathname==='/api/attackers');
  await f.start();
  await attackers.seen.promise;
  await f.page.locator('#md-chart table').waitFor({state:'attached',timeout:3000});
  await f.page.locator('#md-ports tbody').waitFor({timeout:3000});
  const checkHealthy=async()=>{
    assert.match(await f.page.locator('#view h1').innerText(),/Fixture 1/);
    assert.match(await f.page.locator('#view').innerText(),/Last success/i);
    assert.equal(await f.page.locator('#md-ports tbody tr').count(),2);
    assert.match(await f.page.locator('#md-chart table').textContent(),/1m 40s recorded/);
    assert.match(await f.page.locator('#md-port-totals').innerText(),/100/);
  };
  await checkHealthy();
  await f.respond(attackers,{status:503,body:{error:'Attacker rows unavailable'}});
  const state=f.page.locator('#md-attackers-state');
  await state.locator('button').waitFor({timeout:3000});
  assert.match(await state.innerText(),/Attacker rows unavailable.*No successful data yet/is);
  await checkHealthy();

  const cutoff=f.requests.find(u=>u.pathname==='/api/attackers').searchParams.get('as_of');
  assert.ok(cutoff);
  await f.page.clock.setFixedTime(new Date('2026-11-07T00:02:00Z'));
  const before=f.requests.length;
  await state.locator('button').focus();
  await f.page.keyboard.press('Enter');
  await f.page.locator('#md-table tbody tr').waitFor();
  assert.deepEqual(f.requests.slice(before).map(u=>[u.method,u.pathname,u.searchParams.get('as_of')]),[['GET','/api/attackers',cutoff]]);
  assert.equal(await state.isVisible(),false);
  assert.equal(await f.page.evaluate(()=>document.activeElement.matches('#view h1, #view h2')),true);
  await checkHealthy();
  await f.clean();
});

test('machine panels: a failed ports list leaves the selected port chart and attacker rows usable', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1?port=22',{portRows});
  await f.page.clock.setFixedTime(new Date(checkedAt));
  const ports=f.hold(u=>u.pathname==='/api/ports');
  await f.start();
  await ports.seen.promise;
  await f.respond(ports,{status:503,body:{error:'Port summary unavailable'}});
  const state=f.page.locator('#md-ports-state');
  await state.locator('button').waitFor({timeout:3000});
  assert.match(await state.innerText(),/Port summary unavailable/);
  await f.page.locator('#md-chart table').waitFor({state:'attached',timeout:3000});
  await f.page.locator('#md-table tbody tr').waitFor({timeout:3000});
  const select=f.page.locator('#md-port');
  assert.equal(await select.inputValue(),'22');
  assert.match(await f.page.locator('#md-chart table').textContent(),/30s recorded/);
  assert.match(await f.page.locator('#md-port-totals').innerText(),/30s/);
  assert.match(await f.page.locator('#md-table').innerText(),/192\.0\.2\.2/);

  const before=f.requests.length;
  await state.locator('button').click();
  await f.page.locator('#md-ports tbody').waitFor();
  assert.deepEqual(f.requests.slice(before).map(u=>[u.method,u.pathname,u.searchParams.has('port')]),[['GET','/api/ports',false]]);
  assert.equal(await state.isVisible(),false);
  assert.equal(await select.inputValue(),'22');
  assert.deepEqual(await select.locator('option').evaluateAll(options=>options.map(o=>o.value).sort()),['','22','2222']);
  await f.clean();
});

test('machine panels: inspecting a chart defers its subtotals while other panels update', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1?port=22',{portRows});
  await f.start();
  await f.page.locator('#md-table tbody').waitFor();
  await f.page.locator('#md-ports tbody').waitFor();
  const hit=f.page.locator('#md-chart .chart-hit');
  await hit.focus();
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  const attackers=f.hold(u=>u.pathname==='/api/attackers');
  await f.page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await Promise.all([chart.seen.promise,attackers.seen.promise]);
  const quiet=series(0);
  quiet.series[0].points[0].available=true;
  await f.respond(chart,{body:quiet});
  await f.respond(attackers,{body:pageData('192.0.2.77')});
  assert.match(await f.page.locator('#md-table').innerText(),/192\.0\.2\.77/);
  assert.equal(await hit.evaluate(el=>el===document.activeElement),true);
  assert.match(await f.page.locator('#md-chart table').textContent(),/30s recorded/);
  assert.match(await f.page.locator('#md-port-totals').innerText(),/30s/);
  await f.page.keyboard.press('Tab');
  await f.page.locator('#md-port-totals').getByText('0s',{exact:true}).waitFor();
  assert.match(await f.page.locator('#md-chart table').textContent(),/0s recorded/);
  assert.equal(await f.page.locator('#md-unavailable').isVisible(),false);
  await f.clean();
});

test('machine panels: machine list recovery preserves the selected port and discards a late chart', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1?port=22',{portRows});
  const list=f.hold(u=>u.pathname==='/api/machines');
  await f.start();
  await list.seen.promise;
  await f.respond(list,{status:503,body:{error:'List temporarily unavailable'}});
  await f.page.getByText('Machine list unavailable',{exact:true}).waitFor({timeout:3000});
  await f.page.locator('#side-refresh-state button').click();
  await f.page.locator('#md-ports tbody').waitFor();
  await f.page.locator('#md-port-totals').getByText('30s',{exact:true}).waitFor();
  const old=f.hold(u=>u.pathname==='/api/timeseries');
  await f.page.locator('#md-port').selectOption('2222');
  await old.seen.promise;
  const missing=f.hold(u=>u.pathname==='/api/machines');
  await f.tick();
  await missing.seen.promise;
  await f.respond(missing,{body:[machine(2)]});
  await f.page.getByText('Machine not found',{exact:true}).waitFor();
  await f.tick();
  await f.page.locator('#md-port-totals').getByText('70',{exact:true}).waitFor({timeout:3000});
  await f.respond(old,{status:503,body:{error:'Obsolete chart'}});
  assert.equal(await f.page.locator('#md-port').inputValue(),'2222');
  assert.equal(await f.page.evaluate(()=>location.hash),'#/machines/1?window=24h&port=2222');
  assert.equal(await f.page.locator('#md-chart-state').isVisible(),false);
  await f.clean();
});

test('scope: choosing a group updates all Overview reads and identifies disabled history at 360px', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview',{viewport:{width:360,height:800}});
  const list=f.hold(u=>u.pathname==='/api/machines');
  const group='Edge & lab';
  await f.start();
  await list.seen.promise;
  await f.respond(list,{body:[
    {...machine(1),group_label:group},
    {...machine(2),group_label:'Edge'},
    {...machine(3),group_label:group,enabled:false,status:'disabled'},
  ]});
  const picker=f.page.locator('#scope-group');
  await picker.waitFor({timeout:3000});
  await f.page.locator('#ov-stats .stat-value').first().waitFor();
  const paths=['/api/overview','/api/timeseries','/api/attackers','/api/geo/points','/api/geo/countries'];
  const before=f.requests.length;
  const reads=paths.map(path=>f.page.waitForResponse(response=>{
    const url=new URL(response.url());
    return url.pathname===path && url.searchParams.get('machines')==='1,3';
  }));
  await picker.selectOption(group);
  await Promise.all(reads);
  const scoped=f.requests.slice(before).filter(u=>paths.includes(u.pathname));
  assert.ok(scoped.every(u=>u.searchParams.get('machines')==='1,3'));
  assert.equal(new Set(scoped.map(u=>u.searchParams.get('as_of'))).size,1);
  assert.deepEqual(await f.page.locator('.mcard-check:checked').evaluateAll(nodes=>nodes.map(n=>n.value)),['1','3']);
  assert.equal(await f.page.evaluate(()=>new URLSearchParams(location.hash.split('?')[1]).get('machines')),'1,3');
  assert.equal(await picker.inputValue(),group);
  const bar=f.page.locator('#scope-bar');
  assert.match(await bar.innerText(),/disabled.*history|history.*disabled/is);
  assert.equal(await bar.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth),true);
  await f.clean();
});

test('scope: empty Attackers selection offers the mobile drawer and Select all retains the investigation', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=0&window=7d&q=192.0.2',{viewport:{width:360,height:800}});
  await f.start();
  const empty=f.page.locator('#scope-empty');
  await empty.waitFor({timeout:3000});
  assert.match(await empty.innerText(),/No machines selected/i);
  const reads=()=>f.requests.filter(u=>u.pathname==='/api/attackers'||u.pathname==='/api/attackers/countries');
  assert.equal(reads().length,0);
  const choose=empty.getByRole('button',{name:'Choose machines'});
  await choose.click();
  assert.equal(await f.page.locator('#sidebar').getAttribute('aria-modal'),'true');
  assert.equal(await f.page.locator('.mcard-check:checked').count(),0);
  await f.page.keyboard.press('Escape');
  assert.equal(await choose.evaluate(el=>el===document.activeElement),true);
  assert.equal(reads().length,0);
  await empty.getByRole('button',{name:'Select all'}).click();
  await f.page.locator('#attackers-table tbody').waitFor();
  await f.page.locator('#attackers-country option[value="code:DE"]').waitFor({state:'attached'});
  assert.equal(await empty.isVisible(),false);
  assert.equal(await f.page.locator('.mcard-check:checked').count(),2);
  assert.equal(await f.page.locator('#attackers-q').inputValue(),'192.0.2');
  const query=new URLSearchParams(await f.page.evaluate(()=>location.hash.split('?')[1]));
  assert.equal(query.get('q'),'192.0.2');
  assert.equal(query.get('window'),'7d');
  assert.equal(query.get('machines'),'1,2');
  assert.equal(reads().length,2);
  assert.ok(reads().every(u=>u.searchParams.get('machines')==='1,2' && u.searchParams.get('window')==='7d'));
  assert.equal(reads().find(u=>u.pathname==='/api/attackers').searchParams.get('q'),'192.0.2');
  await f.clean();
});

const scopeQuery=page=>Object.fromEntries(new URLSearchParams(new URL(page.url()).hash.split('?')[1]));

const linkParams=async link=>Object.fromEntries(new URLSearchParams((await link.getAttribute('href')).split('?')[1]));
const attackerRead=f=>f.requests.filter(u=>u.pathname==='/api/attackers').at(-1).searchParams;

for (const width of [360,390]) test(`mobile: ${width}px machine/IP rows keep details, sort, focus and links without sideways scrolling`, {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?basis=observed&window=7d',{touch:true,viewport:{width,height:820},theme:width===390?'light':'dark'});
  const {page}=f;
  const ip='2001:db8:1234:5678:abcd:ef01:2345:6789';
  const active={...undated,ip,country_key:'code:DE',location:'Germany, Frankfurt',isp:'A'.repeat(80),status:'trapped',
    last_measured_activity_at:'2026-11-06T23:59:00Z',first_seen:'2026-11-05T20:35:00Z',connections:87,trapped_seconds:120};
  const other={...undated,ip,machine_id:2,machine_name:'Remote-'+ 'b'.repeat(60),first_observation_known:false};
  const holdRows=()=>f.hold(u=>u.pathname==='/api/attackers');
  const first=holdRows();
  await page.clock.setFixedTime(new Date(checkedAt));
  await f.start();await first.seen.promise;
  await f.respond(first,{body:pageData(ip,{distinct_ips:1,rows:[active,other]})});
  const table=page.locator('#attackers-table');
  const fits=async()=>assert.ok(await table.locator('.table-wrap').evaluate(el=>
    el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth &&
    document.querySelector('.nav').scrollWidth<=document.querySelector('.nav').clientWidth &&
    [...el.querySelectorAll('a,button,summary,dd')].every(n=>n.getBoundingClientRect().right<=innerWidth)));
  await fits();
  const row=table.getByRole('row').filter({hasText:'Fixture 1'});
  const second=table.getByRole('row').filter({hasText:other.machine_name});
  assert.match(await row.innerText(),/Last measured activity.*1m ago.*Recently active/is);
  assert.match(await second.innerText(),/Last measured activity.*Unknown.*Activity time unknown/is);
  assert.doesNotMatch(await row.innerText(),/cumulative|Frankfurt/i);
  assert.equal((await linkParams(row.getByRole('link',{name:ip}))).ip,ip);
  const summary=row.locator('summary');
  await summary.tap();
  assert.match(await row.innerText(),/Connection time \(cumulative\).*2m 00s.*Connections \(cumulative\).*87.*undated/is);
  assert.match(await row.innerText(),/Frankfurt.*A{80}.*First observed.*UTC.*Last observed.*UTC/is);
  assert.match(await row.innerText(),/Last measured activity.*(?:11|23):59.*UTC/is);
  assert.equal((await linkParams(row.getByRole('link',{name:'DE',exact:true}))).country_key,'code:DE');
  await fits();
  const refresh=holdRows();
  await summary.focus();
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await refresh.seen.promise;
  await f.respond(refresh,{body:pageData(ip,{rows:[other,{...active,connections:88}]})});
  assert.equal(await summary.evaluate(el=>el===document.activeElement),true);
  assert.match(await row.innerText(),/88/);
  assert.doesNotMatch(await second.innerText(),/cumulative/i);
  await summary.press('Enter');
  assert.doesNotMatch(await row.innerText(),/cumulative/i);
  await second.locator('summary').press('Space');
  assert.match(await second.innerText(),/Earlier observation unknown/);
  const sort=table.getByRole('combobox',{name:'Sort by'});
  for(const order of ['desc','asc']){
    const sorted=holdRows();
    if(order==='desc')await sort.selectOption('last_activity');
    else await table.getByRole('button',{name:/Sort ascending/}).tap();
    await sorted.seen.promise;
    const params=attackerRead(f);
    assert.deepEqual(['sort','order','basis','window'].map(k=>params.get(k)),['last_activity',order,'observed','7d']);
    await f.respond(sorted,{body:pageData(ip,{rows:[active,other]})});
    await fits();
  }
  const reads=f.requests.length;
  await page.setViewportSize({width:1440,height:900});
  await table.locator('[aria-sort="ascending"] [data-sort="last_activity"]').waitFor();
  assert.equal(await table.getByRole('columnheader').count(),11);
  assert.equal(await table.getByRole('combobox').count(),0);
  await page.setViewportSize({width,height:820});
  await sort.waitFor();
  assert.equal(f.requests.length,reads);
  await fits();
  await f.clean();
});

for(const width of [360,390]) test(`mobile: ${width}px overview and machine detail expose the same IP observations and metric help`, {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview',{touch:true,viewport:{width,height:820},theme:width===390?'light':'dark',portRows});
  const {page}=f;
  const data=pageData(undefined,{rows:[{...undated,status:'trapped',last_measured_activity_at:checkedAt,location:'Berlin'}]});
  const holdRows=()=>f.hold(u=>u.pathname==='/api/attackers');
  let request=holdRows();
  await page.clock.setFixedTime(new Date(checkedAt));
  await f.start();
  for(const selector of ['#ov-top-table','#md-table']){
    await request.seen.promise;
    await f.respond(request,{body:data});
    const table=page.locator(selector);
    assert.ok(await table.locator('.table-wrap').evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert.match(await table.innerText(),/Fixture 1.*Last measured activity.*just now.*Recently active/is);
    await table.locator('summary').tap();
    assert.match(await table.innerText(),/Berlin.*UTC/is);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
      [...document.querySelectorAll('.table-wrap')].every(el=>el.scrollWidth<=el.clientWidth)));
    if(selector==='#ov-top-table'){
      request=holdRows();
      await table.getByRole('link',{name:'Fixture 1'}).tap();
    }
  }
  const help=page.locator('#md-chart details');
  await page.locator('#md-port-table tbody').waitFor();
  assert.equal(await page.locator('#md-port-table').getByRole('columnheader').count(),6);
  assert.match(await page.locator('#md-port-table tbody').innerText(),/Port 22.*Connection opens.*30.*Observed time.*2 samples/is);
  assert.doesNotMatch(await page.locator('#md-chart').innerText(),/exceed wall-clock/);
  await help.locator('summary').press('Enter');
  assert.match(await help.innerText(),/connection-seconds.*exceed wall-clock/);
  await f.clean();
});

test('investigation: map country, exact IP, machine and Back keep the frozen fleet and filters', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1,2&window=7d&as_of='+checkedAt);
  const points=f.hold(u=>u.pathname==='/api/geo/points');
  const countries=f.hold(u=>u.pathname==='/api/geo/countries');
  await f.start();
  const germany={country:'Germany',country_key:'code:DE',country_code:'DE',connections:9,attackers:2};
  await Promise.all([points.seen.promise,countries.seen.promise]);
  await f.respond(points,{body:[{...germany,lat:50,lon:10},{lat:41,lon:4,connections:1,attackers:1}]});
  await f.respond(countries,{body:[germany,{country:'Germany',country_key:'name:germany',connections:3}]});
  const {page}=f;
  const bubble=page.locator('a.map-bubble');
  assert.equal(await bubble.count(),1);
  const scope={machines:'1,2',window:'7d',as_of:new Date(checkedAt).toISOString()};
  assert.deepEqual(await linkParams(bubble),{...scope,country_key:'code:DE'});
  assert.deepEqual(await linkParams(page.locator('#ov-donut a.lg-name').last()),{...scope,country_key:'name:germany'});
  assert.deepEqual(await linkParams(page.locator('#ov-donut svg a').first()),await linkParams(bubble));
  await bubble.focus();
  assert.match(await page.locator('.map-tip').innerText(),/Germany/);
  await page.keyboard.press('Enter');
  const table=page.locator('#attackers-table');
  await table.locator('tbody').waitFor();
  assert.equal(attackerRead(f).get('country_key'),'code:DE');
  await page.locator('#attackers-basis').selectOption('observed');
  await page.locator('#attackers-status').selectOption('trapped');
  await table.locator('[data-sort="connections"]').click();
  await page.waitForFunction(()=>document.querySelector('#attackers-note').textContent.includes('sorted by cumulative connections'));
  const before=scopeQuery(page);
  await table.getByRole('link',{name:'192.0.2.2'}).click();
  await page.getByRole('button',{name:'Clear exact IP'}).waitFor();
  await table.locator('tbody').waitFor();
  const exact={...before,ip:'192.0.2.2'};
  assert.deepEqual(scopeQuery(page),exact);
  assert.equal(attackerRead(f).has('q'),false);
  for (const [key,value] of Object.entries(exact)) assert.equal(attackerRead(f).get(key),value,key);
  await table.getByRole('link',{name:'Fixture 1'}).click();
  await page.locator('#md-table tbody').waitFor();
  assert.deepEqual(scopeQuery(page),{window:scope.window,as_of:scope.as_of});
  assert.deepEqual(await linkParams(page.locator('#md-table a').first()),{...scope,machines:'1',ip:exact.ip,page:'1'});
  await page.goBack();
  await table.locator('tbody').waitFor();
  assert.deepEqual(scopeQuery(page),exact);
  assert.equal(attackerRead(f).get('ip'),exact.ip);
  await page.goBack();
  await page.getByRole('button',{name:'Clear exact IP'}).waitFor({state:'detached'});
  assert.deepEqual(scopeQuery(page),before);
  await f.clean();
});

test('investigation: latest and active cards, stable row countries and machine links keep their scope', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1&window=30d');
  const summary=f.hold(u=>u.pathname==='/api/overview');
  const top=f.hold(u=>u.pathname==='/api/attackers');
  await f.start();
  await Promise.all([summary.seen.promise,top.seen.promise]);
  const ip='2001:db8::1';
  await f.respond(summary,{body:{...healthSummary(1),trapped_now:1,from:'2026-11-08T00:00:00Z',to:'2026-12-08T00:00:00Z',
    latest_attacker:{ip,at:checkedAt,country:'Germany',country_key:'code:DE'}}});
  const row=pageData(ip).rows[0];
  await f.respond(top,{body:pageData(ip,{rows:[{...row,country:'Deutschland',country_code:'DE',country_key:'code:DE'},
    {...row,ip:'192.0.2.1',country:'A & B',country_key:'name:a & b'}]})});
  const {page}=f;
  const scope={machines:'1',window:'30d'};
  const stats=page.locator('#ov-stats');
  assert.equal(await stats.getByRole('link',{name:/Recently active IPs/i}).count(),1);
  assert.deepEqual(await linkParams(stats.getByRole('link',{name:/Recently active IPs/i})),{...scope,status:'trapped'});
  assert.deepEqual(await linkParams(stats.getByRole('link',{name:ip})),{...scope,ip});
  assert.deepEqual(await linkParams(stats.getByRole('link',{name:'Germany'})),{...scope,country_key:'code:DE'});
  assert.match(await stats.innerText(),/outside selected range/);
  assert.equal(await page.locator('#ov-legend').getByRole('link',{name:'Fixture 1'}).getAttribute('href'),'#/machines/1?window=30d');
  const rows=page.locator('#ov-top-table');
  assert.equal((await linkParams(rows.locator('a.ctry'))).country_key,'code:DE');
  assert.equal((await linkParams(rows.getByRole('link',{name:/A & B/}))).country_key,'name:a & b');
  assert.equal((await linkParams(rows.getByRole('link',{name:ip}))).ip,ip);
  await rows.getByRole('link',{name:'Fixture 1'}).first().click();
  await page.locator('#md-health').getByRole('link',{name:/Recently active IPs/i}).click();
  await page.locator('#attackers-table tbody').waitFor();
  assert.equal(await page.locator('#attackers-status').inputValue(),'trapped');
  assert.equal(attackerRead(f).get('machines'),'1');
  assert.equal(attackerRead(f).get('window'),'30d');
  assert.equal(scopeQuery(page).as_of,undefined);
  await f.clean();
});

test('investigation: copy the IP and investigation link, restore it, clear it or replace it with a prefix', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=1&window=7d&q=192&country_key=code%3ADE&sort=connections&order=asc&page=2',{total:100});
  const {page}=f;
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text;}}}));
  await f.start();
  const table=page.locator('#attackers-table');
  await table.locator('tbody').waitFor();
  const ip='192.0.2.2';
  const copy=table.getByRole('button',{name:/Copy IP/});
  assert.equal(await copy.count(),1);
  await copy.press('Enter');
  assert.equal(await page.evaluate(()=>window.copied),ip);
  const before=scopeQuery(page);
  await table.getByRole('link',{name:ip}).click();
  const clear=page.getByRole('button',{name:'Clear exact IP'});
  await clear.waitFor();
  const {q,...filters}=before;
  const exact={...filters,ip,page:'1'};
  assert.deepEqual(scopeQuery(page),exact);
  await page.getByRole('button',{name:'Copy investigation link'}).click();
  const copied=await page.evaluate(()=>window.copied);
  assert.equal(copied,page.url());
  await page.goBack();
  await clear.waitFor({state:'detached'});
  assert.deepEqual(scopeQuery(page),before);
  await page.goto('about:blank');
  await page.goto(copied);
  await clear.waitFor();
  await table.locator('tbody').waitFor();
  assert.deepEqual(scopeQuery(page),exact);
  assert.equal(attackerRead(f).get('ip'),ip);
  await page.locator('[data-window="30d"]').click();
  await page.locator('#attackers-row-state').waitFor({state:'hidden'});
  assert.equal(attackerRead(f).get('ip'),ip);
  await clear.click();
  await page.locator('#attackers-row-state').waitFor({state:'hidden'});
  assert.equal(attackerRead(f).has('ip'),false);
  await page.goto(copied);
  await clear.waitFor();
  await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).searchParams.get('q')==='192.0.2'),
    page.locator('#attackers-q').fill('192.0.2'),
  ]);
  assert.equal(attackerRead(f).has('ip'),false);
  assert.equal(scopeQuery(page).ip,undefined);
  await f.clean();
});

test('investigation: failed clipboard writes offer a manual copy and stale rows keep their original links', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?window=7d&machines=1',{viewport:{width:360,height:800},theme:'light'});
  const {page}=f;
  const ip='2001:db8:1234:5678:abcd:ef01:2345:6789';
  const rows=f.hold(u=>u.pathname==='/api/attackers');
  await page.addInitScript(()=>Object.defineProperty(navigator,'clipboard',{value:{writeText:async()=>{throw new Error('denied');}}}));
  await f.start();
  await rows.seen.promise;
  await f.respond(rows,{body:pageData(ip)});
  const table=page.locator('#attackers-table');
  const address=table.getByRole('link',{name:ip});
  assert.ok(await address.evaluate(el=>el.offsetHeight<=3.1*parseFloat(getComputedStyle(el).lineHeight)));
  assert.ok(await table.getByRole('button',{name:/Copy IP/}).evaluate(el=>el.getBoundingClientRect().right<=el.closest('.table-wrap').getBoundingClientRect().right));
  for (const [button,want] of [[table.getByRole('button',{name:/Copy IP/}),ip],[page.getByRole('button',{name:'Copy investigation link'}),page.url()]]) {
    const dialog=page.waitForEvent('dialog');
    const click=button.click();
    const prompt=await dialog;
    assert.equal(prompt.defaultValue(),want);
    await prompt.dismiss();
    await click;
  }
  assert.equal(await page.locator('.toast.success').count(),0);
  const failure=f.hold(u=>u.pathname==='/api/attackers');
  await page.locator('[data-window="90d"]').click();
  await failure.seen.promise;
  await f.respond(failure,{status:503,body:{error:'Temporarily unavailable'}});
  assert.equal((await linkParams(address)).window,'7d');
  await address.click();
  await page.getByRole('button',{name:'Clear exact IP'}).waitFor();
  assert.equal(scopeQuery(page).window,'7d');
  assert.equal(scopeQuery(page).ip,ip);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await f.clean();
});

test('investigation: an empty exact address never requests the whole list and missing counts keep the country clearable', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=1&ip=&country_key=code%3ADE');
  const counts=f.hold(u=>u.pathname==='/api/attackers/countries');
  await f.start();
  await counts.seen.promise;
  await f.respond(counts,{status:503,body:{error:'No counts'}});
  const {page}=f;
  assert.match(await page.locator('#attackers-row-state').innerText(),/Missing exact IP/);
  assert.equal(f.requests.some(u=>u.pathname==='/api/attackers'),false);
  assert.equal(await page.locator('#attackers-country').inputValue(),'code:DE');
  await page.getByRole('button',{name:'Clear exact IP'}).click();
  await page.locator('#attackers-table tbody').waitFor();
  assert.equal(attackerRead(f).get('country_key'),'code:DE');
  await page.locator('#attackers-country').selectOption('');
  await page.locator('#attackers-row-state').waitFor({state:'hidden'});
  assert.equal(attackerRead(f).has('country_key'),false);
  await f.clean();
});

test('investigation: keyboard focus follows the same country and machine row on refresh', {timeout:20000}, async t=>{
  const f=await fixture(t);
  const countries=f.hold(u=>u.pathname==='/api/geo/countries');
  const de={country:'Germany',country_code:'DE',country_key:'code:DE',connections:5};
  const tail=Array.from({length:8},(_,i)=>({country:'Country '+i,country_key:'name:country '+i,connections:1}));
  await f.start();
  await countries.seen.promise;
  await f.respond(countries,{body:[de,...tail]});
  const {page}=f;
  assert.equal(await page.locator('#ov-donut a.lg-name').count(),8);
  assert.equal(await page.locator('#ov-donut .lg-name').last().innerText(),'Other');
  const refresh=()=>page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  const next=f.hold(u=>u.pathname==='/api/geo/countries');
  const rows=f.hold(u=>u.pathname==='/api/attackers');
  await page.locator('#ov-donut a.lg-name').first().focus();
  await refresh();
  await Promise.all([next.seen.promise,rows.seen.promise]);
  await f.respond(next,{body:[de]});
  assert.equal(await page.evaluate(()=>document.activeElement.matches('a.lg-name')),true);
  const list=pageData(undefined,{rows:[pageData('192.0.2.1').rows[0],pageData('192.0.2.2').rows[0]]});
  await f.respond(rows,{body:list});
  const row=page.locator('#ov-top-table').getByRole('link',{name:'Fixture 1'}).first();
  await row.focus();
  const fromFleet=f.hold(u=>u.pathname==='/api/attackers');
  await refresh();
  await fromFleet.seen.promise;
  await f.respond(fromFleet,{body:{...list,rows:[...list.rows].reverse()}});
  assert.match(await page.evaluate(()=>document.activeElement.closest('tr').innerText),/192\.0\.2\.1/);
  await f.clean();
});

test('scope: Attackers range changes preserve filters, cancel old reads and restore history and copied links', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=2&window=7d&q=192&country_key=code%3ADE&status=trapped&basis=observed&sort=connections&order=asc&page=2',{disabled:true,total:150});
  await f.start();
  const bar=f.page.locator('#scope-bar');
  await bar.waitFor({timeout:2500});
  await f.page.locator('#attackers-table tbody').waitFor();
  const initial=scopeQuery(f.page);
  assert.match(await bar.innerText(),/Fixture 2/i);
  assert.match(await bar.innerText(),/disabled history/i);
  const old=f.hold(u=>u.pathname==='/api/attackers');
  const countries=f.hold(u=>u.pathname==='/api/attackers/countries');
  await bar.locator('[data-window="30d"]').click();
  await Promise.all([old.seen.promise,countries.seen.promise]);
  await bar.locator('[data-window="90d"]').click();
  await f.page.locator('#attackers-row-state').waitFor({state:'hidden'});
  await f.page.locator('#attackers-country-state').waitFor({state:'hidden'});
  const expected={...initial,window:'90d',page:'1'};
  assert.deepEqual(scopeQuery(f.page),expected);
  const reads=f.requests.filter(u=>u.searchParams.get('window')==='90d');
  assert.deepEqual(reads.map(u=>u.pathname).sort(),['/api/attackers','/api/attackers/countries']);
  for (const key of ['machines','basis','as_of']) assert.equal(reads[0].searchParams.get(key),reads[1].searchParams.get(key));
  for (const [key,value] of Object.entries(expected)) assert.equal(reads.find(u=>u.pathname==='/api/attackers').searchParams.get(key),value,key);
  await f.respond(old,{body:pageData('192.0.2.99')});
  await f.respond(countries,{body:[{country:'Old',country_key:'name:old',count:1}]});
  assert.doesNotMatch(await f.page.locator('#attackers-table').innerText(),/192\.0\.2\.99/);
  assert.doesNotMatch(await f.page.locator('#attackers-chips').innerText(),/Old/);
  assert.equal(await f.page.evaluate(()=>document.activeElement.dataset.window),'90d');
  const copied=f.page.url();
  await f.page.goBack();
  await bar.locator('[data-window="30d"][aria-pressed="true"]').waitFor();
  assert.deepEqual(scopeQuery(f.page),{...expected,window:'30d'});
  await f.page.goBack();
  await bar.locator('[data-window="7d"][aria-pressed="true"]').waitFor();
  await f.page.locator('#attackers-table tbody').waitFor();
  assert.deepEqual(scopeQuery(f.page),initial);
  await f.page.goForward();
  await bar.locator('[data-window="30d"][aria-pressed="true"]').waitFor();
  await f.page.goto(copied);
  await f.page.reload();
  await f.page.locator('#attackers-table tbody').waitFor();
  assert.deepEqual(scopeQuery(f.page),expected);
  assert.equal(await f.page.locator('#attackers-q').inputValue(),'192');
  assert.equal(await f.page.locator('.mcard-check:checked').inputValue(),'2');
  await f.clean();
});

test('scope: frozen preset and machine port survive refresh, copied links and View all', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1?port=22&window=7d',{portRows});
  await f.page.clock.setFixedTime(new Date(checkedAt));
  await f.start();
  const bar=f.page.locator('#scope-bar');
  await bar.waitFor({timeout:2500});
  await f.page.locator('#md-chart svg').waitFor();
  await f.page.locator('#md-table tbody').waitFor();
  assert.match(await bar.innerText(),/moving.*UTC/is);
  assert.equal(scopeQuery(f.page).as_of,undefined);
  const refresh=bar.getByRole('button',{name:'Refresh now'});
  await f.page.clock.setFixedTime(new Date('2026-11-07T00:02:00Z'));
  await bar.getByRole('button',{name:'Freeze range'}).click();
  await f.page.locator('#md-attackers-state').waitFor({state:'hidden'});
  assert.match(await bar.innerText(),/frozen.*2026-10-31.*2026-11-07.*UTC/is);
  const frozen={port:'22',window:'7d',as_of:checkedAt.replace('Z','.000Z')};
  assert.deepEqual(scopeQuery(f.page),frozen);
  const before=f.requests.length;
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  await refresh.click();
  await chart.seen.promise;
  await refresh.click();
  await f.respond(chart,{body:{series:[]}});
  await refresh.waitFor();
  await f.page.waitForFunction(()=>document.querySelector('#scope-refresh').getAttribute('aria-busy')!=='true');
  const calls=f.requests.slice(before);
  assert.equal(calls.filter(isIdentity).length,1);
  assert.equal(calls.filter(isActivity).length,1);
  assert.deepEqual(calls.filter(u=>!isActivity(u)).map(u=>u.pathname).sort(),['/api/attackers','/api/machines','/api/ports','/api/timeseries']);
  assert.ok(calls.filter(u=>u.pathname!=='/api/machines').every(u=>u.searchParams.get('as_of')===frozen.as_of&&u.searchParams.get('window')==='7d'));
  await f.page.locator('#md-port').selectOption('2222');
  await f.page.locator('#md-port-totals').getByText('70',{exact:true}).waitFor();
  assert.deepEqual(scopeQuery(f.page),{...frozen,port:'2222'});
  await f.page.reload();
  await f.page.locator('#md-table tbody').waitFor();
  assert.match(await bar.innerText(),/frozen/i);
  await f.page.locator('#md-view-all').click();
  await f.page.locator('#attackers-table tbody').waitFor();
  assert.equal(scopeQuery(f.page).machines,'1');
  assert.equal(scopeQuery(f.page).as_of,frozen.as_of);
  assert.equal(scopeQuery(f.page).window,'7d');
  await bar.getByRole('button',{name:'Use moving range'}).click();
  await f.page.locator('#attackers-row-state').waitFor({state:'hidden'});
  assert.equal(scopeQuery(f.page).as_of,undefined);
  assert.notEqual(f.requests.filter(u=>u.pathname==='/api/attackers').at(-1).searchParams.get('as_of'),frozen.as_of);
  await f.clean();
});

test('scope: a late machine list can remove the last selected machine during a scope change', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=1,2&window=30d&q=192');
  await f.start();
  await f.page.locator('#attackers-table tbody').waitFor();
  const list=f.hold(u=>u.pathname==='/api/machines');
  await f.page.locator('#scope-refresh').click();
  await list.seen.promise;
  const old=f.hold(u=>u.pathname==='/api/attackers'&&u.searchParams.get('machines')==='2');
  await f.page.locator('.mcard-check[value="1"]').uncheck();
  await old.seen.promise;
  await f.respond(list,{body:[machine(1)]});
  await f.page.locator('#scope-empty').waitFor({timeout:2000});
  await f.respond(old,{body:pageData('192.0.2.99')});
  assert.equal(scopeQuery(f.page).machines,'0');
  assert.equal(await f.page.locator('#attackers-table').count(),0);
  assert.equal(await f.page.locator('.mcard-check:checked').count(),0);
  await f.page.locator('#scope-empty [data-all]').click();
  await f.page.locator('#attackers-table tbody').waitFor();
  assert.equal(scopeQuery(f.page).machines,'1');
  assert.equal(scopeQuery(f.page).q,'192');
  assert.equal(scopeQuery(f.page).window,'30d');
  await f.clean();
});

test('scope: leaving a frozen link with no selection clears the old cutoff and fixes invalid dates', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1&window=7d&as_of=2025-04-01T20:00:01Z');
  await f.page.clock.setFixedTime(new Date(checkedAt));
  await f.start();
  await f.page.locator('#ov-top-table').waitFor();
  assert.match(await f.page.locator('#scope-time').innerText(),/2025-03-25 20:01.*2025-04-01 20:01 UTC/);
  await f.page.locator('#side-none').click();
  await f.page.locator('#scope-empty').waitFor();
  await f.page.locator('#scope-freeze').click();
  await f.page.locator('#scope-freeze').click();
  assert.equal(scopeQuery(f.page).as_of,new Date(checkedAt).toISOString());
  await f.page.locator('#scope-empty [data-all]').click();
  await f.page.locator('#ov-top-table').waitFor();
  assert.equal(f.requests.filter(u=>u.pathname==='/api/overview').at(-1).searchParams.get('as_of'),scopeQuery(f.page).as_of);
  await f.page.evaluate(()=>{location.hash='#/attackers?machines=1&window=30d&as_of=2026-02-30T00:00:00Z';});
  await f.page.locator('#attackers-table tbody').waitFor();
  assert.equal(scopeQuery(f.page).as_of,undefined);
  assert.match(await f.page.locator('#scope-time').innerText(),/Moving 30d/);
  assert.match(await f.page.locator('#toasts').innerText(),/Invalid time range/);
  await f.clean();
});

test('scope: copied sidebar links and the detail machine switch keep frozen bounds separate from the fleet', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1&window=30d',{disabled:true,portRows});
  await f.page.clock.setFixedTime(new Date(checkedAt));
  await f.start();
  await f.page.locator('#ov-top-table tbody').waitFor();
  await f.page.locator('#scope-freeze').click();
  await f.page.locator('#ov-top-state').waitFor({state:'hidden'});
  const frozen=scopeQuery(f.page);
  assert.deepEqual(frozen,{window:'30d',machines:'1',as_of:new Date(checkedAt).toISOString()});
  const top=await f.page.locator('#ov-top').getByRole('link',{name:/View all/}).getAttribute('href');
  assert.deepEqual(await linkParams(f.page.locator('.mcard[data-machine="1"] .mcard-count')),{...frozen,status:'trapped'});
  assert.deepEqual(Object.fromEntries(new URLSearchParams(top.split('?')[1])),frozen);
  const link=f.page.locator('.mcard[data-machine="2"] .mcard-link');
  const detail=await link.getAttribute('href');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(detail.split('?')[1])),{window:'30d',as_of:frozen.as_of});
  await link.click();
  await f.page.locator('#md-ports tbody').waitFor();
  assert.match(await f.page.locator('#scope-summary').innerText(),/Fixture 2.*disabled history/i);
  await f.page.locator('#md-port').selectOption('22');
  await f.page.locator('#md-port-totals').getByText('30s',{exact:true}).waitFor();
  await f.page.locator('#scope-machine').selectOption('1');
  await f.page.getByRole('heading',{name:'Fixture 1'}).waitFor();
  await f.page.locator('#md-chart svg').waitFor();
  assert.equal(await f.page.locator('#scope-machine').inputValue(),'1');
  assert.deepEqual(scopeQuery(f.page),{window:'30d',as_of:frozen.as_of,port:'22'});
  assert.equal(await f.page.locator('.mcard-check:checked').inputValue(),'1');
  const chart=f.requests.filter(u=>u.pathname==='/api/timeseries').at(-1).searchParams;
  assert.equal(chart.get('machines'),'1');
  assert.equal(chart.get('as_of'),frozen.as_of);
  assert.equal(chart.get('port'),'22');
  await f.page.goBack();
  await f.page.getByRole('heading',{name:'Fixture 2'}).waitFor();
  assert.equal(await f.page.locator('#md-port').inputValue(),'22');
  await f.page.goBack();
  await f.page.locator('#ov-top-table tbody').waitFor();
  assert.deepEqual(scopeQuery(f.page),frozen);
  await f.clean();
});

for (const machineView of [false,true]) test(`ranking: ${machineView?'machine':'overview'} requests recent rows before limiting, retaining scope and previous results on failure`, {timeout:20000}, async t=>{
  const route=machineView?'machines/1?port=22':'overview?machines=1,2';
  const f=await fixture(t,'#/'+route+'&window=7d&as_of='+checkedAt,{portRows});
  const {page}=f;
  const hold=()=>f.hold(u=>u.pathname==='/api/attackers');
  await f.start();
  const table=page.locator(machineView?'#md-table':'#ov-top-table');
  const view=page.locator(machineView?'#md-view-all':'#ov-top a').filter({hasText:/View all/});
  await table.locator('tbody').waitFor();
  const recent=page.getByRole('button',{name:'Most recent measured activity'});
  const cumulative=page.getByRole('button',{name:'Cumulative connection time',exact:true});
  assert.equal(await recent.count(),1);
  assert.equal(await cumulative.getAttribute('aria-pressed'),'true');
  const initial=attackerRead(f);
  assert.equal(initial.get('sort'),'trapped_seconds');
  const start=f.requests.length;
  const bad=hold();
  await recent.press('Enter');await bad.seen.promise;
  const scope={machines:machineView?'1':'1,2',window:'7d',as_of:new Date(checkedAt).toISOString()};
  const params={...scope,sort:'last_activity',order:'desc'};
  assert.deepEqual(Object.fromEntries(attackerRead(f)),{...params,page:'1',...(machineView?{per_page:'25'}:{per_page:'5',counts:'0'})});
  await f.respond(bad,{status:503,body:{error:'unavailable'}});
  assert.deepEqual(await linkParams(view),scope);
  const state=page.locator(machineView?'#md-attackers-state':'#ov-top-state');
  assert.match(await state.innerText(),/last successful data.*cumulative connection time/i);
  const retry=hold();
  await state.getByRole('button').click();await retry.seen.promise;
  const ip='2001:db8::9';
  const row={...pageData(ip).rows[0],trapped_seconds:1,last_measured_activity_at:'2026-11-06T23:59:00Z'};
  await f.respond(retry,{body:pageData(ip,{rows:[row]})});
  assert.deepEqual(await linkParams(view),params);
  assert.deepEqual(await linkParams(table.getByRole('link',{name:ip})),{...params,ip,page:'1'});
  assert.match(await table.innerText(),/Last measured activity/i);
  assert.match(await table.innerText(),/Connection time \(cumulative\)/i);
  if (machineView) await page.getByText('How to read cumulative totals').click();
  assert.match(await page.locator(machineView?'#md-ranking-note + .metric-help':'#ov-top-note').innerText(),/Per-IP counts for the selected period are unavailable/i);
  assert.equal(scopeQuery(page).sort,'last_activity');
  const old=hold();await cumulative.click();await old.seen.promise;
  const newest=hold();await recent.click();await newest.seen.promise;
  await f.respond(newest,{body:pageData(ip,{rows:[row]})});
  await f.respond(old,{body:pageData()});
  assert.equal(await table.getByRole('link',{name:ip}).count(),1);
  assert.equal(await recent.getAttribute('aria-pressed'),'true');
  assert.deepEqual(f.requests.slice(start).map(u=>u.pathname),Array(4).fill('/api/attackers'));
  await view.click();
  await page.locator('#attackers-table tbody').waitFor();
  assert.equal(attackerRead(f).get('sort'),'last_activity');
  assert.equal(attackerRead(f).has('counts'),false);
  await page.goBack();
  await table.locator('tbody').waitFor();
  assert.equal(await recent.getAttribute('aria-pressed'),'true');
  await f.clean();
});

test('ranking: mobile shortcuts preserve observation filters and reset direction and pagination', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/attackers?machines=1&window=7d&basis=observed&sort=connections&order=asc&page=2&q=192&country_key=code%3ADE',{theme:'light',viewport:{width:360,height:820},total:100});
  const {page}=f;
  await f.start();await page.locator('#attackers-table tbody').waitFor();
  const recent=page.getByRole('button',{name:'Most recent measured activity'});
  assert.equal(await recent.count(),1);
  const initial=attackerRead(f);
  await recent.click();
  await page.waitForFunction(()=>document.querySelector('.attacker-sort select')?.value==='last_activity');
  assert.deepEqual(Object.fromEntries(attackerRead(f)),{...Object.fromEntries(initial),page:'1',sort:'last_activity',order:'desc'});
  assert.equal(scopeQuery(page).sort,'last_activity');
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.getByRole('button',{name:'Cumulative connection time',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.attacker-sort select')?.value==='trapped_seconds');
  assert.equal(attackerRead(f).get('sort'),'trapped_seconds');
  await page.locator('#attackers-status').selectOption('unknown');
  assert.ok(await recent.isDisabled());
  await f.clean();
});

function opensDay(opens, previous=false) {
  const to=previous ? series(0).from : checkedAt;
  const from=new Date(Date.parse(to)-86400000).toISOString();
  return {from,to,bucket_seconds:86400,series:opens.map((value,i)=>({
    machine_id:i+1,machine_name:'Fixture '+(i+1),
    points:[{t:from,to,opens:value,trapped_seconds:0,bytes_sent:0,available:true,coverage:'complete',observed_seconds:86400}],
  }))};
}

test('chart budget: a narrow combined plot keeps all machines, exact readings and a scoped drilldown', {timeout:15000}, async t=>{
  const f=await fixture(t,'#/overview?window=24h&as_of='+checkedAt,{viewport:{width:360,height:820}});
  const {page}=f;
  const rows=Array.from({length:17},(_,i)=>machine(i+1));
  const ids=rows.map(row=>row.id);
  const machines=f.hold(isIdentity);
  const activity=f.hold(isActivity);
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  const summary=f.hold(u=>u.pathname==='/api/overview');
  await f.start();await machines.seen.promise;
  await f.respond(machines,{body:rows.map(identity)});
  await activity.seen.promise;await f.respond(activity,{body:rows});
  await chart.seen.promise;
  const params=f.requests.find(u=>u.requestId===chart.id).searchParams;
  assert.equal(params.get('machines'),ids.join(','));
  const width=Number(params.get('chart_width'));
  assert.ok(Number.isInteger(width) && width>0 && width<=360);
  await summary.seen.promise;await f.respond(summary,{body:healthSummary(ids.length)});
  const grouped=opensDay([0]);
  Object.assign(grouped.series[0],{machine_id:0,machine_name:'Selected machines'});
  Object.assign(grouped,{grouped:true,source_bucket_seconds:300,machine_count:ids.length,
    headline:headline({machine_ids:ids}).headline});
  await f.respond(chart,{body:grouped});
  const card=page.locator('#ov-chart-card');
  assert.match(await card.innerText(),/Combined total for 17 machines.*1-day display buckets/);
  assert.match(await card.locator('caption').textContent(),/Combined total for 17 machines/);
  assert.match(await card.getByRole('slider').getAttribute('aria-label'),/combined for 17 machines/);
  assert.equal(await card.locator('a[href*="machines/0"]').count(),0);
  assert.match(await page.locator('#ov-stats').innerText(),/2,?880.*2 opens\/min/is);
  const previous=f.hold(u=>u.pathname==='/api/timeseries');
  await page.getByRole('button',{name:'Compare previous period'}).click();
  await previous.seen.promise;
  const prior=f.requests.find(u=>u.requestId===previous.id).searchParams;
  assert.equal(prior.get('machines'),ids.join(','));
  assert.equal(prior.get('chart_width'),'1');
  const baseline=opensDay([0],true);
  Object.assign(baseline.series[0],{machine_id:0,machine_name:'Selected machines'});
  await f.respond(previous,{body:{...grouped,...baseline,headline:{...grouped.headline,opens:1440}}});
  assert.match(await page.locator('#ov-opens-comparison').innerText(),/\+1,?440 opens/);
  const before=f.requests.length;
  const select=card.getByLabel('Machine in this chart');
  assert.equal(await select.locator('option').count(),0);
  await card.getByText('View a machine',{exact:true}).click();
  await select.selectOption('17');
  assert.equal(await select.locator('option').count(),ids.length);
  assert.equal(await select.locator('option:checked').textContent(),'Fixture 17');
  assert.equal(f.requests.length,before);
  assert.ok(await card.evaluate(el=>el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth));
  const detail=f.hold(u=>u.pathname==='/api/timeseries');
  await card.getByRole('link',{name:'Open machine'}).click();
  await detail.seen.promise;
  const next=f.requests.find(u=>u.requestId===detail.id).searchParams;
  assert.deepEqual([next.get('machines'),next.get('window'),Date.parse(next.get('as_of'))],['17','24h',Date.parse(checkedAt)]);
  const machineChart=opensDay([0]);
  Object.assign(machineChart.series[0],{machine_id:17,machine_name:'Fixture 17'});
  await f.respond(detail,{body:machineChart});
  await f.clean();
});

test('chart budget: machine totals use exact port readings and refuse a different port or unavailable history', {timeout:15000}, async t=>{
  const f=await fixture(t,'#/machines/1?port=22&window=24h&as_of='+checkedAt,{portRows});
  const hold=()=>f.hold(u=>u.pathname==='/api/timeseries');
  const chart=hold();
  await f.start();await chart.seen.promise;
  const width=Number(f.requests.find(u=>u.requestId===chart.id).searchParams.get('chart_width'));
  assert.equal(width,await f.page.locator('#md-chart').evaluate(el=>el.clientWidth));
  const data={...opensDay([0]),machine_count:1,port:'22',source_bucket_seconds:300,
    headline:headline({machine_ids:[1]}).headline};
  await f.respond(chart,{body:data});
  const totals=f.page.locator('#md-port-totals');
  assert.match(await totals.innerText(),/2,?880.*2 opens\/min.*1m 30s.*1\.0 KB/is);
  const wrong=hold();
  await f.page.locator('#md-port').selectOption('2222');
  await wrong.seen.promise;await f.respond(wrong,{body:data});
  const state=f.page.locator('#md-chart-state');
  assert.match(await state.innerText(),/do not match/i);
  const retry=hold();
  await state.getByRole('button').click();
  await retry.seen.promise;
  data.series[0].points[0].available=false;
  await f.respond(retry,{body:{...data,port:'2222'}});
  assert.deepEqual(await totals.locator('.stat-value').allTextContents(),Array(3).fill('Unavailable'));
  assert.doesNotMatch(await totals.innerText(),/opens\/min|Compare previous period/i);
  await f.clean();
});

test('comparison: fleet rate uses one elapsed day and requests the adjacent period only on demand', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1,2&window=24h&as_of='+checkedAt,{viewport:{width:360,height:820}});
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  await f.start();await chart.seen.promise;
  const now=opensDay([720,2160]);
  await f.respond(chart,{body:now});
  const panel=f.page.locator('#ov-opens-comparison');
  const compare=panel.getByRole('button',{name:/Compare previous period/i});
  await compare.waitFor({timeout:3000});
  assert.match(await panel.innerText(),/\b2 opens\/min/i);
  assert.equal(f.requests.filter(u=>u.pathname==='/api/timeseries').length,1);
  const before=f.requests.length;
  const prior=f.hold(u=>u.pathname==='/api/timeseries');
  await compare.press('Enter');await prior.seen.promise;
  const requests=f.requests.slice(before);
  assert.deepEqual(requests.map(u=>u.pathname),['/api/timeseries']);
  const params=requests[0].searchParams;
  assert.deepEqual([params.get('machines'),params.get('window'),params.has('port')],['1,2','24h',false]);
  assert.equal(Date.parse(params.get('as_of')),Date.parse(now.from));
  await f.respond(prior,{body:opensDay([0,0],true)});
  const text=await panel.innerText();
  assert.match(text,/zero baseline/i);
  assert.match(text,/\+2,?880 opens/i);
  assert.doesNotMatch(text,/NaN|Infinity|%/);
  assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth && document.documentElement.scrollWidth<=innerWidth));
  await f.clean();
});

test('comparison: machine port changes discard delayed comparisons and reject incomplete prior coverage', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/machines/1?port=22&window=24h&as_of='+checkedAt,{portRows});
  const hold=()=>f.hold(u=>u.pathname==='/api/timeseries');
  const chart=hold();
  await f.start();await chart.seen.promise;
  await f.respond(chart,{body:opensDay([1440])});
  await f.page.locator('#md-ports tbody').waitFor();
  const panel=f.page.locator('#md-opens-comparison');
  const compare=panel.getByRole('button',{name:/Compare previous period/i});
  await compare.waitFor({timeout:3000});
  const requestPrevious=async port=>{
    const request=hold();
    await compare.click();await request.seen.promise;
    const params=f.requests.find(u=>u.requestId===request.id).searchParams;
    assert.deepEqual([params.get('machines'),params.get('port'),params.get('window')],['1',port,'24h']);
    assert.equal(Date.parse(params.get('as_of')),Date.parse(series(0).from));
    return request;
  };
  const old=await requestPrevious('22');
  const next=hold();
  await f.page.locator('#md-port').selectOption('2222');await next.seen.promise;
  await f.respond(next,{body:opensDay([4320])});
  assert.match(await panel.innerText(),/\b3 opens\/min/i);
  const current=await requestPrevious('2222');
  const gap=opensDay([0],true);
  gap.series[0].points[0].coverage='incomplete';
  await f.respond(current,{body:gap});
  const warning=await panel.innerText();
  assert.match(warning,/incomplete/i);
  assert.doesNotMatch(warning,/zero baseline|\+4,?320|%/i);
  await f.respond(old,{body:opensDay([0],true)});
  assert.equal(await panel.innerText(),warning);
  await f.clean();
});

test('comparison: incomplete current observations suppress estimates, and retry uses the same rounded bounds', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1,2&window=24h&as_of=2026-11-06T23:59:37Z');
  const seriesRead=()=>f.hold(u=>u.pathname==='/api/timeseries');
  const initial=seriesRead();
  await f.start();await initial.seen.promise;
  const gap=opensDay([0,0]);
  gap.series[1].points[0].coverage='unknown';
  await f.respond(initial,{body:gap});
  const panel=f.page.locator('#ov-opens-comparison');
  assert.match(await panel.innerText(),/incomplete/i);
  assert.doesNotMatch(await panel.innerText(),/opens\/min|Compare previous period/i);
  const next=seriesRead();
  await f.tick();await next.seen.promise;
  await f.respond(next,{body:opensDay([0,0])});
  const compare=panel.getByRole('button',{name:'Compare previous period'});
  await compare.waitFor({timeout:3000});
  assert.match(await panel.innerText(),/0 opens\/min/);
  const failed=seriesRead();
  await compare.click();await failed.seen.promise;
  await compare.press('Enter');
  await f.respond(failed,{status:503,body:{error:'failed'}});
  assert.match(await panel.innerText(),/unavailable/i);
  assert.equal(await f.page.locator('#ov-summary-state').isVisible(),false);
  const retry=seriesRead();
  await compare.click();await retry.seen.promise;
  await f.respond(retry,{body:opensDay([15,5],true)});
  const prior=f.requests.filter(u=>u.pathname==='/api/timeseries').slice(2);
  assert.equal(prior.length,2);
  assert.ok(prior.every(u=>Date.parse(u.searchParams.get('as_of'))===Date.parse(gap.from)));
  assert.match(await panel.innerText(),/−20 opens.*previous 24h.*20 opens/i);
  assert.doesNotMatch(await panel.innerText(),/zero baseline|%/i);
  await f.clean();
});

test('compact overview: top rows render immediately and reuse exact summary counts even if the chart fails', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1,2&window=7d&as_of='+checkedAt);
  const {page}=f;
  const summary=f.hold(u=>u.pathname==='/api/overview');
  const chart=f.hold(u=>u.pathname==='/api/timeseries');
  const top=f.hold(u=>u.pathname==='/api/attackers');
  await f.start();
  await Promise.all([summary.seen.promise,chart.seen.promise,top.seen.promise]);
  const scope={machines:'1,2',window:'7d',as_of:new Date(checkedAt).toISOString()};
  const summaryRead=f.requests.find(u=>u.requestId===summary.id);
  assert.deepEqual(Object.fromEntries(summaryRead.searchParams),{...scope,compact:'1',headline:'1'});
  assert.deepEqual(Object.fromEntries(attackerRead(f)),{...scope,sort:'trapped_seconds',order:'desc',page:'1',per_page:'5',counts:'0'});
  const rows=Array.from({length:5},(_,i)=>pageData('192.0.2.'+(i+1)).rows[0]);
  await f.respond(top,{body:{rows}});
  const view=page.locator('#ov-view-all');
  const note=page.locator('#ov-top-note');
  assert.equal(await page.locator('#ov-top-table tbody tr').count(),5);
  assert.equal(await view.innerText(),'View all rows');
  assert.deepEqual(await linkParams(view),scope);
  assert.doesNotMatch(await note.innerText(),/distinct|matching|undefined/);
  await view.focus();
  await f.respond(chart,{status:503,body:{error:'Chart unavailable'}});
  await f.respond(summary,{body:{...healthSummary(2),unique_attackers:8,countries:1,
    geography:{rows:11,country_ips:4,country_rows:5,coordinate_ips:0,coordinate_rows:0}}});
  assert.equal(await view.innerText(),'View all 11 rows');
  assert.match(await note.innerText(),/8 distinct IPs across 11 matching machine\/IP rows/);
  assert.ok(await view.evaluate(el=>el===document.activeElement));
  assert.equal(f.requests.filter(u=>u.pathname==='/api/attackers').length,1);
  await f.clean();
});

test('compact overview: summary counts stay with their own top rows through refresh, range change and retry', {timeout:20000}, async t=>{
  const f=await fixture(t,'#/overview?machines=1,2&window=24h&as_of='+checkedAt);
  const {page}=f;
  const holdSummary=()=>f.hold(u=>u.pathname==='/api/overview');
  const holdTop=()=>f.hold(u=>u.pathname==='/api/attackers');
  const data=ips=>({...healthSummary(2),unique_attackers:ips,
    geography:{rows:ips+2,country_ips:0,country_rows:0,coordinate_ips:0,coordinate_rows:0}});
  const first=holdSummary();
  const top=holdTop();
  await f.start();await Promise.all([first.seen.promise,top.seen.promise]);
  await f.respond(first,{body:data(10)});
  const rows=Array.from({length:5},(_,i)=>pageData('192.0.2.'+(i+1)).rows[0]);
  await f.respond(top,{body:{rows}});
  const view=page.locator('#ov-view-all');
  const note=page.locator('#ov-top-note');
  assert.equal(await view.innerText(),'View all 12 rows');
  const failed=holdSummary();
  const refreshed=holdTop();
  await f.tick();await Promise.all([failed.seen.promise,refreshed.seen.promise]);
  await f.respond(failed,{status:503,body:{error:'No summary'}});
  await f.respond(refreshed,{body:{rows}});
  assert.equal(await view.innerText(),'View all rows');
  assert.doesNotMatch(await note.innerText(),/10 distinct|12 matching/);
  const retry=holdSummary();
  await page.locator('#ov-summary-state button').click();await retry.seen.promise;
  await f.respond(retry,{body:data(20)});
  assert.equal(await view.innerText(),'View all 22 rows');
  assert.equal(f.requests.filter(u=>u.pathname==='/api/attackers').length,2);
  const next=holdSummary();
  const waiting=holdTop();
  await page.locator('#scope-range [data-window="7d"]').click();
  await Promise.all([next.seen.promise,waiting.seen.promise]);
  await f.respond(next,{body:data(30)});
  assert.equal((await linkParams(view)).window,'24h');
  assert.equal(await view.innerText(),'View all 22 rows');
  await f.respond(waiting,{body:{rows}});
  assert.equal((await linkParams(view)).window,'7d');
  assert.equal(await view.innerText(),'View all 32 rows');
  const sorted=holdTop();
  await page.getByRole('button',{name:'Most recent measured activity'}).click();
  await sorted.seen.promise;await f.respond(sorted,{body:{rows}});
  assert.match(await note.innerText(),/30 distinct IPs across 32 matching.*last measured activity/);
  // A scrape between the two independent reads can change the population.
  const changed=holdSummary();
  const later=holdTop();
  await f.tick();await Promise.all([changed.seen.promise,later.seen.promise]);
  await f.respond(changed,{body:data(1)});
  await f.respond(later,{body:{rows}});
  assert.equal(await view.innerText(),'View all rows');
  assert.doesNotMatch(await note.innerText(),/1 distinct|3 matching/);
  await f.clean();
});

test('machine detail: a saved port the API refuses fails only the chart and All ports recovers it',{timeout:20000},async t=>{
 const f=await fixture(t,'#/machines/1?port=022',{portRows});await f.start();
 await f.page.locator('#md-ports tbody').waitFor();await f.page.locator('#md-chart-state .panel-retry').waitFor();
 assert.match(await f.page.locator('#md-chart-state').innerText(),/port must be 1\.\.65535/);
 assert.match(await f.page.locator('#md-health').innerText(),/\S/);assert.equal(await f.page.locator('#md-table table').count(),1);
 const select=f.page.locator('#md-port');assert.deepEqual(await select.locator('option').allTextContents(),['All ports','22','2222','022']);
 await f.page.locator('#md-chart-state .panel-retry').click();await f.page.waitForFunction(()=>window.__responses.length>0);
 assert.equal(await f.page.locator('#md-ports tbody').count(),1);
 await select.selectOption('');await f.page.locator('#md-chart svg').waitFor();
 assert.equal(await f.page.evaluate(()=>location.hash),'#/machines/1?window=24h');
 assert.equal(await f.page.locator('#md-chart-state .panel-retry:visible').count(),0);
 await f.clean();
});

test('sidebar: reorder writes go one at a time, the last one wins, and a refresh keeps the pending order',{timeout:20000},async t=>{
 const f=await fixture(t,'#/machines');const sent=[];
 f.page.on('request',request=>{if(request.method()==='PUT'&&new URL(request.url()).pathname==='/api/machines/order')sent.push(request.postDataJSON().machine_ids);});
 await f.start();await f.page.locator('.mcard[data-machine="2"]').waitFor();
 const order=()=>f.page.locator('.mcard').evaluateAll(cards=>cards.map(card=>Number(card.dataset.machine)));
 const grip=f.page.locator('.mcard[data-machine="1"] .mcard-grip');
 const first=f.hold(u=>u.pathname==='/api/machines/order'&&u.method==='PUT');
 await grip.press('ArrowDown');await first.seen.promise;assert.deepEqual(await order(),[2,1]);
 // The server still holds the old order while the write is in flight.
 const list=f.hold(isIdentity);await f.tick();await list.seen.promise;await f.respond(list,{body:[machine(1),machine(2)].map(identity)});
 assert.deepEqual(await order(),[2,1],'a refresh must not undo a move that is still being saved');
 await f.page.locator('.mcard[data-machine="1"] .mcard-grip').press('ArrowUp');assert.deepEqual(await order(),[1,2]);
 await f.page.evaluate(()=>new Promise(r=>setTimeout(r,150)));
 assert.deepEqual(sent,[[2,1]],'the second write waits for the first');
 const second=f.hold(u=>u.pathname==='/api/machines/order'&&u.method==='PUT');
 await f.respond(first,{body:{}});await second.seen.promise;await f.respond(second,{body:{}});
 assert.deepEqual(sent,[[2,1],[1,2]]);assert.deepEqual(await order(),[1,2]);
 await f.clean();
});

test('modal: session loss closes it, and a late save does not close a newer dialog',{timeout:20000},async t=>{
 const f=await fixture(t,'#/machines');await f.start();await f.page.locator('#add-machine').click();
 const dialog=f.page.locator('#modal');
 await f.page.locator('#mf-name').fill('First');await f.page.locator('#mf-host').fill('192.0.2.8');
 const save=f.hold(u=>u.pathname==='/api/machines'&&u.method==='POST');
 await dialog.locator('button[type="submit"]').click();await save.seen.promise;
 await dialog.locator('[data-close]').click();await f.page.locator('#add-machine').click();
 await f.page.locator('#mf-name').fill('Second');
 await f.respond(save,{body:{...machine(3),name:'First'}});
 assert.equal(await dialog.evaluate(node=>node.open),true,'the newer dialog stays open');
 assert.equal(await f.page.locator('#mf-name').inputValue(),'Second');
 const list=f.hold(isIdentity);await f.tick();await list.seen.promise;await f.respond(list,{status:401,body:{error:'unauthorised'}});
 await f.page.locator('#login-form').waitFor();
 assert.equal(await dialog.evaluate(node=>node.open),false,'no dialog is left over the sign-in form');
 assert.equal(await dialog.locator('form').count(),0);
 await f.clean();
});
