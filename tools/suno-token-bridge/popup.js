const LABEL = {
  ok: 'Token working',
  stale: 'Expired: press Refresh token',
  none: 'No token yet: press Refresh token',
  offline: 'suno-api is not running',
  busy: 'Refreshing… watch the Suno tab',
};

function ago(ms) {
  if (!ms) return '–';
  const m = Math.round((Date.now() - ms) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

async function refreshView() {
  const status = await chrome.runtime.sendMessage({ type: 'poll' });
  const { lastDelivery, refreshing, lastRefresh } = await chrome.storage.local.get(['lastDelivery', 'refreshing', 'lastRefresh']);
  const state = refreshing ? 'busy' : !status ? 'offline' : !status.held ? 'none' : status.rejected ? 'stale' : 'ok';
  const el = document.getElementById('state');
  el.className = `state ${state}`;
  el.textContent = LABEL[state] + (lastRefresh?.state === 'failed' && !refreshing ? ` (last refresh failed: ${lastRefresh.reason})` : '');
  document.getElementById('age').textContent = status?.capturedAt ? ago(status.capturedAt) : '–';
  document.getElementById('uses').textContent = status ? `${status.uses} generation${status.uses === 1 ? '' : 's'}` : '–';
  document.getElementById('delivery').textContent = lastDelivery ? `${ago(lastDelivery.at)}${lastDelivery.ok ? '' : ' (failed)'}` : '–';
  document.getElementById('refresh').disabled = !!refreshing || state === 'offline';
}

document.getElementById('refresh').onclick = async () => {
  document.getElementById('refresh').disabled = true;
  await chrome.runtime.sendMessage({ type: 'refresh' });
  setTimeout(refreshView, 500);
};
document.getElementById('check').onclick = refreshView;
document.getElementById('open').onclick = () => chrome.runtime.sendMessage({ type: 'open' });
chrome.storage.onChanged.addListener(refreshView);
refreshView();
