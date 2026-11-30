// Test harness: a throwaway Chrome profile (off-screen window) with a copy of
// the extension pointed at a test port, plus the MCP server(s) on that port.
// Never touches your real Chrome profile or the live agy bridge (38945).
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(REPO, 'server', 'package.json'));
const puppeteer = require('puppeteer-core');

function findChrome() {
  const c = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  const found = c.find(p => p && fs.existsSync(p));
  if (!found) throw new Error('Chrome not found; set CHROME_PATH.');
  return found;
}

// REAL=1 runs against your own Chrome, where the extension is already loaded
// on the normal port. Agent tabs open in the background of your Antigravity
// group; close agy first so the test server can own the port.
export const REAL = process.env.REAL === '1';

export async function setup({port = 38999, name = 'test', visible = false} = {}) {
  if (REAL) port = Number(process.env.AGY_PILOT_PORT || 38945);
  const work = path.join(os.tmpdir(), 'agy-in-chrome-tests', name);
  fs.rmSync(work, {recursive: true, force: true});
  const extDir = path.join(work, 'ext');
  fs.cpSync(path.join(REPO, 'extension'), extDir, {recursive: true});
  const bg = path.join(extDir, 'background.js');
  fs.writeFileSync(bg, fs.readFileSync(bg, 'utf8').replace('const BRIDGE_PORT = 38945;', `const BRIDGE_PORT = ${port};`));
  const outDir = path.join(work, 'out');
  const profile = path.join(work, 'profile');
  fs.mkdirSync(path.join(profile, 'Default'), {recursive: true});
  // Downloads go to the test folder, never to your Downloads.
  fs.writeFileSync(
    path.join(profile, 'Default', 'Preferences'),
    JSON.stringify({download: {default_directory: path.join(outDir, 'downloads'), prompt_for_download: false}}),
  );

  const servers = [];
  function spawnServer() {
    const srv = spawn(process.execPath, [path.join(REPO, 'server', 'index.mjs')], {
      env: {...process.env, AGY_PILOT_PORT: String(port), AGY_PILOT_OUTPUT_DIR: outDir},
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    servers.push(srv);
    let buf = '';
    const waiting = new Map();
    srv.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) {
          const msg = JSON.parse(line);
          waiting.get(msg.id)?.(msg);
        }
      }
    });
    let nid = 1;
    const rpc = (method, params) => {
      const id = nid++;
      srv.stdin.write(`${JSON.stringify({jsonrpc: '2.0', id, method, params})}\n`);
      return new Promise(r => waiting.set(id, r));
    };
    const ready = (async () => {
      await rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'tests', version: '0'}});
      srv.stdin.write(`${JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}\n`);
    })();
    async function tool(toolName, args = {}, {quiet = false} = {}) {
      await ready;
      const t0 = Date.now();
      const res = await rpc('tools/call', {name: toolName, arguments: args});
      const r = res.result || res.error;
      const txt = (r.content || []).map(c => (c.type === 'text' ? c.text : `<${c.type}>`)).join('\n');
      const ms = Date.now() - t0;
      if (!quiet) console.log(`  ${toolName} ${JSON.stringify(args).slice(0, 90)} (${ms}ms)${r.isError ? ' ERROR' : ''}`);
      return {txt, r, ms, error: Boolean(r.isError)};
    }
    return {tool, rpc, ready, kill: () => srv.kill()};
  }

  const main = spawnServer();
  await main.ready;
  const checks = [];
  const check = (label, ok, extra = '') => {
    checks.push([label, Boolean(ok)]);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${extra ? `  ${extra}` : ''}`);
  };
  if (REAL) {
    async function finish() {
      const failed = checks.filter(c => !c[1]).map(c => c[0]);
      if (checks.length) console.log(`
${checks.length - failed.length}/${checks.length} passed${failed.length ? `
FAILED: ${failed.join('; ')}` : ''}`);
      await main.tool('pilot_close_group', {}, {quiet: true}).catch(() => {});
      for (const s of servers) s.kill();
      return failed.length === 0;
    }
    return {...main, spawnServer, browser: null, userPage: null, outDir, port, check, finish};
  }
  const browser = await puppeteer.launch({
    executablePath: findChrome(),
    headless: false,
    pipe: true,
    defaultViewport: null,
    userDataDir: profile,
    enableExtensions: [extDir],
    args: [
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1200,850',
      ...(visible ? [] : ['--window-position=-32000,-32000']),
    ],
  });
  const [userPage] = await browser.pages();
  async function finish() {
    const failed = checks.filter(c => !c[1]).map(c => c[0]);
    if (checks.length) console.log(`\n${checks.length - failed.length}/${checks.length} passed${failed.length ? `\nFAILED: ${failed.join('; ')}` : ''}`);
    await browser.close().catch(() => {});
    for (const s of servers) s.kill();
    return failed.length === 0;
  }
  return {...main, spawnServer, browser, userPage, outDir, port, check, finish};
}
