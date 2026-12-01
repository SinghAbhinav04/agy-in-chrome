const DEFAULT_GROUP_TITLE = 'Antigravity';
const DEFAULT_GROUP_COLOR = 'blue';
const BRIDGE_PORT = 38945;
const BRIDGE_WS_URL = `ws://127.0.0.1:${BRIDGE_PORT}`;

let ws = null;
// Background mode: agent tabs are never brought to the front, so the user can
// keep working in their own tabs while the agent acts (and records) behind them.
let backgroundMode = false;
// Stealth mode: interact like a real person (human typing cadence with randomized
// flight and dwell times, curved mouse movement trajectories, click dwell times,
// and avoidance of programmatic value injection).
let stealthMode = false;
const cursorPositions = new Map(); // tabId -> {x, y}
let reconnectTimer = null;
let keepaliveTimer = null;
const attachedDebugTabs = new Set();

chrome.debugger.onDetach.addListener(source => {
  if (source?.tabId !== undefined) {
    attachedDebugTabs.delete(source.tabId);
    consoleOn.delete(source.tabId);
  }
});

function setBadge(connected) {
  chrome.action
    .setBadgeText({text: connected ? 'ON' : '...'})
    .catch(() => {});
  chrome.action
    .setBadgeBackgroundColor({color: connected ? '#2563EB' : '#64748B'})
    .catch(() => {});
}

// While agy isn't running nothing listens on the port, and Chrome logs every
// failed attempt on the extension's Errors page. Back off (2s -> 15s) so that
// list doesn't flood; reset as soon as a connection succeeds.
let failures = 0;
let nextTryAt = 0;
function backoffMs() {
  return Math.min(2000 * 2 ** failures, 15000);
}

function scheduleReconnect(delayMs = backoffMs()) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWs();
  }, delayMs);
}

const __agyLog = (globalThis.__agyLog = []);
function logBridge(msg) {
  __agyLog.push(`${Date.now()}: ${msg}`);
  if (__agyLog.length > 30) __agyLog.shift();
}

function connectWs() {
  logBridge(`connectWs called (cur=${ws?.readyState})`);
  if (Date.now() < nextTryAt) return;
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  if (probing) return;
  probing = true;
  // Ask quietly first: a refused WebSocket is logged on the extension's
  // Errors page every time, a caught fetch failure is not.
  fetch(`http://127.0.0.1:${BRIDGE_PORT}/health`, {cache: 'no-store'})
    .then(r => r.ok)
    .catch(() => false)
    .then(up => {
      probing = false;
      if (up) openSocket();
      else {
        failures++;
        setBadge(false);
        scheduleReconnect();
      }
    });
}

let probing = false;
function openSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    const socket = new WebSocket(BRIDGE_WS_URL);
    ws = socket;

    socket.onopen = () => {
      socket.__opened = true;
      logBridge('ws open');
      failures = 0;
      nextTryAt = 0;
      setBadge(true);
      socket.send(
        JSON.stringify({
          type: 'hello',
          extensionId: chrome.runtime.id,
          version: chrome.runtime.getManifest().version,
        }),
      );
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      keepaliveTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({type: 'ping'}));
        }
      }, 15000);
    };

    socket.onmessage = async event => {
      let req;
      try {
        req = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!req?.id || !req?.method) return;
      try {
        const result = await dispatchCommand(req.method, req.params || {});
        socket.send(JSON.stringify({id: req.id, ok: true, result}));
      } catch (err) {
        socket.send(
          JSON.stringify({
            id: req.id,
            ok: false,
            error: err?.message || String(err),
          }),
        );
      }
    };

    socket.onclose = ev => {
      logBridge(`ws close code=${ev?.code} reason=${ev?.reason}`);
      if (ws === socket) ws = null;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      setBadge(false);
      // A bridge that was up and went away is usually another agy window
      // taking over the port: retry fast first, then back off.
      if (socket.__opened) {
        failures = 0;
        nextTryAt = 0;
        scheduleReconnect(700);
        return;
      }
      if (!ev?.wasClean) failures++;
      nextTryAt = Date.now() + backoffMs() - 50;
      scheduleReconnect();
    };

    socket.onerror = ev => {
      logBridge(`ws error type=${ev?.type}`);
      try {
        socket.close();
      } catch {}
    };
  } catch (err) {
    logBridge(`ws catch ${err?.message || err}`);
    setBadge(false);
    failures++;
    scheduleReconnect();
  }
}

chrome.alarms.create('agy-pilot-reconnect', {periodInMinutes: 0.4});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'agy-pilot-reconnect') {
    connectWs();
  }
});
chrome.runtime.onStartup.addListener(() => connectWs());
chrome.runtime.onInstalled.addListener(() => connectWs());
// Clicking the icon retries right away, skipping the backoff.
chrome.action.onClicked.addListener(() => {
  failures = 0;
  nextTryAt = 0;
  connectWs();
});
let currentMethod = 'idle';
chrome.tabs.onActivated.addListener(info => {
  logBridge(`tab ${info.tabId} activated during ${currentMethod}`);
  connectWs();
});
connectWs();

async function findGroup(groupTitle = DEFAULT_GROUP_TITLE) {
  const groups = await chrome.tabGroups.query({title: groupTitle});
  return groups[0] ?? null;
}

async function listGroupTabs(groupTitle = DEFAULT_GROUP_TITLE) {
  const group = await findGroup(groupTitle);
  if (!group) {
    return {groupId: null, title: groupTitle, tabs: []};
  }
  const tabs = await chrome.tabs.query({groupId: group.id});
  tabs.sort((a, b) => a.index - b.index);
  return {
    groupId: group.id,
    title: group.title || groupTitle,
    color: group.color,
    windowId: group.windowId,
    tabs: tabs.map(t => ({
      tabId: t.id,
      index: t.index,
      windowId: t.windowId,
      active: t.active,
      url: t.url || t.pendingUrl || '',
      title: t.title || '',
    })),
  };
}

// Resolves as soon as the page DOM is usable (interactive), not when every
// image/ad has finished, which makes navigation-heavy steps much faster.
async function waitForTabReady(tabId, timeoutMs = 10000) {
  const start = Date.now();
  await new Promise(r => setTimeout(r, 80));
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return null;
    if (tab.status === 'complete') return tab;
    const url = tab.url || tab.pendingUrl || '';
    if (/^https?:/.test(url) && !tab.pendingUrl) {
      const res = await chrome.scripting
        .executeScript({target: {tabId}, func: () => document.readyState})
        .catch(() => null);
      const rs = res?.[0]?.result;
      if (rs === 'interactive' || rs === 'complete') return tab;
    }
    await new Promise(r => setTimeout(r, 120));
  }
  return await chrome.tabs.get(tabId).catch(() => null);
}

async function ensureOverlay(tabId, statusText) {
  try {
    await chrome.scripting.executeScript({
      target: {tabId},
      files: ['dom.js', 'overlay.js'],
    });
    if (statusText) {
      await chrome.scripting.executeScript({
        target: {tabId},
        func: msg => window.__agyPilotOverlay?.setStatus(msg),
        args: [statusText],
      });
    }
  } catch {
    // Restricted URLs (chrome://, Chrome Web Store) cannot be scripted.
  }
}

async function openTab(
  url = 'about:blank',
  groupTitle = DEFAULT_GROUP_TITLE,
  color = DEFAULT_GROUP_COLOR,
  active = true,
  session = 'default',
) {
  const existingGroup = await findGroup(groupTitle);
  let targetWindowId = existingGroup?.windowId;
  if (targetWindowId === undefined) {
    const win = await chrome.windows
      .getLastFocused({windowTypes: ['normal']})
      .catch(() => null);
    targetWindowId = win?.id;
  }
  if (targetWindowId === undefined) {
    const allWins = await chrome.windows
      .getAll({windowTypes: ['normal']})
      .catch(() => []);
    targetWindowId = allWins[0]?.id;
  }

  // Open blank, attach the debugger, then load: page-load requests, console
  // errors and dialogs are all captured.
  const tab = await chrome.tabs.create({
    url: 'about:blank',
    active: active && !backgroundMode,
    ...(targetWindowId !== undefined ? {windowId: targetWindowId} : {}),
  });

  const groupId = await chrome.tabs.group({
    tabIds: [tab.id],
    ...(existingGroup
      ? {groupId: existingGroup.id}
      : {createProperties: {windowId: tab.windowId}}),
  });

  await chrome.tabGroups.update(groupId, {
    title: groupTitle,
    color,
    collapsed: false,
  });

  claimTab(tab.id, session);
  await ensureDebugger(tab.id);
  if (url && url !== 'about:blank') {
    await chrome.tabs.update(tab.id, {url});
    // Don't mistake the old about:blank for the loaded page.
    for (let i = 0; i < 20; i++) {
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (!t || t.status === 'loading' || (t.url && t.url !== 'about:blank')) break;
      await sleep(25);
    }
    await waitForTabReady(tab.id);
  }
  const fresh = await chrome.tabs.get(tab.id).catch(() => tab);
  await ensureOverlay(
    tab.id,
    `Tab Group "${groupTitle}" • ${fresh.title || 'Ready'}`,
  );

  return {
    tabId: fresh.id,
    groupId,
    windowId: fresh.windowId,
    url: fresh.url || fresh.pendingUrl || url,
    title: fresh.title || '',
    stealth: stealthMode,
  };
}

// Several agy sessions can share one Chrome. Each session gets its own
// current tab; a tab belongs to the session that opened or last used it, and
// a tab whose session has been quiet for 10 minutes (or is unknown) can be
// adopted by another session.
const tabOwner = new Map(); // tabId -> session
const sessionTab = new Map(); // session -> tabId
const sessionSeen = new Map(); // session -> last command time
const SESSION_IDLE_MS = 10 * 60 * 1000;

function claimTab(tabId, session = 'default') {
  tabOwner.set(tabId, session);
  sessionTab.set(session, tabId);
}

function ownedByOther(tabId, session) {
  const owner = tabOwner.get(tabId);
  if (!owner || owner === session) return false;
  return Date.now() - (sessionSeen.get(owner) || 0) < SESSION_IDLE_MS;
}

async function resolveGroupTab(tabId, groupTitle = DEFAULT_GROUP_TITLE, session = 'default') {
  const info = await listGroupTabs(groupTitle);
  if (tabId !== undefined && tabId !== null) {
    const found = info.tabs.find(t => t.tabId === tabId);
    if (!found) {
      throw new Error(
        `Tab ${tabId} is not inside the "${groupTitle}" tab group.`,
      );
    }
    if (!ownedByOther(found.tabId, session)) claimTab(found.tabId, session);
    return found;
  }
  const mineId = sessionTab.get(session);
  const mine = info.tabs.find(t => t.tabId === mineId);
  if (mine) return mine;
  const free = info.tabs.filter(t => !ownedByOther(t.tabId, session));
  const pick = free.find(t => t.active) || free[free.length - 1];
  if (pick) {
    claimTab(pick.tabId, session);
    return pick;
  }
  return await openTab('about:blank', groupTitle, DEFAULT_GROUP_COLOR, true, session);
}

