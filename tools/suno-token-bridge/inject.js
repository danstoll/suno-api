// Runs in the page's own JS world on suno.com (manifest "world": "MAIN").
// 1. Watches Suno's own generate requests and lifts the browser-token header plus
//    the body's token_provider, handing each fresh token to relay.js.
// 2. On request (the popup's Refresh button), makes one throwaway generation on
//    the Create page so Suno mints a new token, then restores your form.
// Nothing is printed or stored in the page.
(() => {
  if (window.__sunoTokenBridge) return;
  window.__sunoTokenBridge = true;

  const GENERATE = /\/api\/generate\/v2/;   // has been v2/ and v2-web/
  const post = (msg) => window.postMessage({ __sunoTokenBridge: msg.kind, ...msg }, location.origin);
  let lastToken = null;
  let onToken = null;                        // resolver while a refresh waits

  function provide(token, rawBody) {
    if (!token || token === lastToken) return;
    lastToken = token;
    let provider;
    try { if (typeof rawBody === 'string') provider = JSON.parse(rawBody)?.token_provider ?? undefined; } catch { /* not JSON */ }
    post({ kind: 'token', token, provider });
    if (onToken) { onToken(); onToken = null; }
  }

  function headerValue(h, name) {
    if (!h) return undefined;
    try {
      if (typeof h.get === 'function') return h.get(name) ?? undefined;
      if (Array.isArray(h)) { const p = h.find(x => String(x?.[0]).toLowerCase() === name); return p?.[1]; }
      for (const k of Object.keys(h)) if (k.toLowerCase() === name) return h[k];
    } catch { /* exotic container */ }
    return undefined;
  }

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : input?.url;
      if (url && GENERATE.test(url)) {
        const token = headerValue(init?.headers, 'browser-token') ?? headerValue(input?.headers, 'browser-token');
        if (token) provide(token, init?.body);
      }
    } catch { /* never break a real generation */ }
    return origFetch.apply(this, arguments);
  };

  const XO = XMLHttpRequest.prototype.open, XH = XMLHttpRequest.prototype.setRequestHeader, XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (m, url) { this.__stbUrl = String(url); return XO.apply(this, arguments); };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    if (String(k).toLowerCase() === 'browser-token') this.__stbToken = v;
    return XH.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    try { if (this.__stbToken && GENERATE.test(this.__stbUrl || '')) provide(this.__stbToken, body); } catch { /* ignore */ }
    return XS.apply(this, arguments);
  };

  // ── Refresh: one throwaway generation on the Create page ──────────────────
  // Selectors checked against suno.com/create on 2026-11-23.
  const S = (ms) => new Promise(r => setTimeout(r, ms));
  const $ = (sel) => document.querySelector(sel);
  const button = (label) => [...document.querySelectorAll('button')]
    .find(b => b.offsetParent && (b.getAttribute('aria-label') === label || b.textContent.trim() === label));

  function setVal(el, v) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // The lyrics box is a Lexical editor: paste collapses newlines, beforeinput doesn't.
  async function setLyrics(lines) {
    const ed = $('[aria-label="Lyrics editor"]');
    ed.focus();
    document.getSelection().selectAllChildren(ed);
    ed.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
    await S(50);
    lines.forEach((l, i) => {
      if (i) ed.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertParagraph', bubbles: true, cancelable: true }));
      if (l) ed.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: l, bubbles: true, cancelable: true }));
    });
  }

  async function waitFor(fn, ms) {
    for (let t = 0; t < ms; t += 250) { const v = fn(); if (v) return v; await S(250); }
    return null;
  }

  async function refresh() {
    if (!/\/create/.test(location.pathname)) return { ok: false, reason: 'not on the Create page' };
    if (!$('[aria-label="Lyrics editor"]')) { button('Advanced')?.click(); await S(800); }
    const style = await waitFor(() => $('textarea[aria-label="Styles"]'), 8000);
    const title = $('input[placeholder="Song Title (Optional)"]');
    const ed = $('[aria-label="Lyrics editor"]');
    if (!style || !title || !ed) return { ok: false, reason: 'Create form not found (Suno layout may have changed)' };

    const saved = { style: style.value, title: title.value, lyrics: ed.innerText.replace(/\n$/, '') };
    setVal(style, 'short solo felt piano sketch, instrumental');
    setVal(title, 'token refresh');
    await setLyrics(['[Instrumental]']);
    await S(400);

    const create = button('Create song');
    if (!create || create.disabled) return { ok: false, reason: 'Create button unavailable' };
    const got = new Promise(r => { onToken = () => r(true); });
    create.click();
    const ok = await Promise.race([got, S(30000).then(() => false)]);
    onToken = null;

    await S(1500);   // let Suno take the request before the form changes again
    setVal(style, saved.style);
    setVal(title, saved.title);
    await setLyrics(saved.lyrics ? saved.lyrics.split('\n') : ['']);

    return ok ? { ok: true }
      : { ok: false, reason: 'no token seen within 30 s. Suno may be showing a "verify you are human" check in that tab' };
  }

  window.addEventListener('message', async (e) => {
    if (e.source !== window || e.data?.__sunoTokenBridge !== 'refresh') return;
    let result;
    try { result = await refresh(); } catch (err) { result = { ok: false, reason: String(err?.message ?? err) }; }
    post({ kind: 'refresh-result', ...result });
  });
})();
