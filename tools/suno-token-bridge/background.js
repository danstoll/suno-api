// Service worker: delivers captured tokens to suno-api, polls token health,
// keeps the toolbar badge current, notifies on expiry, and runs Refresh.
// suno-api runs in the homelab on the Dell (studio-suno-api), not on this PC.
const API = 'http://10.0.0.100:3060/api/browser_token';
const CREATE_URL = 'https://suno.com/create';

async function setBadge(state) {
  const look = {
    ok:      { text: 'OK',  color: '#2e7d32', title: 'Token held and working' },
    stale:   { text: 'EXP', color: '#c62828', title: 'Suno rejected the token: press Refresh' },
    none:    { text: '—',   color: '#757575', title: 'No token held: press Refresh' },
    offline: { text: 'OFF', color: '#ef6c00', title: 'suno-api on the Dell (10.0.0.100:3060) is not reachable' },
    busy:    { text: '…',   color: '#1565c0', title: 'Refreshing the token' },
  }[state];
  await chrome.action.setBadgeText({ text: look.text });
  await chrome.action.setBadgeBackgroundColor({ color: look.color });
  await chrome.action.setTitle({ title: `Suno Token Bridge: ${look.title}` });
}

const stateOf = (s) => !s ? 'offline' : !s.held ? 'none' : s.rejected ? 'stale' : 'ok';

function notify(id, title, message, withRefresh = false) {
  chrome.notifications.create(id, {
    type: 'basic', iconUrl: 'icon128.png', priority: withRefresh ? 2 : 0, title, message,
    ...(withRefresh ? { buttons: [{ title: 'Refresh now (1 song, ~10 credits)' }] } : {}),
  });
}

async function poll() {
  let status = null;
  try { status = await (await fetch(API, { cache: 'no-store' })).json(); } catch { /* server down */ }
  const state = stateOf(status);
  const { lastState, refreshing } = await chrome.storage.local.get(['lastState', 'refreshing']);
  await chrome.storage.local.set({ status, lastState: state, checkedAt: Date.now() });
  await setBadge(refreshing ? 'busy' : state);
  if (state === 'stale' && lastState !== 'stale') {
    notify('stale', 'Suno token expired', 'suno-api can\'t generate until the token is refreshed.', true);
  }
  return status;
}

async function deliver(token, provider) {
  try {
    const r = await fetch(API, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, provider }),
    });
    const d = await r.json().catch(() => ({}));
    await chrome.storage.local.set({ lastDelivery: { at: Date.now(), ok: r.ok && !!d.held, error: d.error ?? null } });
    if (r.ok && d.held) notify('fresh', 'Suno token refreshed', 'suno-api has a fresh token and can generate again.');
  } catch (e) {
    await chrome.storage.local.set({ lastDelivery: { at: Date.now(), ok: false, error: String(e?.message ?? e) } });
  }
  await poll();
}

// Find (or open) a Create tab, wait for it to load, then ask the page to generate.
async function startRefresh() {
  await chrome.storage.local.set({ refreshing: true, lastRefresh: { at: Date.now(), state: 'running' } });
  await setBadge('busy');
  let [tab] = await chrome.tabs.query({ url: 'https://suno.com/create*' });
  if (!tab) tab = await chrome.tabs.create({ url: CREATE_URL, active: true });
  else await chrome.tabs.update(tab.id, { active: true });
  await settle(tab.id);
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'refresh' });
  } catch {
    // The tab was open before the extension was installed or updated, so its
    // scripts aren't in it. Reload so the token hook loads before Suno's app.
    await chrome.tabs.reload(tab.id);
    await new Promise(r => setTimeout(r, 1000));
    await settle(tab.id);
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'refresh' });
    } catch {
      await finishRefresh(false, 'could not reach the Suno tab even after reloading it');
    }
  }
}

async function settle(tabId) {
  for (let i = 0; i < 60; i++) {
    const t = await chrome.tabs.get(tabId);
    if (t.status === 'complete') break;
    await new Promise(r => setTimeout(r, 500));
  }
  await new Promise(r => setTimeout(r, 3000));   // let Suno's app hydrate
}

async function finishRefresh(ok, reason) {
  await chrome.storage.local.set({ refreshing: false, lastRefresh: { at: Date.now(), state: ok ? 'ok' : 'failed', reason } });
  if (!ok) notify('refresh-failed', 'Token refresh failed', reason || 'Unknown reason.');
  await poll();
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'token') { deliver(msg.token, msg.provider); return; }
  if (msg?.type === 'refresh-result') { finishRefresh(msg.ok, msg.reason); return; }
  if (msg?.type === 'refresh') { startRefresh(); return; }
  if (msg?.type === 'poll') { poll().then(s => reply(s)); return true; }
  if (msg?.type === 'open') { chrome.tabs.create({ url: CREATE_URL }); }
});

chrome.notifications.onButtonClicked.addListener((id, idx) => {
  if (id === 'stale' && idx === 0) startRefresh();
  chrome.notifications.clear(id);
});
chrome.notifications.onClicked.addListener((id) => chrome.notifications.clear(id));

const arm = () => { chrome.alarms.create('poll', { periodInMinutes: 1 }); chrome.storage.local.set({ refreshing: false }); poll(); };
chrome.runtime.onInstalled.addListener(arm);
chrome.runtime.onStartup.addListener(arm);
chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'poll') poll(); });
