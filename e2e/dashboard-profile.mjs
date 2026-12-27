// node e2e/dashboard-profile.mjs BEFORE_WEB AFTER_WEB [PAIRS=10] [--startup|--geography|--pagination] >browser.ndjson
// --pagination opens a numbered deep page, refreshes, goes next and previous,
// follows an exact IP link and uses browser Back to restore the numbered page.
// --startup compares two compact clients under slow sidebar and chart responses.
// --geography uses the same identity/headline API and populated geography on
// both clients. Only the new client receives simulated cached-read headers.
// It measures a cold load, an automatic refresh on visibility, then a warm
// Machines → Overview navigation. Session timing starts at decoded session JSON.
// Identical controlled transport timings. No SQL or real HTTP service. The separate
// Go measurements isolate those costs. All timestamps are milliseconds per action.
// "paint" estimates the first presentation opportunity using two animation frames.
// It does not measure pixels on a display. The top panel may be below the fold.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.UI_PLAYWRIGHT_MODULE || 'playwright');
const geography = process.argv.includes('--geography');
const pagination = process.argv.includes('--pagination');
const startup = pagination || geography || process.argv.includes('--startup');
const phases = pagination ? ['navigation','autoRefresh','next','prev','exact','back']
  : startup ? ['navigation','autoRefresh','route'] : ['navigation','refresh','ranking'];
const [before, after, pairs = '10'] = process.argv.slice(2).filter(arg=>!['--startup','--geography','--pagination'].includes(arg));
assert.ok(before && after && Number(pairs) >= 1);

const origin = 'http://127.0.0.1:17392';
const to = '2026-11-07T00:00:00.000Z';
const time = seconds => new Date(Date.parse(to) - 1000 * seconds).toISOString();
const from = time(86400*(pagination?90:1));
const activity = {
  evaluated_at:to, threshold_seconds:30, oldest_success_at:to, newest_success_at:to,
  failed_latest_scrapes:0, unobserved_machines:0, disabled_machines:0,
};
const machines = [1,2].map(id => ({
  id, name:'Fixture '+id, host:'192.0.2.'+id, port:2112, metrics_path:'/metrics',
  enabled:true, status:'ok', last_ok_at:to, trapped_now:0, consecutive_failures:0,
  activity:[], colour:'m'+id,
}));
const rows = ['192.0.2.1','2001:db8::1','192.0.2.2','192.0.2.1','2001:db8::2','192.0.2.4','2001:db8::3']
  .map((ip,i) => ({
    ip, machine_id:1+i%2, machine_name:machines[i%2].name,
    first_seen:from, last_seen:time(20), last_observed_at:time(20),
    last_measured_activity_at:time((7-i)*100), trapped_seconds:1000-i*100,
    connections:15-i, has_undated_history:i===2, first_observation_known:i!==2,
    status:'gave_up', country:'', country_code:'', location:'', isp:'',
  }));
