#!/usr/bin/env node
// Agy in Chrome — MCP server.
// Bridges Antigravity (agy) to the "Agy in Chrome" extension running inside the
// user's own Chrome over a local WebSocket, so the agent works in its own tab
// group in the same browser. Adds background recording, file-based screenshots
// and token-lean tool output.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath} from 'node:url';

import {McpServer} from '@modelcontextprotocol/server';
import {StdioServerTransport} from '@modelcontextprotocol/server/stdio';
import {WebSocketServer} from 'ws';
import {z} from 'zod';

import * as recorder from './recorder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const EXTENSION_DIR = path.join(PLUGIN_ROOT, 'extension');
const DEFAULT_PROFILE_DIR = path.join(os.homedir(), '.gemini', 'cache', 'agy-in-chrome-profile');
const DEFAULT_GROUP_TITLE = process.env.AGY_PILOT_GROUP || 'Antigravity';
const DEFAULT_GROUP_COLOR = process.env.AGY_PILOT_COLOR || 'blue';
const BRIDGE_PORT = Number(process.env.AGY_PILOT_PORT || 38945);
const OUTPUT_ROOT = process.env.AGY_PILOT_OUTPUT_DIR;
const RECORDINGS_DIR = OUTPUT_ROOT
  ? path.join(OUTPUT_ROOT, 'recordings')
  : path.join(os.homedir(), 'Videos', 'agy-in-chrome');
const SCREENSHOTS_DIR = OUTPUT_ROOT
  ? path.join(OUTPUT_ROOT, 'screenshots')
  : path.join(os.homedir(), 'Pictures', 'agy-in-chrome');

// ---------------------------------------------------------------------------
// Extension bridge (HTTP + WebSocket on 127.0.0.1). The first agy session owns
// the port; later sessions forward their calls to it over POST /rpc.
// ---------------------------------------------------------------------------
const bridge = {
  isServerOwner: false,
  socket: null,
  hello: null,
  nextId: 1,
  pending: new Map(),
};