async function ensureGroup(
  groupTitle = DEFAULT_GROUP_TITLE,
  color = DEFAULT_GROUP_COLOR,
  initialUrl,
  session = 'default',
) {
  const existing = await listGroupTabs(groupTitle);
  if (initialUrl) {
    const opened = await openTab(initialUrl, groupTitle, color, true, session);
    const updated = await listGroupTabs(groupTitle);
    return {opened, ...updated};
  }
  if (existing.tabs.length === 0) {
    const opened = await openTab('about:blank', groupTitle, color, true, session);
    const updated = await listGroupTabs(groupTitle);
    return {opened, ...updated};
  }
  return existing;
}

async function activateTab(tabId, groupTitle = DEFAULT_GROUP_TITLE, session = 'default') {
  const target = await resolveGroupTab(tabId, groupTitle, session);
  const tab = await chrome.tabs.update(target.tabId, {active: true});
  if (tab?.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, {focused: true}).catch(() => {});
  }
  await ensureOverlay(tab.id, `Tab Group "${groupTitle}" • ${tab.title || ''}`);
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url || '',
    title: tab.title || '',
  };
}

async function closeTab(tabId, groupTitle = DEFAULT_GROUP_TITLE, session = 'default') {
  const target = await resolveGroupTab(tabId, groupTitle, session);
  await chrome.tabs.remove(target.tabId);
  attachedDebugTabs.delete(target.tabId);
  return {closedTabId: target.tabId};
}

async function closeGroup(groupTitle = DEFAULT_GROUP_TITLE, session = 'default') {
  const info = await listGroupTabs(groupTitle);
  if (!info.groupId || info.tabs.length === 0) {
    return {closedCount: 0};
  }
  // Never close tabs another agy session is still using.
  const ids = info.tabs.filter(t => !ownedByOther(t.tabId, session)).map(t => t.tabId);
  if (!ids.length) return {closedCount: 0, kept: info.tabs.length};
  for (const id of ids) attachedDebugTabs.delete(id);
  await chrome.tabs.remove(ids);
  const kept = info.tabs.length - ids.length;
  return {closedCount: ids.length, ...(kept ? {kept} : {})};
}

const dialogLog = new Map(); // tabId -> ["confirm: Leave site? (accepted)"]

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Page.javascriptDialogOpening') return;
  const tabId = source.tabId;
  // Agent tabs never get stuck on alert/confirm/prompt/beforeunload popups.
  chrome.debugger
    .sendCommand({tabId}, 'Page.handleJavaScriptDialog', {
      accept: true,
      promptText: params.defaultPrompt || '',
    })
    .catch(() => {});
  const list = dialogLog.get(tabId) || [];
  list.push(`${params.type}: ${String(params.message || '').slice(0, 120)} (accepted)`);
  dialogLog.set(tabId, list.slice(-5));
});

async function injectStealthScripts(tabId) {
  const code = `
    try {
      Object.defineProperty(Object.getPrototypeOf(navigator), 'webdriver', {
        get: () => undefined,
        configurable: true,
      });
    } catch (e) {
      try {
        Object.defineProperty(navigator, 'webdriver', {
          get: () => undefined,
          configurable: true,
        });
      } catch (e2) {}
    }
  `;
  await chrome.debugger
    .sendCommand({tabId}, 'Page.addScriptToEvaluateOnNewDocument', {source: code})
    .catch(() => {});
  await sendCdp(tabId, 'Runtime.evaluate', {expression: code}).catch(() => {});
}

async function ensureDebugger(tabId) {
  if (attachedDebugTabs.has(tabId)) return true;
  try {
    await chrome.debugger.attach({tabId}, '1.3');
    attachedDebugTabs.add(tabId);
    await chrome.debugger.sendCommand({tabId}, 'Page.enable').catch(() => {});
    // Network + browser log capture for pilot_logs (cheap, buffered here).
    // Runtime (console.*) is only enabled on the first console read, because
    // some bot checks look for it.
    await chrome.debugger.sendCommand({tabId}, 'Network.enable').catch(() => {});
    await chrome.debugger.sendCommand({tabId}, 'Log.enable').catch(() => {});
    // Focus emulation makes Chrome keep rendering this tab even when it is in the
    // background or its window is covered, so clicks, screenshots and recordings
    // keep working while the user does something else.
    await chrome.debugger
      .sendCommand({tabId}, 'Emulation.setFocusEmulationEnabled', {enabled: true})
      .catch(() => {});
    if (stealthMode) {
      await injectStealthScripts(tabId);
    }
    return true;
  } catch (err) {
    if (String(err?.message || '').includes('Another debugger')) {
      attachedDebugTabs.add(tabId);
      return true;
    }
    return false;
  }
}

async function sendCdp(tabId, method, params = {}) {
  return await chrome.debugger.sendCommand({tabId}, method, params);
}

const SNAPSHOT_FN = (limit, viewportOnly, query) => {
      const D = window.__agyDom;
      const SEL = D.INTERACTIVE;
      const NATIVE = 'a, button, input, textarea, select, summary, [role], [contenteditable]';
      const words = String(query || '')
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(w => w.length > 1);
      let next = window.__agyNextUid || 1;
      const vh = innerHeight;
      const vw = innerWidth;
      const labels = new Map();
      const items = [];
      let more = false;
      for (const el of D.all(SEL)) {
        const b = D.box(el);
        if (b.width < 2 || b.height < 2) continue;
        const st = (el.ownerDocument.defaultView || window).getComputedStyle(el);
        if (st.visibility === 'hidden' || st.display === 'none') continue;
        if (viewportOnly && !words.length && (b.y + b.height < 0 || b.y > vh || b.x + b.width < 0 || b.x > vw)) continue;
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || '';
        const type = el.getAttribute('type') || '';
        const lab = D.label(el).slice(0, 60);
        if (!lab && !el.matches(NATIVE)) continue; // unlabeled tabindex divs are noise
        // Skip a nested control that just repeats its parent (e.g. <a><button>Buy</button></a>).
        let dup = false;
        for (let p = el.parentElement, i = 0; p && i < 4; p = p.parentElement, i++) {
          if (labels.has(p) && labels.get(p) === lab) {
            dup = true;
            break;
          }
        }
        if (dup) continue;
        let href = tag === 'a' ? el.getAttribute('href') || '' : '';
        if (href && !href.startsWith('javascript:')) {
          try {
            const u = new URL(href, location.href);
            href = u.origin === location.origin ? u.pathname + u.search : u.href;
          } catch {}
        }
        let val = '';
        if (tag === 'select') val = el.selectedOptions?.[0]?.text?.trim() || '';
        else if ((tag === 'input' && !/^(checkbox|radio|submit|button|reset|image|file)$/i.test(type)) || tag === 'textarea')
          val = String(el.value || '');
        const states = [];
        if (/^(checkbox|radio)$/i.test(type)) states.push(el.checked ? 'checked' : 'unchecked');
        else if (el.hasAttribute('aria-checked')) states.push(el.getAttribute('aria-checked') === 'true' ? 'checked' : 'unchecked');
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') states.push('disabled');
        if (el.hasAttribute('aria-expanded')) states.push(el.getAttribute('aria-expanded') === 'true' ? 'expanded' : 'collapsed');
        if (el.getAttribute('aria-selected') === 'true') states.push('selected');
        let score = 0;
        if (words.length) {
          const hay = `${tag} ${type} ${role} ${lab} ${href} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('name') || ''}`.toLowerCase();
          score = words.filter(w => hay.includes(w)).length;
          if (!score) continue;
        }
        // Keep the same uid for an element across snapshots so diffs stay small
        // and earlier uids remain valid.
        let uid = el.getAttribute('data-agy-uid');
        if (!uid) {
          uid = `e${next++}`;
          el.setAttribute('data-agy-uid', uid);
        }
        labels.set(el, lab);
        items.push({uid, tag, type, role, label: lab, href: href.slice(0, 80), value: val.slice(0, 40), state: states.join(','), score});
        if (!words.length && items.length >= limit) {
          more = true;
          break;
        }
      }
      window.__agyNextUid = next;
      let out = items;
      if (words.length) out = items.sort((a, b) => b.score - a.score).slice(0, limit);
      return {
        title: document.title,
        url: location.href,
        elements: out.map(({score, ...e}) => e),
        ...(words.length ? {matches: items.length} : {}),
        ...(more ? {more: true} : {}),
      };
    };

// Cross-origin iframes (payment fields, embedded forms) are separate documents
// the top page can't read, so they are scripted one frame at a time. Only
// frames directly inside the page are handled.
async function crossOriginFrames(tabId) {
  const res = await chrome.scripting
    .executeScript({
      target: {tabId, allFrames: true},
      func: () => {
        if (window === top) return null;
        try {
          void parent.document;
          return null; // same-origin: already covered by the top page walk
        } catch {}
        if (parent !== top) return null;
        return {href: location.href, title: document.title, w: innerWidth, h: innerHeight};
      },
    })
    .catch(() => []);
  return res
    .filter(r => r.result && r.result.w > 4 && r.result.h > 4)
    .map(r => ({frameId: r.frameId, ...r.result}))
    .slice(0, 8);
}

async function frameOffset(tabId, fr) {
  return await execIn(
    tabId,
    (href, w, h) => {
      const D = window.__agyDom;
      let origin = '';
      try {
        origin = new URL(href).origin;
      } catch {}
      let best = null;
      let bestScore = -1;
      for (const f of D.all('iframe, frame')) {
        let same = false;
        try {
          same = Boolean(f.contentDocument);
        } catch {}
        if (same) continue;
        let score = 0;
        try {
          const src = new URL(f.src, location.href);
          if (src.origin === origin) score += 2;
          if (href.startsWith(src.href)) score += 1;
        } catch {}
        if (Math.abs(f.clientWidth - w) <= 1 && Math.abs(f.clientHeight - h) <= 1) score += 2;
        if (score > bestScore) {
          bestScore = score;
          best = f;
        }
      }
      if (!best) return null;
      const b = D.box(best);
      return {x: b.x + best.clientLeft, y: b.y + best.clientTop};
    },
    [fr.href, fr.w, fr.h],
  );
}