const summary = {
  activity, from, to, unique_attackers:6, countries:0, machine_count:2,
  time_wasted_seconds:10000, bytes_sent:20000, trapped_now:0,
  geography:{ rows:7, country_ips:0, country_rows:0, coordinate_ips:0, coordinate_rows:0 },
  latest_attacker:{ip:rows[6].ip, at:rows[6].last_measured_activity_at},
};
const country = {country:'Germany',country_code:'DE',country_key:'code:DE'};
if (geography) {
  Object.assign(rows[1],country);
  summary.countries=1;
  summary.geography={rows:7,country_ips:1,country_rows:1,coordinate_ips:1,coordinate_rows:1};
}
const timeseries = {
  from, to, bucket_seconds:300,
  series:machines.map(m => ({
    machine_id:m.id, machine_name:m.name,
    points:Array.from({length:288}, (_,i) => {
      const missing = i===37 && m.id===2;
      return {
        t:time((288-i)*300), to:time((287-i)*300), partial:false,
        opens:missing?0:2, trapped_seconds:missing?0:10, bytes_sent:missing?0:15,
        coverage:missing?'unknown':'complete', observed_seconds:missing?0:300,
      };
    }),
  })),
};
const delays = { session:8, settings:8, machines:15, timeseries:20, overview:65, attackers:10, 'geo/points':10, 'geo/countries':10 };
if (startup) Object.assign(delays,{identity:15, machines:260, timeseries:200});
if (pagination) Object.assign(delays,{machines:15,'attackers/countries':10});
const identities = machines.map(({activity,trapped_now,activity_coverage,collection,...identity})=>identity);
const deepPage = 15001;
function attackerPage(page,exactIP) {
  // Each address ties on the primary sort across two machines. Materialize
  // just the requested slice, with the same body and delay for both clients.
  const start = ((exactIP?deepPage:page)-1)*50;
  const pageRows = Array.from({length:exactIP?2:50},(_,i)=>{
    const pair = (start+i)>>1;
    const ip = '2001:db8::'+(pair>>16).toString(16)+':'+(pair&65535).toString(16);
    if (exactIP) assert.equal(ip,exactIP);
    return {...rows[i%2],ip,trapped_seconds:500000-pair,connections:8,
      ...(pair%2?{...country,location:'Berlin',isp:'Fixture ISP'}:{})};
  });
  return {from,to,activity,page,per_page:50,rows:pageRows,total:exactIP?2:1000000,distinct_ips:exactIP?1:500000};
}
function reply(path, query, compact) {
  switch(path) {
    case 'session': return {username:'fixture',must_change_password:false};
    case 'settings': return {scrape_interval_seconds:300};
    case 'identity': return identities;
    case 'machines': return machines;
    case 'timeseries': return timeseries;
    case 'overview':
      assert.equal(query.get('compact'),compact?'1':null);
      if (startup && query.get('headline')==='1') {
        // Two 288-bucket series with one missing observation.
        return {...summary,headline:{machine_ids:[1,2],opens:1150,trapped_seconds:5750,bytes_sent:8625,
          incomplete:true,uncertain:false,comparable:false}};
      }
      return compact ? summary : {
        ...summary, attackers_trapped:9, attackers_trapped_delta:5,
        time_wasted_delta_seconds:5750, bytes_sent_delta:8625,
      };
    case 'attackers': {
      if (pagination) {
        assert.equal(query.has('counts'),false);
        assert.equal(query.get('per_page'),'50');
        assert.equal(query.get('sort'),'trapped_seconds');
        assert.equal(query.get('order'),'desc');
        return attackerPage(Number(query.get('page')),query.get('ip'));
      }
      assert.equal(query.get('counts'),compact?'0':null);
      assert.equal(query.get('per_page'),'5');
      const ranking = query.get('sort')==='last_activity' ? rows.toReversed() : rows;
      return {
        from,to,activity,page:1,per_page:5,rows:ranking.slice(0,5),
        ...(compact?{}:{total:7,distinct_ips:6}),
      };
    }
    case 'attackers/countries': return [{...country,count:250000}];
    case 'geo/points': case 'geo/countries':
      return geography ? [{...country,connections:rows[1].connections,attackers:1,
        ...(path==='geo/points'?{lat:50,lon:10}:{})}] : [];
    default: throw Error('Unexpected API request '+path);
  }
}

