// Feature suite against local test pages (no internet needed).
// Run: npm test   (from server/)   or   node tests/suite.mjs
// Uses a throwaway Chrome profile off-screen; your own Chrome is untouched.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {REAL, setup} from './harness.mjs';

const WEB = 38990;
const PAY = 38991; // second port = a cross-origin iframe

const PAGE = `<!doctype html><html><head><title>Gap test</title>
<style>#menu #sub{display:none} #menu:hover #sub{display:block} #drop,#dz{width:200px;height:60px;border:2px dashed #888}</style></head><body>
<h1>Gap test</h1>
<main><p>${'Main article content about agents. '.repeat(15)}</p></main>
<nav>NAVONLY footer words</nav>
<x-shop></x-shop>
<iframe src="/frame" style="width:420px;height:90px"></iframe><br>
<iframe src="http://127.0.0.1:${PAY}/pay" style="width:420px;height:90px"></iframe><br>
<label><input type="checkbox" id="agree"> I agree</label>
<label>Country <select id="country"><option value="in">India</option><option value="us">United States</option></select></label>
<input id="ctl" placeholder="Controlled field">
<input id="kb" placeholder="Keyboard field" value="hello">
<div contenteditable="true" id="ed" aria-label="Message box" style="border:1px solid #999;min-height:24px"></div>
<div id="menu" tabindex="0" aria-label="Hover menu">Menu<div id="sub"><a href="#x">Hidden item</a></div></div>
<button id="ctx">Right click me</button><div id="ctxmenu" hidden><button>Copy link</button></div>
<button id="dbl">Double me</button><span id="dblout">0</span>
<input type="range" id="vol" min="0" max="100" value="0" style="width:300px" aria-label="Volume">
<div draggable="true" id="card">Card</div><div id="drop">Drop here</div>
<div id="dz" aria-label="Drop files">Files here</div>
<a href="/report.txt" download>Download report</a> <a href="/app" id="go">Go to app</a>
<div id="late"></div>
<script>
customElements.define('x-shop', class extends HTMLElement { constructor(){ super(); const sr = this.attachShadow({mode:'closed'});
  sr.innerHTML = '<button id="sb">Shadow Buy</button>'; sr.getElementById('sb').onclick = () => { document.body.dataset.shadow = 'clicked'; }; } });
let state = '';
const ctl = document.getElementById('ctl');
ctl.addEventListener('input', e => { if (!e.isTrusted) ctl.value = state; else state = ctl.value; });
document.getElementById('ctx').addEventListener('contextmenu', e => { e.preventDefault(); document.getElementById('ctxmenu').hidden = false; });
document.getElementById('dbl').addEventListener('dblclick', () => { document.getElementById('dblout').textContent = 'double'; });
const drop = document.getElementById('drop');
document.getElementById('card').addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', 'card-1'));
drop.addEventListener('dragover', e => e.preventDefault());
drop.addEventListener('drop', e => { e.preventDefault(); drop.textContent = 'dropped ' + e.dataTransfer.getData('text/plain'); });
const dz = document.getElementById('dz');
dz.addEventListener('dragover', e => e.preventDefault());
dz.addEventListener('drop', e => { e.preventDefault(); dz.textContent = 'file ' + (e.dataTransfer.files[0] && e.dataTransfer.files[0].name); });
addEventListener('mousedown', e => { window.__down = (e.target.id || e.target.tagName) + '@' + e.clientX + ',' + e.clientY; }, true);
addEventListener('click', e => { window.__click = (e.target.id || e.target.tagName) + '@' + e.clientX + ',' + e.clientY; }, true);
addEventListener('message', e => { document.body.dataset['pay' + e.data.k] = e.data.v; });
console.log('boot ok'); console.error('boom-error');
fetch('/api/items?x=1'); fetch('/missing');
setTimeout(() => { document.getElementById('late').textContent = 'LATE TEXT'; }, 1500);
</script></body></html>`;
const FRAME = `<!doctype html><body style="margin:0"><input placeholder="Frame email"><button onclick="document.body.dataset.ok=1">Frame OK</button></body>`;
const PAYFRAME = `<!doctype html><title>Pay</title><body style="margin:0">
<input placeholder="Card number" oninput="parent.postMessage({k:'card',v:this.value},'*')">
<button onclick="parent.postMessage({k:'paid',v:'yes'},'*')">Pay now</button></body>`;
const APP = `<!doctype html><html><head><title>App</title><style>body{margin:0;overflow:hidden}#panel{position:fixed;inset:0;overflow:auto}</style></head><body><div id="panel"><div style="height:5000px">Tall panel</div></div></body></html>`;