async function frameSnapshot(tabId, fr, limit, query) {
  await chrome.scripting.executeScript({target: {tabId, frameIds: [fr.frameId]}, files: ['dom.js']}).catch(() => {});
  const res = await chrome.scripting
    .executeScript({target: {tabId, frameIds: [fr.frameId]}, func: SNAPSHOT_FN, args: [limit, false, query || '']})
    .catch(() => null);
  const r = res?.[0]?.result;
  if (!r) return null;
  r.elements = r.elements.map(e => ({...e, uid: `f${fr.frameId}:${e.uid}`}));
  return r;
}

const hostOf = href => {
  try {
    return new URL(href).host;
  } catch {
    return href.slice(0, 40);
  }
};

async function buildPageSnapshot(tabId, maxElements = 80, viewportOnly = false, query = '', frame = null) {
  await ensureOverlay(tabId);
  for (let i = 0; i < 10; i++) {
    const pending = await execIn(tabId, () => window.__agyDom?.framesPending() || 0).catch(() => 0);
    if (!pending) break;
    await sleep(100);
  }
  if (frame) {
    // Controls of one cross-origin iframe (uid "f7" from a snapshot line).
    const id = Number(String(frame).replace(/^f/, ''));
    const fr = (await crossOriginFrames(tabId)).find(f => f.frameId === id);
    if (!fr) throw new Error(`Frame ${frame} not found (take a new snapshot).`);
    const r = await frameSnapshot(tabId, fr, maxElements, query);
    if (!r) throw new Error(`Frame ${frame} can't be scripted.`);
    return {...r, title: `[frame ${hostOf(fr.href)}] ${r.title}`};
  }
  const [{result}] = await chrome.scripting.executeScript({
    target: {tabId},
    func: SNAPSHOT_FN,
    args: [maxElements, Boolean(viewportOnly), query || ''],
  });
  // One summary line per cross-origin iframe (keeps snapshots short); a query
  // also searches inside them.
  for (const fr of await crossOriginFrames(tabId)) {
    const r = await frameSnapshot(tabId, fr, query ? maxElements : 200, query);
    if (!r || !result) continue;
    if (query) {
      result.elements.push(...r.elements);
      result.matches = (result.matches || 0) + (r.matches || 0);
    } else if (r.elements.length) {
      result.elements.push({
        uid: `f${fr.frameId}`,
        tag: 'iframe',
        type: '',
        role: '',
        label: `${hostOf(fr.href)}${fr.title ? ` - ${fr.title.slice(0, 30)}` : ''}`,
        href: '',
        value: '',
        state: `${r.elements.length}${r.more ? '+' : ''} controls; pilot_snapshot frame=f${fr.frameId}`,
      });
    }
  }
  const dialogs = dialogLog.get(tabId);
  if (dialogs?.length && result) {
    result.dialogs = dialogs;
    dialogLog.delete(tabId);
  }
  return result;
}

const LOCATE_FN = async (u, sel, txt, px, py, lbl, doClickAnim, attrName, forInput, instant) => {
      const D = window.__agyDom;
      window.__agyInstant = instant;
      let el = null;
      let point = null;
      if (u) el = D.byUid(u);
      if (!el && sel) {
        try {
          el = D.one(sel);
        } catch {}
      }
      if (!el && txt) {
        const needle = txt.trim().toLowerCase();
        const list = D.all(`${D.INTERACTIVE}, label, [aria-label], [title]`).filter(n => {
          const b = D.box(n);
          return b.width > 1 && b.height > 1;
        });
        const name = n => D.label(n).toLowerCase();
        el = list.find(n => name(n) === needle) || list.find(n => name(n).includes(needle)) || null;
      }
      if (el && forInput && el.tagName === 'LABEL' && el.control) el = el.control;
      if (!el && typeof px === 'number' && typeof py === 'number') {
        point = {x: px, y: py};
        el = D.atPoint(px, py);
      }
      if (!el && !point) {
        // Offer the closest controls so the model can retry without a new snapshot.
        const words = String(txt || sel || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1);
        let next = window.__agyNextUid || 1;
        const scored = [];
        for (const n of D.all(D.INTERACTIVE)) {
          const b = D.box(n);
          if (b.width < 2 || b.height < 2) continue;
          const name = D.label(n).slice(0, 50);
          if (!name) continue;
          const lower = name.toLowerCase();
          const score = words.filter(w => lower.includes(w)).length;
          if (words.length && !score) continue;
          let id = n.getAttribute('data-agy-uid');
          if (!id) {
            id = `e${next++}`;
            n.setAttribute('data-agy-uid', id);
          }
          scored.push({score, line: `[${id}] ${n.getAttribute('role') || n.tagName.toLowerCase()} "${name}"`});
        }
        window.__agyNextUid = next;
        scored.sort((a, b) => b.score - a.score);
        return {found: false, near: scored.slice(0, 5).map(x => x.line), stale: Boolean(u)};
      }

      if (el && attrName) {
        D.all(`[${attrName}]`).forEach(n => n.removeAttribute(attrName));
        el.setAttribute(attrName, '1');
      }
      let scrolled = false;
      if (el && !point) {
        const pre = D.box(el);
        if (pre.y < 0 || pre.y + pre.height > innerHeight || pre.x < 0 || pre.x + pre.width > innerWidth) {
          el.scrollIntoView({behavior: 'instant', block: 'center', inline: 'center'});
          scrolled = true;
          // No in-page timer here: background tabs throttle them to ~1s, and
          // the instant scroll has already updated layout.
        }
      }
      const b = point
        ? {x: point.x, y: point.y, width: 0, height: 0, cx: point.x, cy: point.y}
        : D.box(el);
      const tag = el ? el.tagName.toLowerCase() : '';
      const type = el?.type || '';
      const role = el?.getAttribute?.('role') || '';
      const kind = !el
        ? 'other'
        : tag === 'select'
          ? 'select'
          : (tag === 'input' && /^(checkbox|radio)$/i.test(type)) || /^(checkbox|radio|switch|menuitemcheckbox)$/.test(role)
            ? 'check'
            : tag === 'textarea' || (tag === 'input' && !/^(button|submit|reset|image|file|range|color)$/i.test(type))
              ? 'text'
              : el.isContentEditable
                ? 'editable'
                : 'other';
      const elLabel = (el ? D.label(el) : '').slice(0, 40) || tag || `${px},${py}`;
      const textLabel = lbl || elLabel;
      if (window.__agyPilotOverlay) {
        const rect = point ? null : b;
        if (doClickAnim) await window.__agyPilotOverlay.clickAt(b.cx, b.cy, textLabel, rect);
        else await window.__agyPilotOverlay.moveTo(b.cx, b.cy, textLabel, 200, rect);
      }
      return {
        found: true,
        rect: b,
        tag,
        type,
        kind,
        scrolled,
        label: elLabel,
        options: tag === 'select' ? Array.from(el.options).slice(0, 40).map(o => o.text.trim()) : undefined,
        checked:
          kind === 'check' ? ('checked' in el ? el.checked : el.getAttribute('aria-checked') === 'true') : undefined,
        // Likely to load a new page: a real link or a form submit button.
        nav: (() => {
          const a = el.closest?.('a[href]');
          if (a) {
            const h = a.getAttribute('href') || '';
            return !h.startsWith('#') && !/^javascript:/i.test(h) && a.target !== '_blank' && !a.hasAttribute('download');
          }
          const btn = el.closest?.('button, input[type="submit"], input[type="image"]');
          return Boolean(btn?.form && (btn.type || 'submit') === 'submit');
        })(),
      };
    };

function locateArgs({uid, selector, text, x, y, label, clickAnim, markAttr, forInput}, instant) {
  return [
    uid || null,
    selector || null,
    text || null,
    typeof x === 'number' ? x : null,
    typeof y === 'number' ? y : null,
    label || null,
    Boolean(clickAnim),
    markAttr || null,
    Boolean(forInput),
    instant,
  ];
}

async function locateInFrame(tabId, fr, opts, instant) {
  await chrome.scripting.executeScript({target: {tabId, frameIds: [fr.frameId]}, files: ['dom.js']}).catch(() => {});
  const res = await chrome.scripting
    .executeScript({target: {tabId, frameIds: [fr.frameId]}, func: LOCATE_FN, args: locateArgs(opts, true)})
    .catch(() => null);
  const result = res?.[0]?.result;
  if (!result?.found) return null;
  const off = await frameOffset(tabId, fr);
  if (!off) return null;
  const r = result.rect;
  result.rect = {x: r.x + off.x, y: r.y + off.y, width: r.width, height: r.height, cx: r.cx + off.x, cy: r.cy + off.y};
  result.frameId = fr.frameId;
  if (!instant) {
    await execIn(tabId, (x, y, l) => window.__agyPilotOverlay?.moveTo(x, y, l, 200), [result.rect.cx, result.rect.cy, result.label]).catch(
      () => {},
    );
  }
  return result;
}

