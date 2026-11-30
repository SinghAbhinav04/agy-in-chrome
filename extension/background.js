const DEFAULT_GROUP_TITLE = 'Antigravity';
const DEFAULT_GROUP_COLOR = 'blue';
const BRIDGE_PORT = 38945;
const BRIDGE_WS_URL = `ws://127.0.0.1:${BRIDGE_PORT}`;

let ws = null;
// Background mode: agent tabs are never brought to the front, so the user can
// keep working in their own tabs while the agent acts (and records) behind them.
let backgroundMode = false;
let reconnectTimer = null;
let keepaliveTimer = null;
const attachedDebugTabs = new Set();

chrome.debugger.onDetach.addListener(source => {
  if (source?.tabId !== undefined) {
    attachedDebugTabs.delete(source.tabId);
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

function scheduleReconnect(delayMs = 2000) {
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
  if (
    ws &&
    (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
  ) {
    return;
  }
  try {
    const socket = new WebSocket(BRIDGE_WS_URL);
    ws = socket;

    socket.onopen = () => {
      logBridge('ws open');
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
      scheduleReconnect(2000);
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
    scheduleReconnect(3000);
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
chrome.action.onClicked.addListener(() => connectWs());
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
      files: ['overlay.js'],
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

  const tab = await chrome.tabs.create({
    url,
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

  // Attach right away so page dialogs (alert/confirm/beforeunload) can never block the agent.
  await ensureDebugger(tab.id);
  if (url && url !== 'about:blank') {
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
  };
}

async function resolveGroupTab(tabId, groupTitle = DEFAULT_GROUP_TITLE) {
  const info = await listGroupTabs(groupTitle);
  if (tabId !== undefined && tabId !== null) {
    const found = info.tabs.find(t => t.tabId === tabId);
    if (!found) {
      throw new Error(
        `Tab ${tabId} is not inside the "${groupTitle}" tab group.`,
      );
    }
    return found;
  }
  const active = info.tabs.find(t => t.active) || info.tabs[info.tabs.length - 1];
  if (active) return active;
  return await openTab('about:blank', groupTitle, DEFAULT_GROUP_COLOR, true);
}

async function ensureGroup(
  groupTitle = DEFAULT_GROUP_TITLE,
  color = DEFAULT_GROUP_COLOR,
  initialUrl,
) {
  const existing = await listGroupTabs(groupTitle);
  if (initialUrl) {
    const opened = await openTab(initialUrl, groupTitle, color, true);
    const updated = await listGroupTabs(groupTitle);
    return {opened, ...updated};
  }
  if (existing.tabs.length === 0) {
    const opened = await openTab('about:blank', groupTitle, color, true);
    const updated = await listGroupTabs(groupTitle);
    return {opened, ...updated};
  }
  return existing;
}

async function activateTab(tabId, groupTitle = DEFAULT_GROUP_TITLE) {
  const target = await resolveGroupTab(tabId, groupTitle);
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

async function closeTab(tabId, groupTitle = DEFAULT_GROUP_TITLE) {
  const target = await resolveGroupTab(tabId, groupTitle);
  await chrome.tabs.remove(target.tabId);
  attachedDebugTabs.delete(target.tabId);
  return {closedTabId: target.tabId};
}

async function closeGroup(groupTitle = DEFAULT_GROUP_TITLE) {
  const info = await listGroupTabs(groupTitle);
  if (!info.groupId || info.tabs.length === 0) {
    return {closedCount: 0};
  }
  const ids = info.tabs.map(t => t.tabId);
  for (const id of ids) attachedDebugTabs.delete(id);
  await chrome.tabs.remove(ids);
  return {closedCount: ids.length};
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

async function ensureDebugger(tabId) {
  if (attachedDebugTabs.has(tabId)) return true;
  try {
    await chrome.debugger.attach({tabId}, '1.3');
    attachedDebugTabs.add(tabId);
    await chrome.debugger.sendCommand({tabId}, 'Page.enable').catch(() => {});
    // Focus emulation makes Chrome keep rendering this tab even when it is in the
    // background or its window is covered, so clicks, screenshots and recordings
    // keep working while the user does something else.
    await chrome.debugger
      .sendCommand({tabId}, 'Emulation.setFocusEmulationEnabled', {enabled: true})
      .catch(() => {});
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

async function buildPageSnapshot(tabId, maxElements = 80, viewportOnly = false) {
  await ensureOverlay(tabId);
  const [{result}] = await chrome.scripting.executeScript({
    target: {tabId},
    func: (limit, viewportOnly) => {
      let next = window.__agyNextUid || 1;
      const items = [];
      const vh = window.innerHeight;
      const vw = window.innerWidth;
      const nodes = document.querySelectorAll(
        'a, button, input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="combobox"], [role="checkbox"], [role="radio"], [contenteditable="true"]',
      );
      for (const el of nodes) {
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        if (
          r.width < 2 ||
          r.height < 2 ||
          style.visibility === 'hidden' ||
          style.display === 'none'
        ) {
          continue;
        }
        if (viewportOnly && (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw)) {
          continue;
        }
        // Keep the same uid for an element across snapshots so diffs stay small
        // and earlier uids remain valid.
        let uid = el.getAttribute('data-agy-uid');
        if (!uid) {
          uid = `e${next++}`;
          el.setAttribute('data-agy-uid', uid);
        }
        const tag = el.tagName.toLowerCase();
        const type = el.getAttribute('type') || '';
        const role = el.getAttribute('role') || '';
        const label = (
          el.getAttribute('aria-label') ||
          el.innerText ||
          el.getAttribute('placeholder') ||
          el.getAttribute('name') ||
          el.getAttribute('title') ||
          ''
        )
          .trim()
          .replace(/\s+/g, ' ')
          .slice(0, 60);
        let href = tag === 'a' ? el.getAttribute('href') || '' : '';
        if (href && !href.startsWith('javascript:')) {
          try {
            const u = new URL(href, location.href);
            href = u.origin === location.origin ? u.pathname + u.search : u.href;
          } catch {}
        }
        const val =
          tag === 'input' || tag === 'textarea' || tag === 'select'
            ? String(el.value || '').slice(0, 40)
            : '';
        items.push({
          uid,
          tag,
          type,
          role,
          label,
          href: href.slice(0, 80),
          value: val,
        });
        if (items.length >= limit) break;
      }
      window.__agyNextUid = next;
      return {title: document.title, url: location.href, elements: items};
    },
    args: [maxElements, Boolean(viewportOnly)],
  });
  const dialogs = dialogLog.get(tabId);
  if (dialogs?.length && result) {
    result.dialogs = dialogs;
    dialogLog.delete(tabId);
  }
  return result;
}

async function locateAndAnimate(tabId, {uid, selector, text, label, clickAnim, markAttr}) {
  await ensureOverlay(tabId);
  const [{result}] = await chrome.scripting.executeScript({
    target: {tabId},
    func: async (u, sel, txt, lbl, doClickAnim, attrName) => {
      let el = null;
      if (u) el = document.querySelector(`[data-agy-uid="${CSS.escape(u)}"]`);
      if (!el && sel) el = document.querySelector(sel);
      if (!el && txt) {
        const needle = txt.trim().toLowerCase();
        const list = Array.from(
          document.querySelectorAll(
            'a, button, input, textarea, select, [role="button"], [role="link"], label',
          ),
        );
        el = list.find(n =>
          (
            n.innerText ||
            n.getAttribute('aria-label') ||
            n.getAttribute('placeholder') ||
            n.value ||
            ''
          )
            .trim()
            .toLowerCase()
            .includes(needle),
        );
      }
      if (!el) return {found: false};

      if (attrName) {
        document.querySelectorAll(`[${attrName}]`).forEach(n => n.removeAttribute(attrName));
        el.setAttribute(attrName, '1');
      }

      const pre = el.getBoundingClientRect();
      if (pre.top < 0 || pre.bottom > innerHeight || pre.left < 0 || pre.right > innerWidth) {
        el.scrollIntoView({behavior: 'instant', block: 'center', inline: 'center'});
        await new Promise(r => setTimeout(r, 30));
      }
      const r = el.getBoundingClientRect();
      const elLabel = (
        el.getAttribute('aria-label') ||
        el.innerText ||
        el.getAttribute('placeholder') ||
        el.getAttribute('name') ||
        el.tagName
      )
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 40);
      const rect = {
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
        cx: r.left + r.width / 2,
        cy: r.top + r.height / 2,
      };
      const textLabel = lbl || elLabel || el.tagName.toLowerCase();
      if (window.__agyPilotOverlay) {
        if (doClickAnim) {
          await window.__agyPilotOverlay.clickAt(rect.cx, rect.cy, textLabel, rect);
        } else {
          await window.__agyPilotOverlay.moveTo(rect.cx, rect.cy, textLabel, 300, rect);
        }
      }
      return {
        found: true,
        rect,
        tag: el.tagName.toLowerCase(),
        label: elLabel,
      };
    },
    args: [uid || null, selector || null, text || null, label || null, Boolean(clickAnim), markAttr || null],
  });
  if (!result?.found) {
    throw new Error(
      `Target element not found (uid=${uid ?? ''}, selector=${selector ?? ''}, text=${text ?? ''}). Run pilot_snapshot first.`,
    );
  }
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
    const [{result}] = await chrome.scripting.executeScript({
      target: {tabId},
      func: (u, sel) => {
        const el = u
          ? document.querySelector(`[data-agy-uid="${CSS.escape(u)}"]`)
          : document.querySelector(sel);
        if (!el) return null;
        el.scrollIntoView({block: 'center', inline: 'center'});
        const r = el.getBoundingClientRect();
        return {x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height};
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
  if (target) {
    clip = target;
  } else if (params.fullPage) {
    const cs = metrics.cssContentSize || metrics.contentSize;
    clip = {x: 0, y: 0, width: cs.width, height: Math.min(cs.height, 16000)};
  } else {
    clip = {x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight};
  }
  const maxWidth = params.maxWidth || 0;
  const scale = maxWidth ? Math.min(1, maxWidth / (clip.width * dpr)) : 1;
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
  try {
    const {data} = await sendCdp(tabId, 'Page.captureScreenshot', {
      format,
      ...(format === 'jpeg' ? {quality: params.quality ?? 80} : {}),
      // A plain viewport shot needs no clip; a clip is only for elements,
      // full pages, or downscaling.
      ...(target || params.fullPage || scale < 1 ? {clip: {...clip, scale}} : {}),
      captureBeyondViewport: Boolean(params.fullPage || target),
    });
    return {base64: data, format};
  } finally {
    if (params.clean) await setHud(true);
  }
}

async function dispatchCommand(method, params) {
  if (typeof params.background === 'boolean') backgroundMode = params.background;
  currentMethod = method;
  const groupTitle = params.groupTitle || DEFAULT_GROUP_TITLE;
  const groupColor = params.groupColor || DEFAULT_GROUP_COLOR;

  switch (method) {
    case 'ensureGroup': {
      return await ensureGroup(groupTitle, groupColor, params.initialUrl);
    }
    case 'listTabs': {
      return await listGroupTabs(groupTitle);
    }
    case 'openTab': {
      const groupHasTabs = (await listGroupTabs(groupTitle)).tabs.length > 0;
      if (params.reuse || (params.newTab === false && groupHasTabs)) {
        const cur = await resolveGroupTab(params.tabId, groupTitle);
        await ensureDebugger(cur.tabId);
        await chrome.tabs.update(cur.tabId, {url: params.url, ...focusProps()});
        await waitForTabReady(cur.tabId);
        const snap = await buildPageSnapshot(cur.tabId, 60);
        return {tabId: cur.tabId, snapshot: snap};
      }
      const tabInfo = await openTab(params.url, groupTitle, groupColor, true);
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
      return await activateTab(match.tabId, groupTitle);
    }
    case 'navigate': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      await ensureDebugger(tab.tabId);
      await chrome.tabs.update(tab.tabId, {url: params.url, ...focusProps()});
      await waitForTabReady(tab.tabId);
      const snap = await buildPageSnapshot(tab.tabId, 60);
      return {tabId: tab.tabId, snapshot: snap};
    }
    case 'snapshot': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      return await buildPageSnapshot(tab.tabId, params.maxElements || 80, params.viewportOnly);
    }
    case 'click': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      await prepTab(tab.tabId);
      const loc = await locateAndAnimate(tab.tabId, {
        uid: params.uid,
        selector: params.selector,
        text: params.text,
        label: params.label || `Clicking ${params.uid || params.text || params.selector || 'element'}`,
        clickAnim: true,
        markAttr: 'data-agy-target',
      });

      const hasDbg = await ensureDebugger(tab.tabId);
      if (hasDbg) {
        await sendCdp(tab.tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: loc.rect.cx,
          y: loc.rect.cy,
        });
        await sendCdp(tab.tabId, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: loc.rect.cx,
          y: loc.rect.cy,
          button: 'left',
          clickCount: 1,
        });
        await sendCdp(tab.tabId, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: loc.rect.cx,
          y: loc.rect.cy,
          button: 'left',
          clickCount: 1,
        });
      } else {
        await chrome.scripting.executeScript({
          target: {tabId: tab.tabId},
          func: () => {
            const el = document.querySelector('[data-agy-target="1"]');
            el?.focus?.();
            el?.click?.();
          },
        });
      }

      await new Promise(r => setTimeout(r, 150));
      const after = await chrome.tabs.get(tab.tabId).catch(() => null);
      if (after?.status === 'loading') await waitForTabReady(tab.tabId, 8000);
      const snap =
        params.withSnapshot === false ? null : await buildPageSnapshot(tab.tabId, 60);
      return {clickedLabel: loc.label, snapshot: snap};
    }
    case 'fill': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      await prepTab(tab.tabId);
      const loc = await locateAndAnimate(tab.tabId, {
        uid: params.uid,
        selector: params.selector,
        text: params.text,
        label: `Filling ${params.uid || params.text || 'field'}`,
        clickAnim: true,
        markAttr: 'data-agy-target',
      });

      await chrome.scripting.executeScript({
        target: {tabId: tab.tabId},
        func: (val, shouldClear) => {
          const el = document.querySelector('[data-agy-target="1"]');
          if (!el) return;
          el.focus();
          if (el.tagName.toLowerCase() === 'select') {
            el.value = val;
            el.dispatchEvent(new Event('change', {bubbles: true}));
            return;
          }
          if (el.isContentEditable) {
            if (shouldClear) el.textContent = '';
            document.execCommand('insertText', false, val);
            el.dispatchEvent(new Event('input', {bubbles: true}));
            return;
          }
          const proto =
            el.tagName.toLowerCase() === 'textarea'
              ? HTMLTextAreaElement.prototype
              : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          const nextVal = shouldClear ? val : `${el.value || ''}${val}`;
          if (setter) setter.call(el, nextVal);
          else el.value = nextVal;
          el.dispatchEvent(new Event('input', {bubbles: true}));
          el.dispatchEvent(new Event('change', {bubbles: true}));
        },
        args: [params.value, params.clear !== false],
      });

      if (params.submit) {
        const hasDbg = await ensureDebugger(tab.tabId);
        if (hasDbg) {
          await sendCdp(tab.tabId, 'Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
          });
          await sendCdp(tab.tabId, 'Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
          });
        } else {
          await chrome.scripting.executeScript({
            target: {tabId: tab.tabId},
            func: () => {
              const el = document.querySelector('[data-agy-target="1"]');
              el?.form?.requestSubmit?.();
            },
          });
        }
        await new Promise(r => setTimeout(r, 200));
        await waitForTabReady(tab.tabId, 8000);
      }

      const fresh = await chrome.tabs.get(tab.tabId);
      const snap = params.withSnapshot
        ? await buildPageSnapshot(tab.tabId, 60).catch(() => null)
        : null;
      return {label: loc.label, url: fresh.url || '', snapshot: snap};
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
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      await prepTab(tab.tabId);
      await locateAndAnimate(tab.tabId, {
        uid: params.uid,
        selector: params.selector || (params.uid ? null : 'input[type="file"]'),
        label: `Uploading ${params.filePaths.map(p => p.split(/[\\/]/).pop()).join(', ')}`,
        clickAnim: false,
        markAttr: 'data-agy-upload',
      });
      const hasDbg = await ensureDebugger(tab.tabId);
      if (!hasDbg) {
        throw new Error('Could not attach chrome.debugger for file upload.');
      }
      const {root} = await sendCdp(tab.tabId, 'DOM.getDocument', {depth: -1});
      const {nodeId} = await sendCdp(tab.tabId, 'DOM.querySelector', {
        nodeId: root.nodeId,
        selector: '[data-agy-upload="1"]',
      });
      if (!nodeId) {
        throw new Error('File input element disappeared before upload.');
      }
      await sendCdp(tab.tabId, 'DOM.setFileInputFiles', {
        nodeId,
        files: params.filePaths,
      });
      await ensureOverlay(tab.tabId, 'Antigravity • File uploaded ✔');
      return {filePaths: params.filePaths};
    }
    case 'scroll': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      await ensureOverlay(tab.tabId, `Scrolling ${params.direction}...`);
      await chrome.scripting.executeScript({
        target: {tabId: tab.tabId},
        func: (dir, px) => {
          const b = 'instant';
          if (dir === 'top') window.scrollTo({top: 0, behavior: b});
          else if (dir === 'bottom')
            window.scrollTo({top: document.documentElement.scrollHeight, behavior: b});
          else if (dir === 'up') window.scrollBy({top: -px, behavior: b});
          else window.scrollBy({top: px, behavior: b});
        },
        args: [params.direction, params.pixels || 600],
      });
      await new Promise(r => setTimeout(r, 60));
      return {direction: params.direction};
    }
    case 'press': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      const hasDbg = await ensureDebugger(tab.tabId);
      if (hasDbg) {
        const keyCode = params.key === 'Enter' ? 13 : params.key === 'Escape' ? 27 : params.key === 'Tab' ? 9 : 0;
        await sendCdp(tab.tabId, 'Input.dispatchKeyEvent', {
          type: 'keyDown',
          key: params.key,
          code: params.key,
          ...(keyCode ? {windowsVirtualKeyCode: keyCode} : {}),
        });
        await sendCdp(tab.tabId, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: params.key,
          code: params.key,
          ...(keyCode ? {windowsVirtualKeyCode: keyCode} : {}),
        });
        await new Promise(r => setTimeout(r, 300));
      }
      return {key: params.key};
    }
    case 'read': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      await ensureOverlay(tab.tabId, 'Reading page content...');
      const [{result}] = await chrome.scripting.executeScript({
        target: {tabId: tab.tabId},
        func: limit => {
          const text = (document.body?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
          return {
            title: document.title,
            url: location.href,
            text: text.slice(0, limit),
            truncated: text.length > limit,
          };
        },
        args: [params.maxChars || 8000],
      });
      return result;
    }
    case 'eval': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      const hasDbg = await ensureDebugger(tab.tabId);
      if (!hasDbg) {
        throw new Error('Could not attach debugger for JS eval.');
      }
      const res = await sendCdp(tab.tabId, 'Runtime.evaluate', {
        expression: `(() => { const v = (${params.expression}); return typeof v === 'function' ? v() : v; })()`,
        returnByValue: true,
        awaitPromise: true,
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.text || 'Evaluation failed');
      }
      return res.result?.value ?? null;
    }
    case 'screenshot': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      return await takeScreenshot(tab.tabId, params);
    }
    case 'recordStart': {
      const tab = await resolveGroupTab(params.tabId, groupTitle);
      const res = await recordStart(tab.tabId, params);
      return {...res, url: tab.url, title: tab.title};
    }
    case 'recordStop': {
      return await recordStop(params.recId);
    }
    case 'setMode': {
      return {background: backgroundMode};
    }
    case 'closeTab': {
      return await closeTab(params.tabId, groupTitle);
    }
    case 'closeGroup': {
      return await closeGroup(groupTitle);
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