const web = http
  .createServer((req, res) => {
    const u = req.url.split('?')[0];
    if (u === '/') return res.end(PAGE);
    if (u === '/frame') return res.end(FRAME);
    if (u === '/app') return res.end(APP);
    if (u === '/report.txt') {
      res.setHeader('content-type', 'text/plain');
      return res.end('report body');
    }
    if (u === '/api/items') {
      res.setHeader('content-type', 'application/json');
      return res.end('{"items":[1,2,3]}');
    }
    res.statusCode = 404;
    res.end('nope');
  })
  .listen(WEB);
const pay = http.createServer((req, res) => res.end(PAYFRAME)).listen(PAY);
const BASE = `http://127.0.0.1:${WEB}`;

const t = await setup({name: 'suite'});
const {tool, check, userPage, outDir} = t;
const upFile = path.join(outDir, 'upload-me.txt');
fs.mkdirSync(outDir, {recursive: true});
fs.writeFileSync(upFile, 'hi');

const evalWith = toolFn => async expression => {
  const r = await toolFn('pilot_eval', {expression}, {quiet: true});
  try {
    return JSON.parse(r.txt);
  } catch {
    return r.txt;
  }
};
const ev = evalWith(tool);
const step = async (name, fn) => {
  try {
    await fn();
  } catch (err) {
    check(name, false, `threw ${err.message}`);
  }
};
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise(r => setTimeout(r, 150));
  }
};