async function locateAndAnimate(tabId, opts) {
  const instant = backgroundMode && !recordings.has(tabId);
  const m = /^f(\d+):(e\d+)$/.exec(opts.uid || '');
  if (m) {
    const fr = (await crossOriginFrames(tabId)).find(f => f.frameId === Number(m[1]));
    const r = fr && (await locateInFrame(tabId, fr, {...opts, uid: m[2]}, instant));
    if (!r) throw new Error(`Not found: uid ${opts.uid} (the frame changed; take a new snapshot).`);
    return r;
  }
  await ensureOverlay(tabId);
  const [{result}] = await chrome.scripting.executeScript({
    target: {tabId},
    func: LOCATE_FN,
    args: locateArgs(opts, instant),
  });
  if (!result?.found && !opts.uid && (opts.text || opts.selector)) {
    // Not on the page itself: try cross-origin iframes (card fields, embedded forms).
    for (const fr of await crossOriginFrames(tabId)) {
      const r = await locateInFrame(tabId, fr, opts, instant);
      if (r) return r;
    }
  }
  if (!result?.found) {
    const {uid, selector, text} = opts;
    const what = uid ? `uid ${uid}` : selector ? `selector ${selector}` : `text "${text}"`;
    const hint = uid ? ' (uids reset when the page changes)' : '';
    const near = result?.near?.length ? ` Closest: ${result.near.join(' | ')}` : ' Run pilot_snapshot.';
    throw new Error(`Not found: ${what}${hint}.${near}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Trusted input through CDP (works on background tabs, never moves the user's
// real mouse or keyboard).
// ---------------------------------------------------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const MOD_BITS = {alt: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, win: 4, windows: 4, shift: 8};
function modBits(mods) {
  return String(mods || '')
    .toLowerCase()
    .split('+')
    .reduce((m, k) => m | (MOD_BITS[k.trim()] || 0), 0);
}

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}
function randomInt(min, max) {
  return Math.floor(randomBetween(min, max + 1));
}
function randomGaussian(mean, stdev) {
  const u = 1 - Math.random();
  const v = Math.random();
  const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  return mean + z * stdev;
}

const hoverActive = new Set(); // tabs whose pointer was left over a hover target

async function stealthMouseMove(tabId, targetX, targetY) {
  const cur = cursorPositions.get(tabId) || {
    x: Math.max(100, Math.round(targetX - randomBetween(120, 220))),
    y: Math.max(100, Math.round(targetY - randomBetween(80, 180))),
  };
  const startX = cur.x;
  const startY = cur.y;
  const dx = targetX - startX;
  const dy = targetY - startY;
  const dist = Math.hypot(dx, dy);

  if (dist < 4) {
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {type: 'mouseMoved', x: Math.round(targetX), y: Math.round(targetY)});
    cursorPositions.set(tabId, {x: targetX, y: targetY});
    return;
  }

  const steps = Math.min(20, Math.max(5, Math.floor(dist / 25)));
  const curveDeviation = (Math.random() - 0.5) * Math.min(dist * 0.35, 70);
  const midX = (startX + targetX) / 2 - (dy / dist) * curveDeviation;
  const midY = (startY + targetY) / 2 + (dx / dist) * curveDeviation;

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = 1 - Math.pow(1 - t, 3);
    const inv = 1 - ease;
    let x = inv * inv * startX + 2 * inv * ease * midX + ease * ease * targetX;
    let y = inv * inv * startY + 2 * inv * ease * midY + ease * ease * targetY;

    if (i < steps) {
      x += (Math.random() - 0.5) * 1.5;
      y += (Math.random() - 0.5) * 1.5;
    }
    x = Math.round(x);
    y = Math.round(y);

    await sendCdp(tabId, 'Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
    await sleep(randomInt(6, 15));
  }

  cursorPositions.set(tabId, {x: targetX, y: targetY});
}

async function mouseClick(tabId, x, y, {button = 'left', clicks = 1, modifiers = 0, stealth = false} = {}) {
  const isStealth = Boolean(stealth || stealthMode);
  if (isStealth) {
    await withFrames(tabId, async () => {
      await stealthMouseMove(tabId, x, y);
    });
    await sleep(randomInt(35, 75));
  } else if (!backgroundMode || pumpDepth.has(tabId) || recordings.has(tabId)) {
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {type: 'mouseMoved', x, y, modifiers});
    cursorPositions.set(tabId, {x, y});
  }

  for (let n = 1; n <= clicks; n++) {
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button, clickCount: n, modifiers});
    if (isStealth) {
      await sleep(Math.max(35, Math.min(110, Math.round(randomGaussian(65, 18)))));
    }
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button, clickCount: n, modifiers});
    if (isStealth && n < clicks) {
      await sleep(Math.max(50, Math.min(130, Math.round(randomGaussian(80, 20)))));
    }
  }

  if (isStealth) {
    await sleep(randomInt(30, 60));
  }
}

const KEY_DEFS = {
  enter: ['Enter', 'Enter', 13, '\r'],
  return: ['Enter', 'Enter', 13, '\r'],
  tab: ['Tab', 'Tab', 9],
  escape: ['Escape', 'Escape', 27],
  esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8],
  delete: ['Delete', 'Delete', 46],
  space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38],
  arrowdown: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37],
  arrowright: ['ArrowRight', 'ArrowRight', 39],
  up: ['ArrowUp', 'ArrowUp', 38],
  down: ['ArrowDown', 'ArrowDown', 40],
  left: ['ArrowLeft', 'ArrowLeft', 37],
  right: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36],
  end: ['End', 'End', 35],
  pageup: ['PageUp', 'PageUp', 33],
  pagedown: ['PageDown', 'PageDown', 34],
  insert: ['Insert', 'Insert', 45],
};
const EDIT_COMMANDS = {a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo'};

function keyDef(name) {
  const k = name.toLowerCase();
  if (KEY_DEFS[k]) return KEY_DEFS[k];
  if (/^f([1-9]|1[0-2])$/.test(k)) return [k.toUpperCase(), k.toUpperCase(), 111 + Number(k.slice(1))];
  if (name.length === 1) {
    const up = name.toUpperCase();
    const code = /[a-z]/i.test(name) ? `Key${up}` : /\d/.test(name) ? `Digit${name}` : '';
    return [name, code, /[a-z0-9]/i.test(name) ? up.charCodeAt(0) : 0, name];
  }
  return [name, name, 0];
}

async function pressCombo(tabId, combo, {stealth = false} = {}) {
  const isStealth = Boolean(stealth || stealthMode);
  const parts = combo.split('+').filter(Boolean);
  const main = parts.pop() || combo;
  const modifiers = modBits(parts.join('+'));
  let [key, code, keyCode, txt] = keyDef(main);
  if (modifiers & 8 && key.length === 1) {
    key = key.toUpperCase();
    if (txt) txt = txt.toUpperCase();
  }
  const text = modifiers & 7 ? undefined : txt; // ctrl/alt/meta combos type nothing
  const cmd = modifiers & 6 ? EDIT_COMMANDS[main.toLowerCase()] : undefined;
  const base = {key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers};
  const down = {type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? {text, unmodifiedText: text} : {})};
  try {
    await sendCdp(tabId, 'Input.dispatchKeyEvent', {...down, ...(cmd ? {commands: [cmd]} : {})});
  } catch {
    await sendCdp(tabId, 'Input.dispatchKeyEvent', down);
  }
  if (isStealth) {
    await sleep(Math.max(30, Math.min(90, Math.round(randomGaussian(50, 12)))));
  }
  await sendCdp(tabId, 'Input.dispatchKeyEvent', {type: 'keyUp', ...base});
}

async function pressKeys(tabId, keys, repeat = 1, {stealth = false} = {}) {
  const isStealth = Boolean(stealth || stealthMode);
  const combos = String(keys).trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < repeat; i++) {
    for (const c of combos) {
      await pressCombo(tabId, c, {stealth: isStealth});
      if (isStealth) await sleep(randomInt(35, 75));
    }
    if (isStealth && i < repeat - 1) await sleep(randomInt(60, 120));
  }
}

async function typeText(tabId, value, perKey, {stealth = false} = {}) {
  const isStealth = Boolean(stealth || stealthMode);
  if (!perKey && !isStealth) {
    await sendCdp(tabId, 'Input.insertText', {text: value});
    return;
  }
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\n') {
      await pressCombo(tabId, 'Enter', {stealth: isStealth});
    } else {
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {type: 'keyDown', key: ch, text: ch, unmodifiedText: ch});
      if (isStealth) {
        const dwell = Math.max(30, Math.min(85, Math.round(randomGaussian(50, 12))));
        await sleep(dwell);
      }
      await sendCdp(tabId, 'Input.dispatchKeyEvent', {type: 'keyUp', key: ch});
    }

    if (isStealth && i < value.length - 1) {
      let flight = Math.max(40, Math.min(180, Math.round(randomGaussian(85, 25))));
      if (ch === ' ') {
        flight += randomInt(35, 90);
      } else if (/[.,!?;:]/.test(ch)) {
        flight += randomInt(50, 130);
      } else if (/[A-Z]/.test(ch)) {
        flight += randomInt(20, 50);
      }
      if (Math.random() < 0.04) {
        flight += randomInt(100, 200);
      }
      await sleep(flight);
    }
  }
}

function normalizeUrl(url) {
  const u = String(url || '').trim();
  if (!u || /^[a-z][a-z0-9+.-]*:/i.test(u)) return u || 'about:blank';
  return `https://${u}`;
}

// Main-frame navigation state per tab, fed by CDP page events, so actions
// can wait for the page they caused instead of guessing with sleeps.
const nav = new Map(); // tabId -> {started, committed, stopped, same}
const mainFrame = new Map(); // tabId -> frameId
const navOf = tabId => {
  if (!nav.has(tabId)) nav.set(tabId, {});
  return nav.get(tabId);
};
function resetNav(tabId) {
  nav.set(tabId, {});
}

// After an action: if it started a main-frame navigation, wait for the new
// page; otherwise return after a short look. likelyNav widens the look for
// links and submit buttons, whose navigation can start late on hidden tabs.
async function settle(tabId, likelyNav = false) {
  const lookUntil = Date.now() + (likelyNav ? 500 : 60);
  for (;;) {
    await sleep(25);
    const n = navOf(tabId);
    if (n.started || n.committed) break;
    if (Date.now() >= lookUntil) return;
  }
  const end = Date.now() + 10000;
  const softEnd = Date.now() + 1500;
  for (;;) {
    const n = navOf(tabId);
    if (n.committed) {
      await waitForTabReady(tabId, Math.max(0, end - Date.now()));
      return;
    }
    // Same-document change, download, or a cancelled navigation.
    if (n.same || n.stopped) return;
    if (Date.now() > softEnd) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (t?.status !== 'loading') return;
    }
    if (Date.now() > end) return;
    await sleep(30);
  }
}

// ---------------------------------------------------------------------------
// Console + network capture (pilot_logs), drag data, cleared when the tab
// navigates to another site.
// ---------------------------------------------------------------------------
const consoleLog = new Map(); // tabId -> [{level, text}]
const netLog = new Map(); // tabId -> Map(requestId -> entry)
const consoleOn = new Set();
const dragData = new Map();
const tabOrigin = new Map();

function pushConsole(tabId, level, text) {
  const list = consoleLog.get(tabId) || [];
  list.push({level, text: String(text).slice(0, 400)});
  if (list.length > 400) list.splice(0, list.length - 400);
  consoleLog.set(tabId, list);
}
function netOf(tabId) {
  let m = netLog.get(tabId);
  if (!m) netLog.set(tabId, (m = new Map()));
  return m;
}
const argText = a =>
  a.type === 'string' ? a.value : a.value !== undefined ? JSON.stringify(a.value) : a.description || a.type;

chrome.debugger.onEvent.addListener((source, method, p) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  switch (method) {
    case 'Input.dragIntercepted':
      dragData.set(tabId, p.data);
      break;
    case 'Runtime.consoleAPICalled':
      pushConsole(tabId, p.type, (p.args || []).map(argText).join(' '));
      break;
    case 'Runtime.exceptionThrown': {
      const d = p.exceptionDetails || {};
      pushConsole(tabId, 'exception', d.exception?.description || d.text);
      break;
    }
    case 'Log.entryAdded':
      pushConsole(tabId, p.entry.level, `${p.entry.text}${p.entry.url ? ` (${p.entry.url})` : ''}`);
      break;
    case 'Network.requestWillBeSent': {
      const m = netOf(tabId);
      m.set(p.requestId, {method: p.request.method, url: p.request.url, type: (p.type || '').toLowerCase(), status: 'pending'});
      if (m.size > 500) m.delete(m.keys().next().value);
      break;
    }
    case 'Network.responseReceived': {
      const e = netOf(tabId).get(p.requestId);
      if (e) {
        e.status = p.response.status;
        e.mime = p.response.mimeType;
      }
      break;
    }
    case 'Network.loadingFinished': {
      const e = netOf(tabId).get(p.requestId);
      if (e) e.size = p.encodedDataLength;
      break;
    }
    case 'Network.loadingFailed': {
      const e = netOf(tabId).get(p.requestId);
      if (e) e.status = p.canceled ? 'canceled' : `failed ${p.errorText}`;
      break;
    }
    case 'Page.frameRequestedNavigation':
    case 'Page.frameStartedLoading':
      if (!mainFrame.has(tabId) || p.frameId === mainFrame.get(tabId)) navOf(tabId).started = true;
      break;
    case 'Page.navigatedWithinDocument':
      if (p.frameId === mainFrame.get(tabId)) navOf(tabId).same = true;
      break;
    case 'Page.frameStoppedLoading':
      if (p.frameId === mainFrame.get(tabId) && navOf(tabId).started && !navOf(tabId).committed) navOf(tabId).stopped = true;
      break;
    case 'Page.frameNavigated': {
      if (p.frame.parentId) break;
      mainFrame.set(tabId, p.frame.id);
      navOf(tabId).committed = true;
      let origin = '';
      try {
        origin = new URL(p.frame.url).origin;
      } catch {}
      if (tabOrigin.has(tabId) && tabOrigin.get(tabId) !== origin) {
        consoleLog.delete(tabId);
        netLog.delete(tabId);
      }
      tabOrigin.set(tabId, origin);
      break;
    }
  }
});

