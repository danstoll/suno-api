// Isolated-world content script: the bridge between inject.js (page world)
// and the background worker.
window.addEventListener('message', (e) => {
  if (e.source !== window || e.origin !== location.origin) return;
  const d = e.data;
  if (d?.__sunoTokenBridge === 'token' && typeof d.token === 'string') {
    chrome.runtime.sendMessage({ type: 'token', token: d.token, provider: d.provider });
  } else if (d?.__sunoTokenBridge === 'refresh-result') {
    chrome.runtime.sendMessage({ type: 'refresh-result', ok: !!d.ok, reason: d.reason ?? null });
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'refresh') window.postMessage({ __sunoTokenBridge: 'refresh' }, location.origin);
});
