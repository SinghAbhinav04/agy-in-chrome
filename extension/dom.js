// Deep DOM helpers shared by every injected snippet. They walk the document,
// open and closed shadow roots, and same-origin iframes, give elements an
// accessible-style name, and map element boxes to top-level viewport
// coordinates (the frame CDP mouse events use).
(() => {
  if (window.__agyDom) return;
  const HUD = '__agy_pilot_hud_host__';

  function shadowOf(el) {
    if (el.shadowRoot) return el.shadowRoot;
    // Closed shadow roots are only reachable through the extension API, and
    // in practice they only appear on custom elements (tag names with "-").
    if (!el.localName.includes('-')) return null;
    try {
      return globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) || null;
    } catch {
      return null;
    }
  }

  function roots(doc = document, out = []) {
    out.push(doc);
    for (const el of doc.querySelectorAll('*')) {
      if (el.id === HUD) continue;
      const sr = shadowOf(el);
      if (sr) roots(sr, out);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        let d = null;
        try {
          d = el.contentDocument;
        } catch {}
        if (d?.documentElement) roots(d, out);
      }
    }
    return out;
  }

  function all(sel) {
    const out = [];
    for (const r of roots()) for (const el of r.querySelectorAll(sel)) out.push(el);
    return out;
  }

  function one(sel) {
    const fast = document.querySelector(sel);
    if (fast) return fast;
    for (const r of roots()) {
      if (r === document) continue;
      const el = r.querySelector(sel);
      if (el) return el;
    }
    return null;
  }

  const byUid = uid => one(`[data-agy-uid="${CSS.escape(uid)}"]`);

  // Box in top-level viewport CSS pixels (adds same-origin iframe offsets).
  function box(el) {
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.top;
    let win = el.ownerDocument.defaultView;
    while (win && win !== window) {
      let f = null;
      try {
        f = win.frameElement;
      } catch {}
      if (!f) break;
      const fr = f.getBoundingClientRect();
      x += fr.left + f.clientLeft;
      y += fr.top + f.clientTop;
      win = win.parent;
    }
    return {x, y, width: r.width, height: r.height, cx: x + r.width / 2, cy: y + r.height / 2};
  }

  function atPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let i = 0; el && i < 12; i++) {
      const sr = shadowOf(el);
      if (sr?.elementFromPoint) {
        const inner = sr.elementFromPoint(x, y);
        if (inner && inner !== el) {
          el = inner;
          continue;
        }
      }
      if (el.tagName === 'IFRAME') {
        let d = null;
        try {
          d = el.contentDocument;
        } catch {}
        if (d) {
          const r = el.getBoundingClientRect();
          x -= r.left + el.clientLeft;
          y -= r.top + el.clientTop;
          const inner = d.elementFromPoint(x, y);
          if (inner) {
            el = inner;
            continue;
          }
        }
      }
      break;
    }
    return el;
  }

  const clean = s => String(s || '').trim().replace(/\s+/g, ' ');

  // Roughly the accessible name: aria-label, aria-labelledby, <label>, text,
  // placeholder/title/alt, then icon alt text, then name/id.
  function label(el) {
    let s = clean(el.getAttribute('aria-label'));
    if (!s) {
      const ids = el.getAttribute('aria-labelledby');
      const rootNode = el.getRootNode();
      if (ids && rootNode.getElementById) {
        s = clean(ids.split(/\s+/).map(id => rootNode.getElementById(id)?.innerText || '').join(' '));
      }
    }
    if (!s && el.labels?.length) s = clean(el.labels[0].innerText);
    const tag = el.tagName;
    if (!s && tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') s = clean(el.innerText);
    if (!s) s = clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'));
    if (!s && tag === 'INPUT' && /^(submit|button|reset)$/i.test(el.type)) s = clean(el.value);
    if (!s) {
      const icon = el.querySelector?.('img[alt], [aria-label], svg title');
      if (icon) s = clean(icon.getAttribute('alt') || icon.getAttribute('aria-label') || icon.textContent);
    }
    if (!s) s = clean(el.getAttribute('name') || el.id);
    return s;
  }

  // Element, then its scrollable ancestors (crossing shadow roots and frames),
  // ending with the page.
  function* scrollChain(el) {
    const seen = new Set();
    for (let n = el; n; ) {
      if (n.nodeType === 1 && !seen.has(n)) {
        seen.add(n);
        const st = (n.ownerDocument.defaultView || window).getComputedStyle(n);
        const canY = /(auto|scroll|overlay)/.test(st.overflowY) && n.scrollHeight > n.clientHeight + 1;
        const canX = /(auto|scroll|overlay)/.test(st.overflowX) && n.scrollWidth > n.clientWidth + 1;
        if (canY || canX) yield n;
      }
      if (n.parentElement) n = n.parentElement;
      else if (n.getRootNode?.().host) n = n.getRootNode().host;
      else {
        let f = null;
        try {
          f = n.ownerDocument?.defaultView?.frameElement;
        } catch {}
        n = f || null;
      }
    }
    yield document.scrollingElement || document.documentElement;
  }

  const INTERACTIVE =
    'a, button, input:not([type="hidden"]), textarea, select, summary, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="option"], [role="slider"], [contenteditable=""], [contenteditable="true"], [tabindex="0"]';

  // Same-origin iframes that are still loading (cross-origin ones are skipped).
  function framesPending() {
    let n = 0;
    for (const f of document.querySelectorAll('iframe')) {
      const src = f.getAttribute('src') || '';
      if (!src || src.startsWith('javascript:')) continue;
      try {
        const d = f.contentDocument;
        if (d && (d.readyState === 'loading' || (d.URL === 'about:blank' && !src.startsWith('about:')))) n++;
      } catch {}
    }
    return n;
  }

  window.__agyDom = {framesPending, roots, all, one, byUid, box, atPoint, label, shadowOf, scrollChain, INTERACTIVE};
})();