async function execIn(tabId, func, args = [], frameId = null) {
  const target = frameId == null ? {tabId} : {tabId, frameIds: [frameId]};
  const [{result}] = await chrome.scripting.executeScript({target, func, args});
  return result;
}


function focusProps() {
  return backgroundMode ? {} : {active: true};
}

// Foreground mode: bring the agent tab to the front so the user can watch.
// Background mode: leave the user's tab alone and keep the agent tab rendering
// through the debugger (focus emulation) instead.
async function prepTab(tabId) {
  if (backgroundMode) {
    await ensureDebugger(tabId);
  } else {
    await chrome.tabs.update(tabId, {active: true});
  }
}

// ---------------------------------------------------------------------------
// Background tab recording (CDP screencast)
// Frames come from Page.startScreencast on the agent tab itself, not from the
// screen, so whatever the user does in other tabs or windows never shows up in
// the recording and never interrupts it. JPEG frames stream to the MCP server
// over the bridge socket; the server writes them to disk and encodes the video.
// ---------------------------------------------------------------------------
const recordings = new Map(); // tabId -> {recId, opts, frames}
const frameWaiters = new Map(); // tabId -> resolve, for screenshot frame pumping
const pumpDepth = new Map(); // tabId -> nesting count

// A background tab gets almost no rendering frames, and Chrome ties mouse
// moves, rAF and captures to frames, so each can stall ~1s. A tiny screencast
// makes Chrome render the tab continuously while fn runs. A running recording
// already does this.
async function withFrames(tabId, fn) {
  if (!backgroundMode || recordings.has(tabId)) return await fn();
  const depth = pumpDepth.get(tabId) || 0;
  pumpDepth.set(tabId, depth + 1);
  if (depth === 0) {
    const first = new Promise(r => {
      frameWaiters.set(tabId, r);
      setTimeout(r, 600);
    });
    await sendCdp(tabId, 'Page.startScreencast', {format: 'jpeg', quality: 1, maxWidth: 32, maxHeight: 32}).catch(() => {});
    await first;
    frameWaiters.delete(tabId);
  }
  try {
    return await fn();
  } finally {
    const d = (pumpDepth.get(tabId) || 1) - 1;
    if (d <= 0) {
      pumpDepth.delete(tabId);
      await sendCdp(tabId, 'Page.stopScreencast').catch(() => {});
    } else pumpDepth.set(tabId, d);
  }
}

async function startScreencast(tabId, opts) {
  await chrome.debugger.sendCommand({tabId}, 'Page.startScreencast', {
    format: 'jpeg',
    quality: opts.quality,
    maxWidth: opts.maxWidth,
    maxHeight: opts.maxHeight,
    everyNthFrame: opts.everyNthFrame,
  });
}

async function setRecBadge(tabId, on) {
  await chrome.scripting
    .executeScript({
      target: {tabId},
      func: v => window.__agyPilotOverlay?.setRecording?.(v),
      args: [on],
    })
    .catch(() => {});
}

function sendBridgeEvent(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method !== 'Page.screencastFrame') return;
  const tabId = source.tabId;
  chrome.debugger
    .sendCommand({tabId}, 'Page.screencastFrameAck', {sessionId: params.sessionId})
    .catch(() => {});
  frameWaiters.get(tabId)?.();
  const rec = recordings.get(tabId);
  if (!rec) return;
  // Chrome can push 60+ frames/s. Keep at most ~2x the output fps, but always
  // keep the newest frame so the video never ends on a stale picture.
  const now = Date.now();
  rec.pending = {data: params.data, ts: now};
  const wait = rec.gap - (now - rec.lastSent);
  if (wait <= 0) flushFrame(rec);
  else if (!rec.timer) rec.timer = setTimeout(() => flushFrame(rec), wait);
});

function flushFrame(rec) {
  clearTimeout(rec.timer);
  rec.timer = null;
  if (!rec.pending) return;
  sendBridgeEvent({type: 'frame', recId: rec.recId, ts: rec.pending.ts, data: rec.pending.data});
  rec.pending = null;
  rec.lastSent = Date.now();
  rec.frames++;
}

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  const rec = recordings.get(tabId);
  if (!rec || info.status !== 'complete') return;
  // A navigation drops the overlay and, on a process swap, can stop the screencast.
  await ensureOverlay(tabId);
  if (rec.opts.badge) await setRecBadge(tabId, true);
  await startScreencast(tabId, rec.opts).catch(() => {});
});

chrome.tabs.onRemoved.addListener(tabId => {
  const owner = tabOwner.get(tabId);
  tabOwner.delete(tabId);
  if (owner && sessionTab.get(owner) === tabId) sessionTab.delete(owner);
  nav.delete(tabId);
  mainFrame.delete(tabId);
  const rec = recordings.get(tabId);
  if (!rec) return;
  recordings.delete(tabId);
  sendBridgeEvent({type: 'recordEnded', recId: rec.recId, reason: 'tab closed'});
});

chrome.debugger.onDetach.addListener(source => {
  const rec = recordings.get(source?.tabId);
  if (!rec) return;
  recordings.delete(source.tabId);
  sendBridgeEvent({type: 'recordEnded', recId: rec.recId, reason: 'debugger detached'});
});

async function recordStart(tabId, params) {
  if (recordings.has(tabId)) {
    throw new Error(`Tab ${tabId} is already being recorded (${recordings.get(tabId).recId}).`);
  }
  if (!(await ensureDebugger(tabId))) {
    throw new Error('Could not attach chrome.debugger to the tab for recording.');
  }
  const opts = {
    quality: params.quality ?? 70,
    maxWidth: params.maxWidth ?? 1280,
    maxHeight: params.maxHeight ?? 1280,
    everyNthFrame: params.everyNthFrame ?? 1,
    badge: params.badge !== false,
  };
  recordings.set(tabId, {
    recId: params.recId,
    opts,
    frames: 0,
    gap: 1000 / (2 * Math.max(1, params.fps ?? 15)),
    lastSent: 0,
    pending: null,
    timer: null,
  });
  await ensureOverlay(tabId);
  if (opts.badge) await setRecBadge(tabId, true);
  try {
    await startScreencast(tabId, opts);
  } catch (err) {
    recordings.delete(tabId);
    throw err;
  }
  return {recId: params.recId, tabId};
}

async function recordStop(recId) {
  for (const [tabId, rec] of recordings) {
    if (recId && rec.recId !== recId) continue;
    flushFrame(rec);
    recordings.delete(tabId);
    await chrome.debugger.sendCommand({tabId}, 'Page.stopScreencast').catch(() => {});
    if (rec.opts.badge) await setRecBadge(tabId, false);
    return {recId: rec.recId, tabId, frames: rec.frames};
  }
  return {recId, frames: 0, missing: true};
}

// ---------------------------------------------------------------------------
// Screenshots (also work on background tabs, via CDP)
// ---------------------------------------------------------------------------
async function shrinkImage(base64, format, maxWidth, quality = 0.6) {
  const bin = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  const bmp = await createImageBitmap(new Blob([bin], {type: `image/${format}`}));
  const k = Math.min(1, maxWidth / bmp.width);
  const w = Math.round(bmp.width * k);
  const h = Math.round(bmp.height * k);
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const buf = new Uint8Array(await (await canvas.convertToBlob({type: 'image/jpeg', quality})).arrayBuffer());
  let str = '';
  for (let i = 0; i < buf.length; i += 0x8000) str += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return {base64: btoa(str), imgWidth: w};
}

