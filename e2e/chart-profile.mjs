// Invoked by TestChartRefreshProfile on its own temporary loopback dashboard.
// Timings in ms from the refresh click. Paint is a two-frame approximation
// after both the view and sidebar have updated. Nodes are chart-card elements.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const {chromium}=createRequire(import.meta.url)(process.env.UI_PLAYWRIGHT_MODULE || 'playwright');
const {origin,login,fleet,end}=JSON.parse(readFileSync(0,'utf8'));
assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
const browser=await chromium.launch({headless:true});
try {
  const context=await browser.newContext({viewport:{width:1280,height:800},locale:'en-US',timezoneId:'UTC',
    colorScheme:'dark',reducedMotion:'reduce',serviceWorkers:'block'});
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  const auth=await context.request.post(origin+'/api/login',{data:login,maxRedirects:0});
  assert.equal(auth.status(),200);
  const page=await context.newPage();
  const cdp=await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  const taskTime=async ()=>(await cdp.send('Performance.getMetrics')).metrics
    .find(metric=>metric.name==='TaskDuration').value*1000;
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(end=>{
    // Align the automatic refresh timer, leaving performance clocks alone.
    Date.now=()=>Date.parse(end);
    const now=()=>performance.now();
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
    const get=window.fetch;
    let chart,step;
    window.fetch=async (path,init)=>{
      const fetchStart=now();
      const response=await get(path,init);
      if (!String(path).startsWith('api/timeseries?')) return response;
      // Separate body transfer and JSON parsing, retaining the same data
      // and ordinary UI code path after the decode.
      response.json=async ()=>{
        const bytes=await response.arrayBuffer();
        const body=new TextDecoder().decode(bytes);
        const ready=now();
        chart=JSON.parse(body);
        const parsed=now();
        step={fetch:fetchStart,body:ready,parsed,parse:parsed-ready,bytes:bytes.byteLength,
          width:new URL(response.url).searchParams.get('chart_width')};
        return chart;
      };
      return response;
    };
    window.refreshSample=async refresh=>{
      if (refresh) {
        step=null;
        const button=document.querySelector('#scope-refresh');
        let active=false;
        document.addEventListener('machine-activity',()=>{ active=true; },{once:true});
        const start=now();
        button.click();
        while (!active || button.getAttribute('aria-busy')==='true') {
          if (now()-start>15000) throw Error('Dashboard refresh did not finish');
          await frame();
        }
        await frame();await frame();
        step.paint=now()-start;
        for (const key of ['fetch','body','parsed']) step[key]-=start;
      }
      const sum=chart.series.reduce((n,series)=>series.points.reduce((v,p)=>v+p.opens,n),0);
      const nodes=document.querySelectorAll('#ov-chart-card *').length;
      const points=chart.series.reduce((n,s)=>n+s.points.length,0);
      if (document.querySelector('.panel-retry:not([hidden])') ||
          document.querySelectorAll('#ov-chart tbody tr').length!==chart.series[0].points.length ||
          (step.width && (!chart.grouped || chart.series.length!==1 ||
            chart.headline?.opens!==sum || !chart.headline.incomplete))) throw Error('Invalid chart refresh');
      return {...step,series:chart.series.length,points,nodes,sum};
    };
  },end);
  await page.goto(origin+'/#/overview?window=90d&as_of='+end);
  await page.waitForFunction(()=>document.querySelector('#ov-chart .chart-hit') &&
    document.querySelector('#ov-stats .stat-value') && document.querySelector('#ov-top-table tbody') &&
    document.querySelector('#side-activity-state[hidden]'));
  const warm=await page.evaluate(()=>window.refreshSample(false));
  console.log(JSON.stringify({browser:browser.version(),fleet,warm}));
  let last=warm.sum;
  for(let i=1;i<=20;i++){
    const start=await taskTime();
    const sample=await page.evaluate(()=>window.refreshSample(true));
    sample.rendererTask=await taskTime()-start;
    assert.ok(sample.bytes>0 && sample.sum>last && (sample.sum-fleet*90)%100===0);
    last=sample.sum;
    console.log(JSON.stringify({i,...sample},(_,v)=>typeof v==='number'?Math.round(v*1000)/1000:v));
  }
  assert.deepEqual(errors,[]);
} finally {
  await browser.close();
}