function instrument({startup,pagination}) {
  const now = () => Math.round(performance.now()*10)/10;
  const state = window.probe = {tasks:[], actions:[]};
  const begin = name => state.actions.push({name, start:name==='navigation'?0:now(), fetches:[], panels:{}});
  const current = () => state.actions.at(-1);
  const painted = fn => requestAnimationFrame(() => requestAnimationFrame(() => fn(now())));
  new PerformanceObserver(list => {
    for (const task of list.getEntries()) state.tasks.push({start:task.startTime,duration:task.duration});
  }).observe({entryTypes:['longtask']});
  begin('navigation');
  if (pagination) window.probeBack = () => { begin('back'); history.back(); };
  if (startup) document.addEventListener('visibilitychange',()=>{
    if (!document.hidden) begin('autoRefresh');
  },true);
  document.addEventListener('pointerdown', e => {
    if (pagination) {
      if (e.target.closest('[data-next]')) begin('next');
      if (e.target.closest('[data-prev]')) begin('prev');
      if (e.target.closest('.ip-actions a')) begin('exact');
    }
    if (startup && e.target.closest('[data-route="overview"]')) begin('route');
    const refresh = e.target.closest('#scope-refresh');
    if (refresh || e.target.closest('[data-ranking]')) begin(refresh?'refresh':'ranking');
  },true);
  document.addEventListener('click', () => {
    const action = current();
    if (action.name==='autoRefresh') return; // Ignore the intervening trip to Machines.
    action.click = now();
    painted(t => {action.clickFeedback=t;});
  },true);
  const fetch = window.fetch;
  window.fetch = async (input,init) => {
    const request = {path:input,start:now()};
    current().fetches.push(request);
    const response = await fetch(input,init);
    request.headers=now();
    request.bytes=Number(response.headers.get('content-length'));
    const json = response.json.bind(response);
    response.json = async () => {
      request.decodeStart=now();
      const payload=await json();
      request.decoded=now();
      return payload;
    };
    return response;
  };
  window.probePaint = (name,paint) => {
    const panel = current().panels[name] = {accepted:now()};
    paint();
    panel.commit=now();
    painted(t => {
      panel.paint=t;
      const selector={chart:'#ov-chart svg',summary:'#ov-stats .stat-value',top:'#ov-top-table tbody',rows:'#attackers-table tbody'};
      if (selector[name]) {
        const rect=document.querySelector(selector[name]).getBoundingClientRect();
        panel.inViewport=rect.bottom>0 && rect.top<innerHeight && rect.height>0;
      }
    });
  };
}
async function trial(browser, variant, pair) {
  const compact=startup || variant==='after';
  const root=variant==='after'?after:before;
  const errors=[];
  const context=await browser.newContext({viewport:{width:1280,height:800},locale:'en-US',timezoneId:'UTC',colorScheme:'dark',reducedMotion:'reduce',serviceWorkers:'block'});
  try {
    const page=await context.newPage();
    page.setDefaultTimeout(4000);
    page.on('pageerror',e=>errors.push(e.message));
    await page.clock.setFixedTime(new Date(to));
    await page.addInitScript(instrument,{startup,pagination});
    await context.route('**/*', async route => {
      try {
        const url=new URL(route.request().url());
        assert.equal(url.origin,origin);
        if (url.pathname.startsWith('/api/')) {
          const path=url.pathname.slice(5);
          if (!['session','settings','machines'].includes(path)) {
            assert.equal(url.searchParams.get('machines'),'1,2');
            assert.equal(url.searchParams.get('as_of'),to);
            if (pagination) assert.equal(url.searchParams.get('window'),'90d');
          }
          const endpoint=startup && path==='machines' && url.searchParams.get('view')==='identity'?'identity':path;
          if (startup && path==='overview') assert.equal(url.searchParams.get('headline'),geography || variant==='after'?'1':null);
          const body=JSON.stringify(reply(endpoint,url.searchParams,compact));
          const headers={'Content-Length':String(Buffer.byteLength(body))};
          if (geography && variant==='after' && path.startsWith('geo/')) {
            headers['X-Geo-Read-At']=time(1);
            headers['X-Geo-Cache']='hit';
          }
          await delay(delays[endpoint]);
          return await route.fulfill({body,contentType:'application/json',headers});
        }
        const name=url.pathname.slice(1)||'index.html';
        assert.match(name,/^[a-z-]+\.(html|js|css|png)$/);
        if (pagination && name==='attackers.js') {
          const source=await readFile(join(root,name),'utf8');
          const needle='paint(data, context);';
          assert.equal(source.split(needle).length,2);
          const body=source.replace(needle,"window.probePaint('rows',()=>paint(data, context));");
          return await route.fulfill({body,contentType:'text/javascript'});
        }
        if (name==='overview.js') {
          const source=await readFile(join(root,name),'utf8');
          // Mark only accepted payloads, after all generation checks, without
          // changing the on-disk sources or dispatching additional API calls.
          const needle='paint(data); state.success(data, scope);';
          assert.equal(source.split(needle).length,2);
          const mark="window.probePaint(state===summaryState?'summary':state===topState?'top':state===chartState?'chart':state===pointsState?'points':'countries',()=>paint(data)); state.success(data, scope);";
          return await route.fulfill({body:source.replace(needle,mark),contentType:'text/javascript'});
        }
        return await route.fulfill({path:join(root,name)});
      } catch(err) {
        errors.push(err.message);
        await route.abort();
      }
    });
    const snapshots=[];
    for (const action of phases) {
      if (action==='navigation') {
        const target=pagination?'attackers?page='+deepPage+'&machines=1,2&window=90d':'overview?machines=1,2&window=24h';
        await page.goto(origin+'/#/'+target+'&as_of='+to);
      }
      else if (action==='autoRefresh') await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
      else if (action==='back') await page.evaluate(()=>window.probeBack());
      else if (pagination) await page.locator(action==='exact'?'.ip-actions a':'[data-'+action+']').first().click();
      else if (action==='route') {
        await page.locator('[data-route="machines"]').click();
        await page.locator('#machines-card tbody').waitFor();
        await page.locator('[data-route="overview"]').click();
      }
      else await page.locator(action==='refresh'?'#scope-refresh':'[data-ranking="last_activity"]').click();
      await page.waitForFunction(({action,pagination})=>{
        const step=probe.actions.at(-1);
        const panels=pagination?['rows']:action==='ranking'?['top']:['top','summary','chart','points','countries'];
        return step.name===action && panels.every(key=>step.panels[key]?.paint>0) &&
          step.fetches.every(request=>request.decoded>0);
      },{action,pagination});
      if (pagination) {
        const query=new URLSearchParams(page.url().split('?')[1]);
        const number=action==='exact'?1:action==='next'?deepPage+1:deepPage;
        assert.equal(query.get('page'),String(number));
        assert.equal(query.get('ip'),action==='exact'?snapshots.at(-1).first:null);
        const expected=attackerPage(number,query.get('ip'));
        const keys=await page.locator('#attackers-table .ip-actions a').evaluateAll(links=>links.map(a=>a.dataset.focusKey));
        assert.deepEqual(keys,expected.rows.map(row=>'ip-'+row.machine_id+'-'+row.ip));
        const note=await page.locator('#attackers-note').textContent();
        assert.ok(note.includes(expected.total.toLocaleString('en-US')+' machine/IP rows'));
        assert.ok(note.includes(expected.distinct_ips.toLocaleString('en-US')+' distinct IP'));
        snapshots.push({number,note,first:expected.rows[0].ip,last:expected.rows.at(-1).ip,rows:keys.length});
        continue;
      }
      const snap=await page.evaluate(()=>{
        const content=selector=>document.querySelector(selector).textContent.replace(/\s+/g,' ').trim();
        return {
          stats:content('#ov-stats'),health:content('#ov-reporting'),coverage:content('#ov-geo-data'),
          rows:content('#ov-top-table'),link:content('#ov-view-all'),note:content('#ov-top-note'),
        };
      });
      assert.match(snap.link,/View all 7 rows/);
      assert.match(snap.note,/6 distinct IPs/);
      if (startup) {
        assert.match(snap.stats,/1,150/);
        assert.match(snap.stats,/incomplete coverage/);
      }
      if (geography) {
        assert.equal(await page.locator('#ov-map .map-bubble').isVisible(),true);
        assert.match(await page.locator('#ov-donut').innerText(),/Germany/);
        if (variant==='after') {
          const reads=await page.locator('#ov-geo-reads').innerText();
          for (const label of ['Map','Countries']) assert.ok(reads.includes(label+' read 2026-11-06 23:59:59 UTC (cached)'));
        }
      }
      snapshots.push(snap);
    }
    assert.deepEqual(errors,[]);
    const raw=await page.evaluate(()=>window.probe);
    const expected=pagination ? [6,4,1,1,2,2] : startup ? (geography || variant==='after'?[9,7,5]:[8,6,5]) : [8,6,1];
    assert.deepEqual(raw.actions.map(a=>a.fetches.length),expected);
    console.log(JSON.stringify({pair,variant,...raw}));
    return {snapshots,raw};
  } catch(err) {
    throw Error(variant+': '+err.message+'; '+errors.join(', '),{cause:err});
  } finally { await context.close(); }
}