async function takeScreenshot(tabId, params) {
  const format = params.format === 'png' ? 'png' : 'jpeg';
  const hasDbg = await ensureDebugger(tabId);
  if (!hasDbg) {
    await chrome.tabs.update(tabId, {active: true});
    const tab = await chrome.tabs.get(tabId);
    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format,
      ...(format === 'jpeg' ? {quality: params.quality ?? 80} : {}),
    });
    return {base64: dataUrl.split(',')[1], format};
  }

  // Work out the clip in CSS pixels: an element, the full page, or the viewport.
  let target = null;
  if (params.uid || params.selector) {
    await ensureOverlay(tabId);
    const [{result}] = await chrome.scripting.executeScript({
      target: {tabId},
      func: (u, sel) => {
        const D = window.__agyDom;
        const el = u ? D.byUid(u) : D.one(sel);
        if (!el) return null;
        el.scrollIntoView({block: 'center', inline: 'center'});
        const r = D.box(el);
        return {x: r.x + window.scrollX, y: r.y + window.scrollY, width: r.width, height: r.height};
      },
      args: [params.uid || null, params.selector || null],
    });
    if (!result) throw new Error('Screenshot target element not found. Run pilot_snapshot first.');
    target = result;
  }
  const metrics = await sendCdp(tabId, 'Page.getLayoutMetrics');

  const vv = metrics.cssVisualViewport || metrics.visualViewport;
  const dprRes = await chrome.scripting
    .executeScript({target: {tabId}, func: () => window.devicePixelRatio})
    .catch(() => null);
  const dpr = dprRes?.[0]?.result || 1;
  let clip;
  const region = Array.isArray(params.region) && params.region.length === 4 ? params.region : null;
  if (region) {
    const [x0, y0, x1, y1] = region;
    clip = {x: vv.pageX + Math.min(x0, x1), y: vv.pageY + Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0)};
    target = clip;
  } else if (target) {
    clip = target;
  } else if (params.fullPage) {
    const cs = metrics.cssContentSize || metrics.contentSize;
    clip = {x: 0, y: 0, width: cs.width, height: Math.min(cs.height, 16000)};
  } else {
    clip = {x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight};
  }
  const maxWidth = params.maxWidth || 0;
  // Regions are zoomed: re-rendered at up to 4x so small UI is readable.
  const scale = region
    ? Math.min(2, Math.max(1, (maxWidth || 900) / (clip.width * dpr)))
    : maxWidth
      ? Math.min(1, maxWidth / (clip.width * dpr))
      : 1;
  const setHud = visible =>
    chrome.scripting
      .executeScript({
        target: {tabId},
        func: v => {
          const h = document.getElementById('__agy_pilot_hud_host__');
          if (h) h.style.visibility = v ? 'visible' : 'hidden';
        },
        args: [visible],
      })
      .catch(() => {});
  if (params.clean) await setHud(false);
  // A hidden tab barely produces frames, so a capture can wait seconds for
  // one. A tiny screencast makes Chrome render it right away (a running
  // recording already does this).
  return await withFrames(tabId, async () => { try {
    const shot = s =>
      sendCdp(tabId, 'Page.captureScreenshot', {
        format,
        ...(format === 'jpeg' ? {quality: params.quality ?? 80} : {}),
        // A plain viewport shot needs no clip; a clip is only for elements,
        // regions, full pages, or scaling.
        ...(target || params.fullPage || s !== 1 ? {clip: {...clip, scale: s}} : {}),
        captureBeyondViewport: Boolean(params.fullPage || (target && !region)),
      });
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('capture timeout')), 8000));
    // Upscaled captures can stall on a background tab; fall back to scale 1.
    const {data} = await Promise.race([shot(scale), timeout]).catch(err => {
      if (scale > 1) return shot(1);
      throw err;
    });
    const out = {
      base64: data,
      format,
      cssWidth: Math.round(clip.width),
      imgWidth: Math.round(clip.width * (target || params.fullPage || scale !== 1 ? scale : dpr)),
      viewport: !target && !params.fullPage,
    };
    // Small JPEG for the model, made from the same capture (a second capture
    // of a background tab can take seconds).
    if (params.preview) {
      const p = await shrinkImage(data, format, params.previewWidth || 1024).catch(() => null);
      if (p) out.preview = {...p, cssWidth: out.cssWidth, viewport: out.viewport};
    }
    return out;
  } finally {
    if (params.clean) await setHud(true);
  } });
}