function startBridgeServer() {
  return new Promise(resolve => {
    const httpServer = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, {'content-type': 'application/json'});
        res.end(
          JSON.stringify({
            ok: true,
            connected: Boolean(bridge.socket && bridge.socket.readyState === 1),
            hello: bridge.hello,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/rpc') {
        let body = '';
        req.on('data', chunk => (body += chunk));
        req.on('end', async () => {
          try {
            const {method, params} = JSON.parse(body || '{}');
            const result = await handleBridgeMethod(method, params);
            res.writeHead(200, {'content-type': 'application/json'});
            res.end(JSON.stringify({ok: true, result}));
          } catch (err) {
            res.writeHead(500, {'content-type': 'application/json'});
            res.end(JSON.stringify({ok: false, error: err?.message || String(err)}));
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const wss = new WebSocketServer({server: httpServer, maxPayload: 64 * 1024 * 1024});
    wss.on('connection', ws => {
      bridge.socket = ws;
      ws.on('message', raw => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (msg.type === 'hello') {
          bridge.hello = msg;
          return;
        }
        if (msg.type === 'ping') return;
        if (msg.type === 'frame') {
          recorder.addFrame(msg.recId, msg.data, msg.ts);
          return;
        }
        if (msg.type === 'recordEnded') {
          recorder.markEnded(msg.recId, msg.reason);
          return;
        }
        if (msg.id && bridge.pending.has(msg.id)) {
          const {resolve: res, reject: rej} = bridge.pending.get(msg.id);
          bridge.pending.delete(msg.id);
          if (msg.ok) res(msg.result);
          else rej(new Error(msg.error || 'Extension bridge error'));
        }
      });
      ws.on('close', () => {
        if (bridge.socket === ws) {
          bridge.socket = null;
          bridge.hello = null;
        }
      });
    });

    httpServer.on('error', () => {
      bridge.isServerOwner = false;
      resolve();
    });
    httpServer.listen(BRIDGE_PORT, '127.0.0.1', () => {
      bridge.isServerOwner = true;
      resolve();
    });
  });
}

function sendLocalBridgeCommand(method, params = {}, timeoutMs = 45000) {
  if (!bridge.socket || bridge.socket.readyState !== 1) {
    return Promise.reject(new Error('EXTENSION_NOT_CONNECTED'));
  }
  const id = `rpc_${bridge.nextId++}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      bridge.pending.delete(id);
      reject(new Error(`Extension bridge timeout for ${method}`));
    }, timeoutMs);
    bridge.pending.set(id, {
      resolve: val => {
        clearTimeout(timer);
        resolve(val);
      },
      reject: err => {
        clearTimeout(timer);
        reject(err);
      },
    });
    bridge.socket.send(JSON.stringify({id, method, params}));
  });
}

// Runs in the port-owning process. Recording needs server-side state (frames
// arrive on this process's socket), so it is handled here, not in the caller.
async function handleBridgeMethod(method, params = {}) {
  if (method === 'recordStart') {
    const tabs = await sendLocalBridgeCommand('listTabs', {groupTitle: params.groupTitle});
    const session = recorder.createSession({
      outputDir: params.outputDir || RECORDINGS_DIR,
      tabId: params.tabId,
      url: tabs.tabs?.find(t => t.tabId === params.tabId || (!params.tabId && t.active))?.url,
      format: params.format,
      fps: params.fps,
      maxSeconds: params.maxSeconds,
      name: params.name,
    });
    session.onAutoStop = s => {
      sendLocalBridgeCommand('recordStop', {recId: s.recId}).catch(() => {});
      recorder.finalize(s.recId).then(r => (lastAutoStopped = r)).catch(() => {});
    };
    try {
      const res = await sendLocalBridgeCommand('recordStart', {...params, recId: session.recId});
      session.tabId = res.tabId;
      session.url = res.url || session.url;
      return {...res, outputDir: path.dirname(session.outFile)};
    } catch (err) {
      await recorder.finalize(session.recId).catch(() => {});
      throw err;
    }
  }
  if (method === 'recordStop') {
    const active = recorder.listSessions();
    const recId = params.recId || active[active.length - 1]?.recId;
    if (!recId) {
      if (lastAutoStopped) {
        const r = lastAutoStopped;
        lastAutoStopped = null;
        return r;
      }
      throw new Error('No recording is running.');
    }
    await sendLocalBridgeCommand('recordStop', {recId}).catch(() => {});
    return await recorder.finalize(recId, {keepFrames: params.keepFrames});
  }
  if (method === 'recordStatus') {
    return {active: recorder.listSessions(), ffmpeg: Boolean(recorder.findFfmpeg())};
  }
  return await sendLocalBridgeCommand(method, params);
}
let lastAutoStopped = null;

async function isBridgeConnected(waitMs = 0) {
  const deadline = Date.now() + waitMs;
  while (true) {
    if (bridge.isServerOwner) {
      if (bridge.socket && bridge.socket.readyState === 1) return true;
    } else {
      try {
        const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`);
        if (res.ok && (await res.json()).connected) return true;
      } catch {}
    }
    if (Date.now() >= deadline) return false;
    await new Promise(r => setTimeout(r, 200));
  }
}