let ok = false;
let other = null;
try {
  if (!REAL) await userPage.goto('about:blank');
  const started = await tool('pilot_start', {initialUrl: `${BASE}/`});
  if (REAL) console.log(started.txt.split(/\n/)[0]);
  if (!REAL) await userPage.bringToFront();

  // --- reading
  const s = await tool('pilot_snapshot', {});
  check('closed shadow DOM button listed', /Shadow Buy/.test(s.txt));
  check('same-origin iframe input listed', /Frame email/.test(s.txt));
  check('checkbox state shown', /I agree.*unchecked/.test(s.txt));
  check('select shows chosen option', /="India"/.test(s.txt));
  const frameLine = s.txt.split('\n').find(l => /\[f\d+\] iframe/.test(l)) || '';
  check('cross-origin iframe summarised in one line', /controls; pilot_snapshot frame=f\d+/.test(frameLine), frameLine.trim());
  const fid = (/\[(f\d+)\]/.exec(frameLine) || [])[1];
  await step('snapshot frame=', async () => {
    const fs_ = await tool('pilot_snapshot', {frame: fid});
    check('snapshot frame= lists the iframe controls', /Card number/.test(fs_.txt) && /f\d+:e\d+/.test(fs_.txt));
  });
  const q = await tool('pilot_snapshot', {query: 'country'});
  check('query finds select', /Country/.test(q.txt) && q.txt.split('\n').length < 8);
  const qc = await tool('pilot_snapshot', {query: 'card number'});
  check('query searches cross-origin iframes', /\[f\d+:e\d+\].*Card number/.test(qc.txt));
  const few = await tool('pilot_snapshot', {maxElements: 3});
  check('truncated snapshot says there is more', /more elements/.test(few.txt));

  // --- clicking and typing
  await tool('pilot_click', {text: 'Shadow Buy', snapshot: 'none'});
  check('click inside closed shadow root', (await ev('document.body.dataset.shadow')) === 'clicked');
  const miss = await tool('pilot_click', {text: 'Shadow Buyy', snapshot: 'none'});
  check('not found suggests closest controls', miss.error && /Closest: \[e\d+\].*Shadow Buy/.test(miss.txt), miss.txt.slice(0, 120));
  await tool('pilot_fill', {text: 'Frame email', value: 'a@b.co'});
  check('fill inside same-origin iframe', (await ev("document.querySelector('iframe').contentDocument.querySelector('input').value")) === 'a@b.co');
  await tool('pilot_fill', {text: 'Card number', value: '4242'});
  check('fill inside cross-origin iframe', await until(async () => (await ev('document.body.dataset.paycard')) === '4242'));
  await tool('pilot_click', {text: 'Pay now', snapshot: 'none'});
  check('click inside cross-origin iframe', await until(async () => (await ev('document.body.dataset.paypaid')) === 'yes'));
  await tool('pilot_fill', {text: 'I agree', value: 'true'});
  check('checkbox via fill', (await ev("document.getElementById('agree').checked")) === true);
  await tool('pilot_fill', {text: 'Country', value: 'United States'});
  check('select by option text', (await ev("document.getElementById('country').value")) === 'us');
  await tool('pilot_fill', {text: 'Controlled field', value: 'typed for real'});
  check('controlled input falls back to real typing', (await ev("document.getElementById('ctl').value")) === 'typed for real');
  await tool('pilot_fill', {text: 'Message box', value: 'hello editor'});
  check('contenteditable', (await ev("document.getElementById('ed').innerText.trim()")) === 'hello editor');
  await tool('pilot_click', {selector: '#kb', snapshot: 'none'});
  await tool('pilot_press', {key: 'ctrl+a Backspace'});
  check('ctrl+a Backspace', (await ev("document.getElementById('kb').value")) === '');
  await tool('pilot_fill', {value: 'no target'});
  check('type into focused element', (await ev("document.getElementById('kb').value")) === 'no target');
  await tool('pilot_press', {key: 'Backspace', repeat: 3});
  check('key repeat', (await ev("document.getElementById('kb').value")) === 'no tar');
  const h = await tool('pilot_click', {text: 'Hover menu', hover: true});
  check('hover reveals submenu', /Hidden item/.test(h.txt));
  await tool('pilot_click', {selector: '#ctx', button: 'right', snapshot: 'none'});
  check('right click custom menu', (await ev("document.getElementById('ctxmenu').hidden")) === false);
  await tool('pilot_click', {selector: '#dbl', clicks: 2, snapshot: 'none'});
  check('double click', (await ev("document.getElementById('dblout').textContent")) === 'double');
  await step('drag slider', async () => {
    const box = await ev("(() => { const r = document.getElementById('vol').getBoundingClientRect(); return [r.left + 4, r.top + r.height / 2, r.right - 4]; })()");
    await tool('pilot_drag', {from: `${box[0]},${box[1]}`, to: `${box[2]},${box[1]}`, snapshot: 'none'});
    check('drag slider', Number(await ev("document.getElementById('vol').value")) > 80);
  });
  await tool('pilot_drag', {from: '#card', to: '#drop', snapshot: 'none'});
  check('HTML5 drag and drop', (await ev("document.getElementById('drop').textContent")) === 'dropped card-1');
  await tool('pilot_upload', {selector: '#dz', filePaths: [upFile]});
  check('drop files on a drop zone', (await ev("document.getElementById('dz').textContent")) === 'file upload-me.txt');
  const coords = await ev("(() => { const r = document.getElementById('dbl').getBoundingClientRect(); return [r.left + r.width/2, r.top + r.height/2]; })()");
  await ev("document.getElementById('dbl').onclick = () => { document.getElementById('dblout').textContent = 'xy'; }; 1");
  await tool('pilot_click', {x: coords[0], y: coords[1], snapshot: 'none'});
  check('click at x,y', (await ev("document.getElementById('dblout').textContent")) === 'xy');

  // --- downloads
  await tool('pilot_click', {text: 'Download report', snapshot: 'none'});
  const dl = await tool('pilot_downloads', {wait: true, timeout: 10000});
  check('download reported with saved path', /complete .*report.*\.txt/.test(dl.txt), dl.txt.split('\n')[0]);
  // In your own Chrome, remove the test file from your downloads folder again.
  const saved = /^complete (.*report[^\\/]*\.txt) /m.exec(dl.txt)?.[1];
  if (REAL && saved && fs.existsSync(saved)) fs.rmSync(saved);

  // --- page data
  check('eval REPL with const + await', (await ev("const a = await fetch('/api/items').then(r => r.json()); a.items.length")) === 3);
  const r1 = await tool('pilot_read', {});
  check('read prefers main content', /Main article/.test(r1.txt) && !/NAVONLY/.test(r1.txt));
  const r2 = await tool('pilot_read', {find: 'NAVONLY'});
  check('read find scans whole page', /NAVONLY/.test(r2.txt));
  const c = await tool('pilot_logs', {onlyErrors: true});
  check('console errors', /boom-error/.test(c.txt));
  const n = await tool('pilot_logs', {kind: 'network', pattern: 'api|missing'});
  check('network requests from page load', /200 GET fetch .*api\/items/.test(n.txt) && /404 GET/.test(n.txt));
  await ev("document.getElementById('late').textContent = ''; setTimeout(() => { document.getElementById('late').textContent = 'LATE TEXT'; }, 1200); 1");
  const w = await tool('pilot_wait', {text: 'LATE TEXT', snapshot: 'none'});
  check('wait for text', /^ok/.test(w.txt));

  // --- capture and emulation
  const shot = await tool('pilot_screenshot', {region: [0, 0, 240, 120], inline: true, name: 'zoom'});
  check('region zoom screenshot', /saved/.test(shot.txt) && shot.r.content.some(x => x.type === 'image'));
  const vshot = await tool('pilot_screenshot', {inline: true, name: 'vp'});
  check('screenshot gives click coords', /click coords/.test(vshot.txt));
  await tool('pilot_viewport', {width: 400, height: 700});
  check('viewport emulation (tab only)', (await ev('innerWidth')) === 400);
  await tool('pilot_viewport', {width: 390, height: 844, mobile: true});
  check('mobile emulation (touch)', (await ev('navigator.maxTouchPoints')) > 0);
  await tool('pilot_viewport', {reset: true});

  // --- navigation
  const goBox = await ev("JSON.stringify(document.getElementById('go').getBoundingClientRect())");
  await tool('pilot_click', {text: 'Go to app', snapshot: 'none'});
  const where = await ev('location.pathname');
  check(
    'click that navigates waits for the new page',
    where === '/app',
    where === '/app' ? '' : `${where} link=${goBox} last=${JSON.stringify(await ev('[window.__down, window.__click, innerWidth, innerHeight, scrollY]'))}`,
  );
  const sc = await tool('pilot_scroll', {direction: 'down'});
  check('scroll falls back to inner panel', (await ev("document.getElementById('panel').scrollTop")) > 0, sc.txt);
  await tool('pilot_scroll', {direction: 'down', x: 300, y: 300});
  check('scroll panel at x,y', (await ev("document.getElementById('panel').scrollTop")) > 600);
  await tool('pilot_navigate', {url: 'back'});
  check('navigate back', (await ev('location.pathname')) === '/');
  const b = await tool('pilot_batch', {
    steps: [
      {action: 'fill', text: 'Keyboard field', value: 'batch'},
      {action: 'hover', text: 'Hover menu'},
      {action: 'wait', text: 'Gap test'},
      {action: 'press', key: 'Escape'},
    ],
  });
  check('batch', !/FAILED/.test(b.txt), b.txt.split('\n').slice(0, 2).join(' | '));

  // --- stealth mode (human-like typing, clicking and webdriver evasion)
  await step('stealth mode', async () => {
    await tool('pilot_start', {stealth: true});
    check('stealth masks navigator.webdriver', (await ev('navigator.webdriver == null')) === true);

    const t0 = Date.now();
    await tool('pilot_fill', {selector: '#kb', value: 'stealth', clear: true, stealth: true, snapshot: 'none'});
    const elapsed = Date.now() - t0;
    const typedVal = await ev("document.getElementById('kb').value");
    check('stealth typing entered correct value', typedVal === 'stealth');
    check('stealth typing has human pacing', elapsed >= 300, `${elapsed}ms`);

    const tClick0 = Date.now();
    await tool('pilot_click', {selector: '#dbl', clicks: 1, stealth: true, snapshot: 'none'});
    const clickElapsed = Date.now() - tClick0;
    check('stealth click has human dwell time', clickElapsed >= 80, `${clickElapsed}ms`);
  });

  // --- a web page must not be able to drive the bridge
  await ev(
    `await fetch('http://127.0.0.1:${t.port}/rpc', {method: 'POST', body: JSON.stringify({method: 'openTab', params: {url: '${BASE}/app?pwned=1', groupTitle: 'Antigravity'}})}).then(r => r.status, () => 'blocked')`,
  );
  await new Promise(r => setTimeout(r, 500));
  check('web page cannot call the bridge', !/pwned/.test((await tool('pilot_tabs', {}, {quiet: true})).txt));
  const status = await new Promise(resolve => {
    const req = http.request(
      {host: '127.0.0.1', port: t.port, path: '/rpc', method: 'POST', headers: {origin: 'https://evil.example', 'content-type': 'application/json'}},
      res => resolve(res.statusCode),
    );
    req.on('error', () => resolve('error'));
    req.end(JSON.stringify({method: 'listTabs', params: {}}));
  });
  check('bridge rejects web origins', status === 403, String(status));
  const wsState = await ev(
    `await new Promise(r => { const w = new WebSocket('ws://127.0.0.1:${t.port}'); w.onopen = () => r('open'); w.onerror = () => r('refused'); setTimeout(() => r('timeout'), 3000); })`,
  );
  check('web page cannot pose as the extension', wsState !== 'open', wsState);

  // --- two agy sessions sharing one Chrome
  await step('sessions', async () => {
    other = t.spawnServer();
    await other.tool('pilot_open', {url: `${BASE}/app`});
    const ev2 = evalWith(other.tool);
    check('second session gets its own tab', (await ev2('location.pathname')) === '/app');
    check('first session keeps its tab', (await ev('location.pathname')) === '/');
    const tabs = await tool('pilot_tabs', {});
    check('tab list marks the other session', /other agy session/.test(tabs.txt));
    const closed = await other.tool('pilot_close_group', {});
    check('close_group keeps the other session tabs', /kept 1/.test(closed.txt), closed.txt);
    check('first session still works after', (await ev('location.pathname')) === '/');
  });

  // --- recording
  await tool('pilot_record_start', {format: 'gif', fps: 10, name: 'suite'});
  await tool('pilot_scroll', {direction: 'down'});
  await new Promise(r => setTimeout(r, 1500));
  const g = await tool('pilot_record_stop');
  check('gif recording', /suite\.gif/.test(g.txt));
  if (!REAL) check("user's own tab stayed in front", (await userPage.evaluate(() => document.visibilityState)) === 'visible');

  // --- the agy window that owns the bridge closes: the other one takes over
  await step('exit with agy', async () => {
    const {spawn} = await import('node:child_process');
    const p = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server', 'index.mjs')], {
      env: {...process.env, AGY_PILOT_PORT: '38997'},
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    await new Promise(r => setTimeout(r, 1200));
    p.stdin.end();
    const code = await new Promise(r => {
      p.on('exit', c => r(c));
      setTimeout(() => (p.kill(), r('still running')), 4000);
    });
    check('server exits when agy closes it (frees the port)', code === 0, String(code));
  });

  if (!REAL) await step('takeover', async () => {
    t.kill();
    const after = await other.tool('pilot_open', {url: `${BASE}/app`, newTab: true});
    check('second session takes over the bridge when the first exits', !after.error && /tab \d+/.test(after.txt), after.txt.slice(0, 80));
  });
} finally {
  ok = await t.finish();
  web.close();
  pay.close();
}
process.exit(ok ? 0 : 1);