async function dispatchCommand(method, params) {
  if (typeof params.background === 'boolean') backgroundMode = params.background;
  if (typeof params.stealth === 'boolean') {
    stealthMode = params.stealth;
    if (stealthMode && attachedDebugTabs.size > 0) {
      for (const tid of attachedDebugTabs) {
        injectStealthScripts(tid).catch(() => {});
      }
    }
  }
  params.session = params.session || 'default';
  sessionSeen.set(params.session, Date.now());
  currentMethod = method;
  const groupTitle = params.groupTitle || DEFAULT_GROUP_TITLE;
  const groupColor = params.groupColor || DEFAULT_GROUP_COLOR;

  switch (method) {
    case 'ensureGroup': {
      return await ensureGroup(groupTitle, groupColor, params.initialUrl, params.session);
    }
    case 'listTabs': {
      const info = await listGroupTabs(groupTitle);
      const mine = sessionTab.get(params.session);
      info.tabs = info.tabs.map(t => ({...t, current: t.tabId === mine, other: ownedByOther(t.tabId, params.session)}));
      return info;
    }
    case 'openTab': {
      const groupHasTabs = (await listGroupTabs(groupTitle)).tabs.length > 0;
      if (params.reuse || (params.newTab === false && groupHasTabs)) {
        const cur = await resolveGroupTab(params.tabId, groupTitle, params.session);
        await ensureDebugger(cur.tabId);
        await chrome.tabs.update(cur.tabId, {url: normalizeUrl(params.url), ...focusProps()});
        await waitForTabReady(cur.tabId);
        const snap = await buildPageSnapshot(cur.tabId, 60);
        return {tabId: cur.tabId, snapshot: snap};
      }
      const tabInfo = await openTab(normalizeUrl(params.url), groupTitle, groupColor, true, params.session);
      const snap = await buildPageSnapshot(tabInfo.tabId, 60).catch(() => null);
      return {tabInfo, snapshot: snap};
    }
    case 'selectTab': {
      const info = await listGroupTabs(groupTitle);
      const match = info.tabs.find(
        t =>
          (params.tabId !== undefined && t.tabId === params.tabId) ||
          (params.urlIncludes && t.url.includes(params.urlIncludes)),
      );
      if (!match) {
        throw new Error(`Matching tab not found in "${groupTitle}" group.`);
      }
      return await activateTab(match.tabId, groupTitle, params.session);
    }
    case 'navigate': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await ensureDebugger(tab.tabId);
      const how = String(params.url || '').trim().toLowerCase();
      if (how === 'back') await chrome.tabs.goBack(tab.tabId);
      else if (how === 'forward') await chrome.tabs.goForward(tab.tabId);
      else if (how === 'reload') await chrome.tabs.reload(tab.tabId);
      else await chrome.tabs.update(tab.tabId, {url: normalizeUrl(params.url), ...focusProps()});
      await sleep(how === 'back' || how === 'forward' ? 150 : 0);
      await waitForTabReady(tab.tabId);
      const snap = await buildPageSnapshot(tab.tabId, 60);
      return {tabId: tab.tabId, snapshot: snap};
    }
    case 'snapshot': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      return await buildPageSnapshot(tab.tabId, params.maxElements || 80, params.viewportOnly, params.query, params.frame);
    }
    case 'click': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await prepTab(tab.tabId);
      resetNav(tab.tabId);
      const isStealth = typeof params.stealth === 'boolean' ? params.stealth : stealthMode;
      const targeted = params.uid || params.selector || params.text;
      const button = ['left', 'right', 'middle'].includes(params.button) ? params.button : 'left';
      const clicks = Math.min(Math.max(Number(params.clicks) || 1, 1), 3);
      const loc = await locateAndAnimate(tab.tabId, {
        uid: params.uid,
        selector: params.selector,
        text: params.text,
        x: targeted ? undefined : params.x,
        y: targeted ? undefined : params.y,
        label: params.hover ? `Hovering ${params.uid || params.text || ''}` : undefined,
        clickAnim: !params.hover,
        markAttr: 'data-agy-target',
      });
      if (loc.tag === 'select' && !params.hover && button === 'left') {
        // A native <select> popup would open on the user's screen; pick with pilot_fill instead.
        return {clickedLabel: loc.label, note: `options: ${loc.options.join(' | ')} (choose with pilot_fill)`, snapshot: null};
      }
      const hasDbg = await ensureDebugger(tab.tabId);
      if (hasDbg) {
        if (params.hover) {
          await withFrames(tab.tabId, async () => {
            if (isStealth) {
              await stealthMouseMove(tab.tabId, loc.rect.cx, loc.rect.cy);
              await sleep(randomInt(120, 240));
            } else {
              await sendCdp(tab.tabId, 'Input.dispatchMouseEvent', {type: 'mouseMoved', x: loc.rect.cx, y: loc.rect.cy});
              await sleep(120); // let hover menus open
            }
          });
          hoverActive.add(tab.tabId);
        } else {
          if (button === 'right') {
            // Let page menus open but never the native one (it would pop up over the user's work).
            await execIn(tab.tabId, () => {
              const h = e => e.preventDefault();
              window.addEventListener('contextmenu', h);
              setTimeout(() => window.removeEventListener('contextmenu', h), 1500);
            }).catch(() => {});
          }
          // Moving the cursor can change the layout (a hover menu closes, a sticky
          // header appears), so re-measure the target after it arrives.
          let pt = {x: loc.rect.cx, y: loc.rect.cy};
          if (isStealth && loc.rect.width > 6 && loc.rect.height > 6) {
            const maxOffX = Math.min(loc.rect.width * 0.25, 12);
            const maxOffY = Math.min(loc.rect.height * 0.25, 8);
            pt = {
              x: Math.round(pt.x + (Math.random() - 0.5) * 2 * maxOffX),
              y: Math.round(pt.y + (Math.random() - 0.5) * 2 * maxOffY),
            };
          }
          const remeasure = targeted && (hoverActive.has(tab.tabId) || !backgroundMode);
          hoverActive.delete(tab.tabId);
          const run = async () => {
            if (remeasure) {
              if (isStealth) {
                await stealthMouseMove(tab.tabId, pt.x, pt.y);
              } else {
                await sendCdp(tab.tabId, 'Input.dispatchMouseEvent', {type: 'mouseMoved', ...pt});
              }
              await sleep(40);
              const now = await execIn(tab.tabId, () => {
                const el = window.__agyDom?.one('[data-agy-target="1"]');
                return el ? window.__agyDom.box(el) : null;
              }).catch(() => null);
              if (now && now.width) pt = {x: now.cx, y: now.cy};
            }
            await mouseClick(tab.tabId, pt.x, pt.y, {button, clicks, modifiers: modBits(params.modifiers), stealth: isStealth});
          };
          // Pump frames only when a move is needed (after a hover) or in stealth mode.
          if (remeasure || isStealth) await withFrames(tab.tabId, run);
          else await run();
        }
      } else {
        await execIn(tab.tabId, () => {
          const el = window.__agyDom.one('[data-agy-target="1"]');
          el?.focus?.();
          el?.click?.();
        });
      }
      await settle(tab.tabId, Boolean(loc?.nav));
      const snap = params.withSnapshot === false ? null : await buildPageSnapshot(tab.tabId, 60);
      return {clickedLabel: loc.label, snapshot: snap};
    }
    case 'fill': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await prepTab(tab.tabId);
      const hasDbg = await ensureDebugger(tab.tabId);
      const value = params.value == null ? '' : String(params.value);
      const targeted = Boolean(params.uid || params.selector || params.text);
      const clear = params.clear ?? targeted;
      const isStealth = typeof params.stealth === 'boolean' ? params.stealth : stealthMode;
      let loc = null;
      let note = '';
      if (targeted) {
        loc = await locateAndAnimate(tab.tabId, {
          uid: params.uid,
          selector: params.selector,
          text: params.text,
          label: `Filling ${params.uid || params.text || 'field'}`,
          clickAnim: true,
          markAttr: 'data-agy-target',
          forInput: true,
        });
      }
      const kind = loc?.kind || 'focused';
      const ex = (f, a = []) => execIn(tab.tabId, f, a, loc?.frameId ?? null);
      let typeIt = isStealth || kind === 'editable' || kind === 'focused' || kind === 'other' || Boolean(params.typing);

      if (kind === 'select') {
        const r = await ex(val => {
            const el = window.__agyDom.one('[data-agy-target="1"]');
            const v = val.trim().toLowerCase();
            const opts = Array.from(el.options);
            const opt =
              opts.find(o => o.value === val) ||
              opts.find(o => o.text.trim().toLowerCase() === v) ||
              opts.find(o => o.text.trim().toLowerCase().includes(v));
            if (!opt) return {ok: false, options: opts.slice(0, 40).map(o => o.text.trim())};
            el.value = opt.value;
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return {ok: true, text: opt.text.trim()};
          },
          [value],
        );
        if (!r.ok) throw new Error(`No option "${value}". Options: ${r.options.join(' | ')}`);
        note = ` -> "${r.text}"`;
      } else if (kind === 'check') {
        const want = /^(true|on|yes|1|checked|check)$/i.test(value);
        if (loc.checked !== want) {
          if (hasDbg) await mouseClick(tab.tabId, loc.rect.cx, loc.rect.cy, {stealth: isStealth});
          else await ex(() => window.__agyDom.one('[data-agy-target="1"]')?.click());
        }
        note = want ? ' (checked)' : ' (unchecked)';
      } else if (kind === 'text' && !typeIt) {
        const ok = await ex((val, shouldClear) => {
            const el = window.__agyDom.one('[data-agy-target="1"]');
            if (!el) return false;
            el.focus();
            const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            const nextVal = shouldClear ? val : `${el.value || ''}${val}`;
            if (setter) setter.call(el, nextVal);
            else el.value = nextVal;
            el.dispatchEvent(new Event('input', {bubbles: true}));
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return el.value === nextVal;
          },
          [value, clear],
        );
        // Some frameworks reject programmatic values; type it for real instead.
        if (!ok) typeIt = true;
      }

      if (typeIt && kind !== 'select' && kind !== 'check') {
        if (!hasDbg) throw new Error('Typing needs the debugger (close DevTools on this tab).');
        if (loc) {
          await mouseClick(tab.tabId, loc.rect.cx, loc.rect.cy, {stealth: isStealth});
          if (isStealth && clear) {
            await pressCombo(tab.tabId, 'ctrl+a', {stealth: true});
            await sleep(randomInt(35, 75));
            await pressCombo(tab.tabId, 'Backspace', {stealth: true});
            await sleep(randomInt(45, 90));
          } else {
            await ex(shouldClear => {
                const el = window.__agyDom.one('[data-agy-target="1"]');
                if (!el) return;
                if (document.activeElement !== el && !el.contains(document.activeElement)) el.focus();
                const doc = el.ownerDocument;
                if (typeof el.select === 'function' && 'value' in el) {
                  if (shouldClear) el.select();
                  else el.setSelectionRange?.(el.value.length, el.value.length);
                  return;
                }
                const range = doc.createRange();
                range.selectNodeContents(el);
                if (!shouldClear) range.collapse(false);
                const sel = doc.getSelection();
                sel.removeAllRanges();
                sel.addRange(range);
              },
              [clear],
            );
          }
        } else if (clear) {
          await pressCombo(tab.tabId, 'ctrl+a', {stealth: isStealth});
          if (isStealth) await sleep(randomInt(35, 75));
          await pressCombo(tab.tabId, 'Backspace', {stealth: isStealth});
          if (isStealth) await sleep(randomInt(45, 90));
        }
        if (value) await typeText(tab.tabId, value, Boolean(params.typing || isStealth), {stealth: isStealth});
        else if (clear && !isStealth) await pressCombo(tab.tabId, 'Backspace');
      }

      if (params.submit) {
        resetNav(tab.tabId);
        if (hasDbg) await pressCombo(tab.tabId, 'Enter');
        else {
          await ex(() => window.__agyDom.one('[data-agy-target="1"]')?.form?.requestSubmit?.());
        }
        await settle(tab.tabId, true);
      }

      const fresh = await chrome.tabs.get(tab.tabId);
      const snap = params.withSnapshot ? await buildPageSnapshot(tab.tabId, 60).catch(() => null) : null;
      return {label: loc?.label || 'focused element', note, url: fresh.url || '', snapshot: snap};
    }
    case 'search': {
      // Load the results page directly: one navigation instead of
      // home page -> type -> submit -> results.
      const q = encodeURIComponent(params.query);
      const url =
        params.engine === 'google'
          ? `https://www.google.com/search?q=${q}`
          : params.engine === 'bing'
            ? `https://www.bing.com/search?q=${q}`
            : `https://duckduckgo.com/?q=${q}`;
      return await dispatchCommand('openTab', {...params, url, newTab: params.newTab ?? false});
    }
    case 'upload': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await prepTab(tab.tabId);
      const loc = await locateAndAnimate(tab.tabId, {
        uid: params.uid,
        selector: params.selector || (params.uid ? null : 'input[type="file"]'),
        label: `Uploading ${params.filePaths.map(p => p.split(/[\\/]/).pop()).join(', ')}`,
        clickAnim: false,
        markAttr: 'data-agy-upload',
      });
      const hasDbg = await ensureDebugger(tab.tabId);
      if (!hasDbg) throw new Error('Could not attach chrome.debugger for file upload.');
      if (loc.tag === 'input' && loc.type === 'file') {
        const {root} = await sendCdp(tab.tabId, 'DOM.getDocument', {depth: -1, pierce: true});
        let {nodeId} = await sendCdp(tab.tabId, 'DOM.querySelector', {nodeId: root.nodeId, selector: '[data-agy-upload="1"]'});
        if (!nodeId) {
          // Inside a shadow root or iframe: search the whole tree.
          const {searchId, resultCount} = await sendCdp(tab.tabId, 'DOM.performSearch', {query: '[data-agy-upload="1"]'});
          if (resultCount) ({nodeIds: [nodeId]} = await sendCdp(tab.tabId, 'DOM.getSearchResults', {searchId, fromIndex: 0, toIndex: 1}));
          await sendCdp(tab.tabId, 'DOM.discardSearchResults', {searchId}).catch(() => {});
        }
        if (!nodeId) throw new Error('File input element disappeared before upload.');
        await sendCdp(tab.tabId, 'DOM.setFileInputFiles', {nodeId, files: params.filePaths});
      } else {
        // A drop zone, not an <input type=file>: drop the files onto it.
        const data = {items: [], files: params.filePaths, dragOperationsMask: 1};
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await sendCdp(tab.tabId, 'Input.dispatchDragEvent', {type, x: loc.rect.cx, y: loc.rect.cy, data});
        }
      }
      await ensureOverlay(tab.tabId, 'Antigravity • File uploaded ✔');
      return {filePaths: params.filePaths, dropped: !(loc.tag === 'input' && loc.type === 'file')};
    }
    case 'scroll': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      const isStealth = typeof params.stealth === 'boolean' ? params.stealth : stealthMode;
      const px = params.pixels || 600;
      const targeted = params.uid || params.selector || typeof params.x === 'number';
      const dir = params.direction || (targeted ? undefined : 'down');
      if (targeted && !dir) {
        const loc = await locateAndAnimate(tab.tabId, {uid: params.uid, selector: params.selector, label: 'Scrolling into view', clickAnim: false});
        return {direction: 'into view', label: loc.label};
      }
      const delta = {down: [0, px], up: [0, -px], right: [px, 0], left: [-px, 0], bottom: [0, 1e7], top: [0, -1e7]}[dir];
      let loc = null;
      if (targeted) {
        loc = await locateAndAnimate(tab.tabId, {
          uid: params.uid,
          selector: params.selector,
          x: params.x,
          y: params.y,
          label: `Scrolling ${dir}`,
          clickAnim: false,
          markAttr: 'data-agy-target',
        });
      } else {
        await ensureOverlay(tab.tabId, `Scrolling ${dir}...`);
      }
      // Scrolls the page, or (if the page itself can't move, as in Gmail/Slack and
      // many SPAs) the panel under the target / the middle of the screen.
      const scrollFn = (dx, dy, targeted, px, py) => {
        const D = window.__agyDom;
        const se = document.scrollingElement || document.documentElement;
        const tryScroll = el => {
          const before = [el.scrollLeft, el.scrollTop];
          el.scrollBy({left: dx, top: dy, behavior: 'instant'});
          return el.scrollLeft !== before[0] || el.scrollTop !== before[1];
        };
        let start = null;
        if (targeted) start = D.one('[data-agy-target="1"]') || (typeof px === 'number' ? D.atPoint(px, py) : null);
        if (!start && tryScroll(se)) return {y: Math.round(se.scrollTop), height: se.scrollHeight};
        if (!start) start = D.atPoint(innerWidth / 2, innerHeight / 2);
        for (const el of D.scrollChain(start)) {
          if (tryScroll(el)) {
            return el === se
              ? {y: Math.round(se.scrollTop), height: se.scrollHeight}
              : {inner: true, y: Math.round(el.scrollTop), height: el.scrollHeight};
          }
        }
        return {moved: false, y: Math.round(se.scrollTop), height: se.scrollHeight};
      };

      let r;
      if (isStealth && Math.abs(delta[0]) < 1e6 && Math.abs(delta[1]) < 1e6) {
        const steps = 3;
        const sDx = Math.round(delta[0] / steps);
        const sDy = Math.round(delta[1] / steps);
        let anyMoved = false;
        for (let i = 0; i < steps; i++) {
          const cur = await execIn(tab.tabId, scrollFn, [sDx, sDy, Boolean(targeted), params.x ?? null, params.y ?? null]);
          if (cur && cur.moved !== false) anyMoved = true;
          r = cur;
          await sleep(randomInt(25, 45));
        }
        if (anyMoved && r && r.moved === false) delete r.moved;
      } else {
        r = await execIn(tab.tabId, scrollFn, [delta[0], delta[1], Boolean(targeted), params.x ?? null, params.y ?? null]);
      }
      await sleep(60);
      return {direction: dir, label: loc?.label, ...r};
    }
    case 'press': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      if (!(await ensureDebugger(tab.tabId))) throw new Error('Could not attach debugger to press keys.');
      resetNav(tab.tabId);
      const isStealth = typeof params.stealth === 'boolean' ? params.stealth : stealthMode;
      await pressKeys(tab.tabId, params.key, Math.min(Math.max(Number(params.repeat) || 1, 1), 100), {stealth: isStealth});
      await settle(tab.tabId, /enter/i.test(String(params.key)));
      return {key: params.key};
    }
    case 'read': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await ensureOverlay(tab.tabId, 'Reading page content...');
      return await execIn(
        tab.tabId,
        (limit, uid, sel, all) => {
          const D = window.__agyDom;
          let root = uid ? D.byUid(uid) : sel ? D.one(sel) : null;
          let scope = root ? 'element' : 'page';
          if (!root && !all) {
            // Article first, like a reader view; all=true for the whole page.
            const main = document.querySelector('main, [role="main"], article');
            if (main && (main.innerText || '').trim().length > 300) {
              root = main;
              scope = 'main';
            }
          }
          const text = ((root || document.body)?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
          return {title: document.title, url: location.href, scope, text: text.slice(0, limit), truncated: text.length > limit};
        },
        [params.maxChars || 8000, params.uid || null, params.selector || null, Boolean(params.all)],
      );
    }
    case 'eval': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      if (!(await ensureDebugger(tab.tabId))) throw new Error('Could not attach debugger for JS eval.');
      const opts = {returnByValue: true, awaitPromise: true, userGesture: true};
      // REPL mode: statements, const/let and top-level await all work; the last
      // expression is the result. A function expression is called.
      let res = await sendCdp(tab.tabId, 'Runtime.evaluate', {expression: params.expression, replMode: true, ...opts});
      if (!res.exceptionDetails && res.result?.type === 'function') {
        res = await sendCdp(tab.tabId, 'Runtime.evaluate', {expression: `(${params.expression})()`, ...opts});
      }
      if (res.exceptionDetails) {
        const d = res.exceptionDetails;
        throw new Error(d.exception?.description || d.text || 'Evaluation failed');
      }
      return res.result?.value ?? null;
    }
    case 'screenshot': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      return await takeScreenshot(tab.tabId, params);
    }
    case 'recordStart': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      const res = await recordStart(tab.tabId, params);
      return {...res, url: tab.url, title: tab.title};
    }
    case 'recordStop': {
      return await recordStop(params.recId);
    }
    case 'setMode': {
      return {background: backgroundMode};
    }
    case 'drag': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      await prepTab(tab.tabId);
      if (!(await ensureDebugger(tab.tabId))) throw new Error('Could not attach debugger for drag.');
      const where = async (spec, label) => {
        const m = /^\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*$/.exec(String(spec));
        if (m) return await locateAndAnimate(tab.tabId, {x: Number(m[1]), y: Number(m[2]), label, clickAnim: false});
        const isUid = /^(f\d+:)?e\d+$/.test(String(spec));
        return await locateAndAnimate(tab.tabId, {
          uid: isUid ? spec : undefined,
          selector: isUid ? undefined : spec,
          label,
          clickAnim: false,
        });
      };
      let a = await where(params.from, 'Dragging');
      const b = await where(params.to, 'Dropping');
      if (b.scrolled) a = await where(params.from, 'Dragging');
      const from = {x: a.rect.cx, y: a.rect.cy};
      const to = {x: b.rect.cx, y: b.rect.cy};
      dragData.delete(tab.tabId);
      resetNav(tab.tabId);
      await sendCdp(tab.tabId, 'Input.setInterceptDrags', {enabled: true}).catch(() => {});
      await withFrames(tab.tabId, async () => { try {
        await sendCdp(tab.tabId, 'Input.dispatchMouseEvent', {type: 'mouseMoved', ...from});
        await sendCdp(tab.tabId, 'Input.dispatchMouseEvent', {type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1});
        const steps = 12;
        for (let i = 1; i <= steps; i++) {
          await sendCdp(tab.tabId, 'Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: from.x + ((to.x - from.x) * i) / steps,
            y: from.y + ((to.y - from.y) * i) / steps,
            button: 'left',
            buttons: 1,
          });
          await sleep(16);
        }
        await sleep(50);
        const data = dragData.get(tab.tabId);
        if (data) {
          // HTML5 drag and drop (draggable=true lists, kanban boards).
          for (const type of ['dragEnter', 'dragOver', 'drop']) {
            await sendCdp(tab.tabId, 'Input.dispatchDragEvent', {type, ...to, data});
          }
        }
        await sendCdp(tab.tabId, 'Input.dispatchMouseEvent', {type: 'mouseReleased', ...to, button: 'left', buttons: 0, clickCount: 1});
      } finally {
        await sendCdp(tab.tabId, 'Input.setInterceptDrags', {enabled: false}).catch(() => {});
      } });
      await settle(tab.tabId);
      const snap = params.withSnapshot === false ? null : await buildPageSnapshot(tab.tabId, 60);
      return {from: a.label, to: b.label, html5: dragData.has(tab.tabId), snapshot: snap};
    }
    case 'wait': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      const start = Date.now();
      if (!params.text && !params.selector) {
        await sleep(Math.min(params.ms ?? 1000, 30000));
        return {ok: true, ms: Date.now() - start};
      }
      const timeout = Math.min(params.timeout ?? 10000, 60000);
      for (;;) {
        const present = await execIn(
          tab.tabId,
          (txt, sel) => {
            if (sel) {
              const D = window.__agyDom;
              try {
                return Boolean(D ? D.one(sel) : document.querySelector(sel));
              } catch {
                return false;
              }
            }
            return (document.body?.innerText || '').toLowerCase().includes(txt.toLowerCase());
          },
          [params.text || '', params.selector || null],
        ).catch(() => false);
        if (present !== Boolean(params.gone)) {
          const snap = params.withSnapshot ? await buildPageSnapshot(tab.tabId, 60).catch(() => null) : null;
          return {ok: true, ms: Date.now() - start, snapshot: snap};
        }
        if (Date.now() - start > timeout) return {ok: false, ms: Date.now() - start};
        await sleep(150);
      }
    }
    case 'viewport': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      if (!(await ensureDebugger(tab.tabId))) throw new Error('Could not attach debugger.');
      // Emulated per tab: the user's real window is never resized.
      const size = () => execIn(tab.tabId, () => [innerWidth, innerHeight]).catch(() => null);
      const before = await size();
      // A background tab applies the new size on its next frame; until then
      // the page reports the old one and clicks would aim at stale positions.
      const settled = async ok =>
        withFrames(tab.tabId, async () => {
          for (let end = Date.now() + 1000; Date.now() < end; ) {
            const now = await size();
            if (now && ok(now)) return;
            await sleep(40);
          }
        });
      if (params.reset) {
        await sendCdp(tab.tabId, 'Emulation.clearDeviceMetricsOverride');
        await sendCdp(tab.tabId, 'Emulation.setTouchEmulationEnabled', {enabled: false}).catch(() => {});
        const real = await chrome.tabs.get(tab.tabId);
        await settled(([w, h]) => Math.abs(w - real.width) <= 1 && Math.abs(h - real.height) <= 1);
        return {reset: true};
      }
      const w = Math.round(params.width);
      const h = Math.round(params.height);
      await sendCdp(tab.tabId, 'Emulation.setDeviceMetricsOverride', {
        width: w,
        height: h,
        deviceScaleFactor: params.mobile ? 2 : 0,
        mobile: Boolean(params.mobile),
      });
      await sendCdp(tab.tabId, 'Emulation.setTouchEmulationEnabled', {enabled: Boolean(params.mobile)}).catch(() => {});
      // Mobile pages without a viewport tag lay out at 980px, so there only wait for a change.
      await settled(([iw, ih]) => (params.mobile ? iw !== before?.[0] || ih !== before?.[1] : iw === w && ih === h));
      return {width: w, height: h, mobile: Boolean(params.mobile)};
    }
    case 'logs': {
      const tab = await resolveGroupTab(params.tabId, groupTitle, params.session);
      if (!(await ensureDebugger(tab.tabId))) throw new Error('Could not attach debugger.');
      const limit = Math.min(params.limit || 50, 300);
      let re = null;
      if (params.pattern) {
        try {
          re = new RegExp(params.pattern, 'i');
        } catch {
          re = new RegExp(params.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
        }
      }
      if (params.kind === 'network') {
        let rows = [...netOf(tab.tabId).values()];
        if (re) rows = rows.filter(r => re.test(r.url) || re.test(r.method) || re.test(String(r.status)));
        if (params.onlyErrors) rows = rows.filter(r => typeof r.status !== 'number' || r.status >= 400);
        const total = rows.length;
        const lines = rows.slice(-limit).map(r => {
          const kb = r.size ? ` ${Math.max(1, Math.round(r.size / 1024))}KB` : '';
          return `${r.status} ${r.method} ${r.type} ${r.url.slice(0, 160)}${kb}`;
        });
        if (params.clear) netOf(tab.tabId).clear();
        return {lines, total};
      }
      if (!consoleOn.has(tab.tabId)) {
        // Enabling Runtime replays the console messages the page already logged.
        consoleOn.add(tab.tabId);
        await sendCdp(tab.tabId, 'Runtime.enable').catch(() => {});
        await sleep(150);
      }
      let rows = consoleLog.get(tab.tabId) || [];
      if (params.onlyErrors) rows = rows.filter(r => /^(error|exception|assert)$/.test(r.level));
      if (re) rows = rows.filter(r => re.test(r.text) || re.test(r.level));
      const total = rows.length;
      const lines = rows.slice(-limit).map(r => `${r.level}: ${r.text}`);
      if (params.clear) consoleLog.delete(tab.tabId);
      return {lines, total};
    }
    case 'downloads': {
      const recent = () => chrome.downloads.search({orderBy: ['-startTime'], limit: params.limit || 5});
      if (params.wait) {
        // Wait for a download started in the last minute (or from now on) to finish.
        const since = Date.now() - 60000;
        const deadline = Date.now() + Math.min(params.timeout ?? 60000, 300000);
        for (;;) {
          const [d] = await recent();
          if (d && Date.parse(d.startTime) >= since && d.state !== 'in_progress') break;
          if (Date.now() > deadline) break;
          await sleep(300);
        }
      }
      return (await recent()).map(d => ({
        file: d.filename,
        url: d.finalUrl || d.url,
        state: d.state,
        error: d.error,
        bytes: d.totalBytes > 0 ? d.totalBytes : d.bytesReceived,
        started: d.startTime,
      }));
    }
    case 'closeTab': {
      return await closeTab(params.tabId, groupTitle, params.session);
    }
    case 'closeGroup': {
      return await closeGroup(groupTitle, params.session);
    }
    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

globalThis.__agyPilot = {
  dispatchCommand,
  ensureGroup,
  openTab,
  listGroupTabs,
  activateTab,
  closeTab,
  closeGroup,
};
