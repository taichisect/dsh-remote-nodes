// Popup page logic: compact bridge status with reconnect / options buttons.
// Plain ES module, no build step.

const els = {
  pill: document.getElementById('state-pill'),
  url: document.getElementById('bridge-url'),
  tabCount: document.getElementById('tab-count'),
  browserId: document.getElementById('browser-id'),
  lastError: document.getElementById('last-error'),
  reconnect: document.getElementById('reconnect'),
  options: document.getElementById('options'),
  message: document.getElementById('message'),
};

const STATE_LABELS = {
  unconfigured: ['未配置', 'warn'],
  connecting: ['连接中', 'warn'],
  connected: ['注册中', 'warn'],
  registered: ['已连接', 'ok'],
  reconnecting: ['重连中', 'warn'],
  disconnected: ['未连接', 'err'],
  stopped: ['已停止', 'err'],
};

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) resolve({ ok: false, error: { code: 'internal', message: lastError.message } });
      else resolve(response || { ok: false, error: { code: 'internal', message: 'no response from service worker' } });
    });
  });
}

async function refresh() {
  const response = await send({ type: 'bridge.status' });
  if (!response || !response.ok) {
    els.message.textContent = (response && response.error && response.error.message) || '无法连接到扩展后台';
    return;
  }
  const status = response.status || {};
  const [label, kind] = STATE_LABELS[status.state] || [status.state || '未知', 'warn'];
  els.pill.textContent = label;
  els.pill.className = `pill ${kind}`;
  els.url.textContent = status.bridge_url || '—';
  els.tabCount.textContent = Number.isFinite(status.tab_count) ? String(status.tab_count) : '—';
  els.browserId.textContent = status.browser_id || '—';
  els.lastError.textContent = status.last_error || '—';
  els.lastError.style.display = status.last_error ? '' : 'none';
}

els.reconnect.addEventListener('click', async () => {
  els.reconnect.disabled = true;
  els.message.textContent = '正在重新连接…';
  try {
    const response = await send({ type: 'bridge.reconnect' });
    const status = response.status || {};
    els.message.textContent =
      response.ok && status.registered ? '已重新连接' : `连接失败：${status.last_error || '桥接不可达'}`;
    await refresh();
  } finally {
    els.reconnect.disabled = false;
  }
});

els.options.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message && message.type === 'bridge.status') void refresh();
});

void (async () => {
  await refresh();
  setInterval(() => void refresh(), 1500);
})();