async function callExtensionBridge(method, params = {}) {
  const full = {groupTitle: state.groupTitle, groupColor: state.groupColor, background: state.background, ...params};
  if (bridge.isServerOwner) return await handleBridgeMethod(method, full);
  const res = await fetch(`http://127.0.0.1:${BRIDGE_PORT}/rpc`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({method, params: full}),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(json.error || 'Extension RPC failed');
  return json.result;
}

await startBridgeServer();

const state = {
  browser: null,
  mode: null,
  groupTitle: DEFAULT_GROUP_TITLE,
  groupColor: DEFAULT_GROUP_COLOR,
  // Standalone by default: the agent never takes over the user's tab or focus.
  background: process.env.AGY_PILOT_BACKGROUND !== '0',
};

// ---------------------------------------------------------------------------
// Optional separate-browser fallback (only with allowNewBrowser or browserUrl).
// puppeteer-core is loaded lazily so normal startup stays fast.
// ---------------------------------------------------------------------------
function findChromeExecutable() {
  if (process.env.AGY_CHROME_EXECUTABLE && fs.existsSync(process.env.AGY_CHROME_EXECUTABLE)) {
    return process.env.AGY_CHROME_EXECUTABLE;
  }
  const win = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  const candidates =
    process.platform === 'win32'
      ? win
      : process.platform === 'darwin'
        ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : ['/usr/bin/google-chrome', '/usr/bin/chromium'];
  return candidates.find(c => c && fs.existsSync(c));
}

const SETUP_HINT = [
  'The Agy in Chrome extension is not connected from your Chrome.',
  'Load it once: chrome://extensions -> Developer mode ON -> Load unpacked ->',
  `  ${EXTENSION_DIR}`,
  'Then call pilot_start again. No second browser is opened.',
].join('\n');

async function ensureFallbackBrowser({browserUrl, allowNewBrowser} = {}) {
  if (state.browser && state.browser.connected) return state.browser;
  const puppeteer = (await import('puppeteer-core')).default;
  if (browserUrl) {
    state.browser = await puppeteer.connect({browserURL: browserUrl, defaultViewport: null});
    state.mode = `connected (${browserUrl})`;
    return state.browser;
  }
  if (!allowNewBrowser) throw new Error(SETUP_HINT);
  const executablePath = findChromeExecutable();
  if (!executablePath) throw new Error('Could not find Chrome executable.');
  fs.mkdirSync(DEFAULT_PROFILE_DIR, {recursive: true});
  state.browser = await puppeteer.launch({
    executablePath,
    headless: false,
    pipe: true,
    defaultViewport: null,
    userDataDir: DEFAULT_PROFILE_DIR,
    enableExtensions: [EXTENSION_DIR],
    args: ['--no-first-run', '--no-default-browser-check', '--start-maximized'],
  });
  state.mode = 'launched (separate Chrome window)';
  return state.browser;
}

async function requireBridge(waitMs = 1200) {
  if (!(await isBridgeConnected(waitMs))) throw new Error(SETUP_HINT);
}

// ---------------------------------------------------------------------------
// Token-lean page output
// Snapshots are one line per element. After an action we send only what
// changed since the last snapshot of that tab (stable uids make this work).
// ---------------------------------------------------------------------------
const lastSnapshots = new Map(); // tabId|url -> Map(uid -> line)

function elementLine(el) {
  const kind = el.role || (el.type ? `${el.tag}:${el.type}` : el.tag);
  let line = `[${el.uid}] ${kind}`;
  if (el.label) line += ` "${el.label}"`;
  if (el.value) line += ` =${JSON.stringify(el.value)}`;
  if (el.href && el.href !== '#') line += ` ->${el.href}`;
  return line;
}

function formatSnapshot(snap, {mode = 'full', key} = {}) {
  if (!snap) return '';
  const lines = new Map((snap.elements || []).map(el => [el.uid, elementLine(el)]));
  const cacheKey = key ?? 'active';
  const prev = lastSnapshots.get(cacheKey);
  lastSnapshots.set(cacheKey, {url: snap.url, lines});
  const header = `${snap.title || ''}\n${snap.url || ''}${snap.dialogs ? `\n${snap.dialogs.join('\n')}` : ''}`;

  if (mode === 'diff' && prev && prev.url === snap.url) {
    const added = [];
    const changed = [];
    for (const [uid, line] of lines) {
      if (!prev.lines.has(uid)) added.push(line);
      else if (prev.lines.get(uid) !== line) changed.push(line);
    }
    let removed = 0;
    for (const uid of prev.lines.keys()) if (!lines.has(uid)) removed++;
    if (!added.length && !changed.length && !removed) return `${header}\n(no visible change)`;
    const out = [header];
    if (changed.length) out.push('changed:', ...changed);
    if (added.length) out.push('new:', ...added);
    if (removed) out.push(`(${removed} element(s) gone)`);
    return out.join('\n');
  }
  return [header, ...lines.values()].join('\n');
}

function text(t) {
  return {content: [{type: 'text', text: t}]};
}

const snapshotMode = z.enum(['diff', 'full', 'none']).optional().describe('Page state to return (default diff).');
const tabIdArg = z.number().optional();

function outputForAction(res, mode = 'diff', prefix = '') {
  if (mode === 'none' || !res?.snapshot) return text(prefix || 'ok');
  return text(`${prefix ? `${prefix}\n` : ''}${formatSnapshot(res.snapshot, {mode})}`);
}

function saveImage(base64, format, name) {
  fs.mkdirSync(SCREENSHOTS_DIR, {recursive: true});
  const ext = format === 'png' ? 'png' : 'jpg';
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  const ts = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${String(d.getMilliseconds()).padStart(3, '0')}`;
  const file = path.join(SCREENSHOTS_DIR, `${(name || `shot_${ts}`).replace(/[^\w.-]+/g, '_')}.${ext}`);
  fs.writeFileSync(file, Buffer.from(base64, 'base64'));
  return file;
}

// ---------------------------------------------------------------------------
// MCP tools. Descriptions are kept short on purpose: every tool schema is sent
// to the model on every turn.
// ---------------------------------------------------------------------------
const server = new McpServer({name: 'agy-in-chrome', version: '2.0.0'});

server.registerTool(
  'pilot_start',
  {
    description:
      'Attach to the user\'s Chrome via the extension and prepare the agent tab group. Never opens a second browser unless allowNewBrowser=true.',
    inputSchema: {
      initialUrl: z.string().optional(),
      background: z.boolean().optional().describe('Default true (never takes focus). false = bring agent tabs to front to watch.'),
      allowNewBrowser: z.boolean().optional(),
    },
  },
  async ({initialUrl, allowNewBrowser, background}) => {
    const browserUrl = process.env.AGY_CHROME_BROWSER_URL;
    if (typeof background === 'boolean') state.background = background;

    if (!browserUrl && (await isBridgeConnected(2500))) {
      const res = await callExtensionBridge('ensureGroup', {initialUrl});
      return text(
        `Connected to your Chrome. Group "${state.groupTitle}": ${res.tabs?.length ?? 0} tab(s). Mode: ${state.background ? 'background' : 'foreground'}.${res.opened ? `\nOpened ${res.opened.url}` : ''}`,
      );
    }
    await ensureFallbackBrowser({browserUrl, allowNewBrowser});
    if (await isBridgeConnected(4000)) {
      const res = await callExtensionBridge('ensureGroup', {initialUrl});
      return text(`Fallback ${state.mode}, bridge connected. ${res.tabs?.length ?? 0} tab(s).`);
    }
    return text(`Fallback ${state.mode} ready, but the extension bridge did not connect.`);
  },
);

server.registerTool(
  'pilot_tabs',
  {description: 'List agent tabs (and any running recordings).', inputSchema: {}},
  async () => {
    await requireBridge();
    const res = await callExtensionBridge('listTabs');
    const recs = (await callExtensionBridge('recordStatus').catch(() => ({active: []}))).active;
    const lines = (res.tabs || []).map(t => {
      const rec = recs.find(r => r.tabId === t.tabId);
      return `${t.active ? '*' : ' '}[${t.tabId}] ${t.title.slice(0, 60)} | ${t.url.slice(0, 100)}${rec ? ` | REC ${rec.recId} ${rec.seconds}s` : ''}`;
    });
    return text(lines.length ? lines.join('\n') : `No tabs in "${state.groupTitle}".`);
  },
);

server.registerTool(
  'pilot_open',
  {
    description: 'Open a URL in the current agent tab (newTab=true for another tab). Returns the page snapshot.',
    inputSchema: {url: z.string(), newTab: z.boolean().optional(), tabId: tabIdArg},
  },
  async ({url, newTab = false, tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('openTab', {url, newTab, tabId});
    const id = res.tabId ?? res.tabInfo?.tabId;
    return text(`tab ${id}\n${formatSnapshot(res.snapshot)}`);
  },
);

server.registerTool(
  'pilot_select_tab',
  {
    description: 'Bring an agent tab to the front.',
    inputSchema: {tabId: tabIdArg, urlIncludes: z.string().optional()},
  },
  async ({tabId, urlIncludes}) => {
    await requireBridge();
    const res = await callExtensionBridge('selectTab', {tabId, urlIncludes});
    return text(`Now on [${res.tabId}] ${res.title}`);
  },
);

server.registerTool(
  'pilot_navigate',
  {description: 'Navigate an agent tab to a URL. Returns the page snapshot.', inputSchema: {url: z.string(), tabId: tabIdArg}},
  async ({url, tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('navigate', {url, tabId});
    return text(formatSnapshot(res.snapshot));
  },
);

server.registerTool(
  'pilot_search',
  {
    description: 'Search the web in an agent tab. Returns the results snapshot.',
    inputSchema: {
      query: z.string(),
      engine: z.enum(['google', 'duckduckgo', 'bing']).optional(),
      newTab: z.boolean().optional(),
      tabId: tabIdArg,
    },
  },
  async ({query, engine = 'duckduckgo', newTab = false, tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('search', {query, engine, newTab, tabId});
    return text(formatSnapshot(res.snapshot));
  },
);

server.registerTool(
  'pilot_snapshot',
  {
    description: 'List interactive elements as [uid] lines (uids stay stable on the page).',
    inputSchema: {
      viewportOnly: z.boolean().optional(),
      maxElements: z.number().optional().describe('Default 60.'),
      tabId: tabIdArg,
    },
  },
  async ({maxElements = 60, viewportOnly, tabId}) => {
    await requireBridge();
    const snap = await callExtensionBridge('snapshot', {maxElements, viewportOnly, tabId});
    return text(formatSnapshot(snap));
  },
);

server.registerTool(
  'pilot_click',
  {
    description: 'Move the visible cursor to an element and click it.',
    inputSchema: {
      uid: z.string().optional(),
      selector: z.string().optional(),
      text: z.string().optional().describe('Visible text to match.'),
      snapshot: snapshotMode,
      tabId: tabIdArg,
    },
  },
  async ({uid, selector, text: t, tabId, snapshot = 'diff'}) => {
    const label = undefined;
    await requireBridge();
    const res = await callExtensionBridge('click', {
      uid,
      selector,
      text: t,
      label,
      tabId,
      withSnapshot: snapshot !== 'none',
    });
    return outputForAction(res, snapshot, `clicked "${res.clickedLabel}"`);
  },
);

server.registerTool(
  'pilot_fill',
  {
    description: 'Type a value into a field (optionally press Enter).',
    inputSchema: {
      value: z.string(),
      uid: z.string().optional(),
      selector: z.string().optional(),
      text: z.string().optional().describe('Label or placeholder to match.'),
      clear: z.boolean().optional().describe('Replace existing value (default true).'),
      submit: z.boolean().optional(),
      snapshot: z.enum(['diff', 'full', 'none']).optional().describe('Default none.'),
      tabId: tabIdArg,
    },
  },
  async ({value, uid, selector, text: t, clear = true, submit = false, tabId, snapshot = 'none'}) => {
    await requireBridge();
    const res = await callExtensionBridge('fill', {
      value,
      uid,
      selector,
      text: t,
      clear,
      submit,
      tabId,
      withSnapshot: snapshot !== 'none',
    });
    return outputForAction(res, snapshot, `filled "${res.label}"`);
  },
);

server.registerTool(
  'pilot_upload',
  {
    description: 'Attach local files to a file input without opening the OS file dialog.',
    inputSchema: {
      filePaths: z.array(z.string()).min(1).describe('Absolute paths.'),
      uid: z.string().optional(),
      selector: z.string().optional(),
      tabId: tabIdArg,
    },
  },
  async ({filePaths, uid, selector, tabId}) => {
    await requireBridge();
    await callExtensionBridge('upload', {filePaths, uid, selector, tabId});
    return text(`uploaded ${filePaths.length} file(s)`);
  },
);

server.registerTool(
  'pilot_scroll',
  {
    description: 'Scroll an agent tab.',
    inputSchema: {
      direction: z.enum(['down', 'up', 'top', 'bottom']),
      pixels: z.number().optional(),
      tabId: tabIdArg,
    },
  },
  async ({direction, pixels = 600, tabId}) => {
    await requireBridge();
    await callExtensionBridge('scroll', {direction, pixels, tabId});
    return text(`scrolled ${direction}`);
  },
);

server.registerTool(
  'pilot_press',
  {description: 'Press a key (Enter, Tab, Escape...).', inputSchema: {key: z.string(), tabId: tabIdArg}},
  async ({key, tabId}) => {
    await requireBridge();
    await callExtensionBridge('press', {key, tabId});
    return text(`pressed ${key}`);
  },
);

server.registerTool(
  'pilot_read',
  {
    description: 'Read page text. Prefer find= to get only matching lines.',
    inputSchema: {
      find: z.string().optional().describe('Comma-separated words.'),
      maxChars: z.number().optional().describe('Default 4000.'),
      tabId: tabIdArg,
    },
  },
  async ({maxChars = 4000, find, tabId}) => {
    await requireBridge();
    const data = await callExtensionBridge('read', {maxChars: find ? 200000 : maxChars, tabId});
    let body = data.text;
    if (find) {
      const words = find.split(',').map(w => w.trim().toLowerCase()).filter(Boolean);
      const hits = body.split('\n').filter(l => words.some(w => l.toLowerCase().includes(w)));
      body = hits.join('\n').slice(0, maxChars) || '(no matching lines)';
    }
    return text(`${data.title}\n${data.url}\n\n${body}${!find && data.truncated ? '\n...[truncated]' : ''}`);
  },
);

server.registerTool(
  'pilot_eval',
  {description: 'Evaluate JavaScript in an agent tab and return the JSON result.', inputSchema: {expression: z.string(), tabId: tabIdArg}},
  async ({expression, tabId}) => {
    await requireBridge();
    const result = await callExtensionBridge('eval', {expression, tabId});
    return text(JSON.stringify(result ?? null));
  },
);

server.registerTool(
  'pilot_screenshot',
  {
    description:
      'Screenshot an agent tab, even in the background. Saves a file and returns its path; inline=true only when you must see it.',
    inputSchema: {
      fullPage: z.boolean().optional(),
      uid: z.string().optional().describe('Only this element.'),
      png: z.boolean().optional().describe('PNG instead of JPEG.'),
      maxWidth: z.number().optional(),
      inline: z.boolean().optional().describe('Also show it to you (small JPEG).'),
      clean: z.boolean().optional().describe('Hide the agent cursor/HUD.'),
      name: z.string().optional(),
      tabId: tabIdArg,
    },
  },
  async ({fullPage, uid, png, maxWidth, inline, clean, name, tabId}) => {
    await requireBridge();
    const selector = undefined;
    const format = png ? 'png' : 'jpeg';
    const quality = 85;
    const res = await callExtensionBridge('screenshot', {fullPage, uid, selector, format, quality, maxWidth, clean, tabId});
    const file = saveImage(res.base64, res.format, name);
    const kb = Math.round((res.base64.length * 3) / 4 / 1024);
    const content = [{type: 'text', text: `saved ${file} (${kb} KB)`}];
    if (inline) {
      // Send the model a small preview, not the full-resolution file.
      const preview =
        format === 'jpeg' && maxWidth && maxWidth <= 1024
          ? res
          : await callExtensionBridge('screenshot', {uid, selector, clean, format: 'jpeg', quality: 60, maxWidth: 1024, tabId});
      content.push({type: 'image', data: preview.base64, mimeType: 'image/jpeg'});
    }
    return {content};
  },
);

server.registerTool(
  'pilot_record_start',
  {
    description:
      'Record an agent tab to video in the background. Only that tab is captured; the user can keep working elsewhere.',
    inputSchema: {
      tabId: tabIdArg,
      format: z.enum(['mp4', 'webm', 'avi']).optional().describe('Default mp4.'),
      fps: z.number().min(1).max(60).optional().describe('Default 15.'),
      maxSeconds: z.number().optional().describe('Auto-stop, default 600.'),
      name: z.string().optional(),
    },
  },
  async ({tabId, format = 'mp4', fps = 15, maxSeconds = 600, name}) => {
    await requireBridge();
    const maxWidth = Number(process.env.AGY_PILOT_REC_WIDTH || 1280);
    const quality = Number(process.env.AGY_PILOT_REC_QUALITY || 70);
    const badge = process.env.AGY_PILOT_REC_BADGE !== '0';
    const res = await callExtensionBridge('recordStart', {tabId, format, fps, maxWidth, quality, maxSeconds, badge, name});
    return text(`recording ${res.recId} on tab ${res.tabId} (${res.url || ''}). Stop with pilot_record_stop.`);
  },
);

server.registerTool(
  'pilot_record_stop',
  {
    description: 'Stop a recording (default: latest) and return the video path.',
    inputSchema: {recId: z.string().optional()},
  },
  async ({recId}) => {
    const keepFrames = process.env.AGY_PILOT_KEEP_FRAMES === '1';
    const res = await callExtensionBridge('recordStop', {recId, keepFrames});
    if (!res.path) return text(res.note || 'No video produced.');
    return text(
      `saved ${res.path}\n${res.seconds}s, ${res.frames} frames, ${res.size}, ${Math.round(res.bytes / 1024)} KB, ${res.encoder}${res.endReason ? `, ${res.endReason}` : ''}`,
    );
  },
);

server.registerTool(
  'pilot_batch',
  {
    description:
      'Run several steps in one call; stops at the first error and returns one page diff at the end.',
    inputSchema: {
      steps: z
        .array(
          z.object({
            action: z.enum(['click', 'fill', 'press', 'scroll', 'navigate', 'wait']),
            uid: z.string().optional(),
            selector: z.string().optional(),
            text: z.string().optional(),
            value: z.string().optional(),
            submit: z.boolean().optional(),
            key: z.string().optional(),
            direction: z.enum(['down', 'up', 'top', 'bottom']).optional(),
            url: z.string().optional(),
            ms: z.number().optional(),
          }),
        )
        .min(1),
      snapshot: snapshotMode,
      tabId: tabIdArg,
    },
  },
  async ({steps, snapshot = 'diff', tabId}) => {
    await requireBridge();
    const done = [];
    for (const [i, s] of steps.entries()) {
      try {
        if (s.action === 'wait') {
          await new Promise(r => setTimeout(r, Math.min(s.ms ?? 1000, 15000)));
        } else if (s.action === 'click') {
          await callExtensionBridge('click', {uid: s.uid, selector: s.selector, text: s.text, tabId, withSnapshot: false});
        } else if (s.action === 'fill') {
          await callExtensionBridge('fill', {value: s.value ?? '', uid: s.uid, selector: s.selector, text: s.text, submit: s.submit, tabId});
        } else if (s.action === 'press') {
          await callExtensionBridge('press', {key: s.key || 'Enter', tabId});
        } else if (s.action === 'scroll') {
          await callExtensionBridge('scroll', {direction: s.direction || 'down', tabId});
        } else if (s.action === 'navigate') {
          await callExtensionBridge('navigate', {url: s.url, tabId});
        }
        done.push(`${i + 1}.${s.action} ok`);
      } catch (err) {
        done.push(`${i + 1}.${s.action} FAILED: ${err.message}`);
        break;
      }
    }
    if (snapshot === 'none') return text(done.join('\n'));
    const snap = await callExtensionBridge('snapshot', {maxElements: 60, tabId});
    return text(`${done.join('\n')}\n${formatSnapshot(snap, {mode: snapshot})}`);
  },
);

server.registerTool(
  'pilot_close_tab',
  {description: 'Close one agent tab.', inputSchema: {tabId: tabIdArg}},
  async ({tabId}) => {
    await requireBridge();
    const res = await callExtensionBridge('closeTab', {tabId});
    return text(`closed tab ${res.closedTabId}`);
  },
);

server.registerTool(
  'pilot_close_group',
  {description: 'Close every tab in the agent tab group (never the user\'s tabs).', inputSchema: {}},
  async () => {
    await requireBridge();
    const res = await callExtensionBridge('closeGroup');
    return text(`closed ${res.closedCount ?? 0} tab(s)`);
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