const browser=await chromium.launch({headless:true});
try {
  console.log(JSON.stringify({browser:browser.version(),node:process.version,viewport:[1280,800],mode:'intercepted mock transport',phases,delays,cutoff:to,pairs:Number(pairs),...(geography?{geography:'one place, simulated hit after only'}:{})}));
  const samples={before:[],after:[]};
  for(let pair=1;pair<=Number(pairs);pair++){
    const runs={};
    for(const variant of pair%2?['before','after']:['after','before']){
      runs[variant]=await trial(browser,variant,pair);
      samples[variant].push(runs[variant].raw);
    }
    assert.deepEqual(runs.before.snapshots,runs.after.snapshots);
    if (pair===1) console.log(JSON.stringify({matchingSnapshots:runs.before.snapshots}));
  }
  const stats=values=>{
    values.sort((a,b)=>a-b);
    const p=q=>Number(values[Math.ceil(q*values.length)-1].toFixed(1));
    return {p50:p(.5),p95:p(.95)};
  };
  for(const [variant,runs] of Object.entries(samples)){
    const metrics={};
    for(const [i,phase] of phases.entries()){
      const steps=runs.map(r=>r.actions[i]);
      const times=f=>stats(steps.map(step=>f(step)-step.start));
      if (pagination) {
        const read=s=>s.fetches.find(f=>f.path.startsWith('api/attackers?'));
        assert.ok(steps.every(s=>s.panels.rows.inViewport));
        const m=metrics[phase]={
          fetchStart:times(s=>read(s).start),decoded:times(s=>read(s).decoded),
          accepted:times(s=>s.panels.rows.accepted),firstTablePaint:times(s=>s.panels.rows.paint),
          jsonBytes:steps[0].fetches.reduce((sum,item)=>sum+item.bytes,0),
        };
        if (['next','prev','exact'].includes(phase)) m.inputFeedback=times(s=>s.clickFeedback);
        continue;
      }
      const phaseStats=metrics[phase]={
        topPaint:times(s=>s.panels.top.paint),
        allPanelsPaint:times(s=>Math.max(...Object.values(s.panels).map(p=>p.paint))),
        jsonBytes:steps[0].fetches.reduce((sum,item)=>sum+item.bytes,0),
      };
      if (phase!=='ranking') {
        phaseStats.headlinePaint=times(s=>s.panels.summary.paint);
        if (geography) phaseStats.geographyPaint=times(s=>Math.max(s.panels.points.paint,s.panels.countries.paint));
        const first=s=>Math.min(...Object.values(s.panels).filter(p=>p.inViewport).map(p=>p.paint));
        phaseStats.firstVisibleReading=times(first);
        if (startup) {
          phaseStats.headlineBeforeChartData=steps.filter(s=>s.panels.summary.paint<s.fetches.find(f=>f.path.startsWith('api/timeseries?')).decoded).length;
        }
        if (startup && phase==='navigation') {
          phaseStats.sessionToFirstVisibleReading=stats(steps.map(s=>first(s)-s.fetches.find(f=>f.path==='api/session').decoded));
        }
        if (startup && phase!=='route') {
          const sidebar=s=>s.fetches.find(f=>f.path==='api/machines').decoded;
          phaseStats.sidebarDecoded=times(sidebar);
          phaseStats.headlineBeforeSidebar=steps.filter(s=>s.panels.summary.paint<sidebar(s)).length;
        }
      }
      if (phase!=='navigation' && phase!=='autoRefresh') phaseStats.inputFeedback=times(s=>s.clickFeedback);
    }
    console.log(JSON.stringify({variant,metrics,longTasks:runs.reduce((sum,r)=>sum+r.tasks.length,0)}));
  }
} finally { await browser.close(); }
