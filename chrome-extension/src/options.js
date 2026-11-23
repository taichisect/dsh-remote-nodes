// Options page logic. Plain ES module, no build step.
// Talks to the service worker through chrome.runtime.sendMessage.

const els = {
  host: document.getElementById('host'),
  port: document.getElementById('port'),
  token: document.getElementById('token'),
  showToken: document.getElementById('show-token'),
  save: document.getElementById('save'),
  test: document.getElementById('test'),
  reconnect: document.getElementById('reconnect'),
  clear: document.getElementById('clear'),
  message: document.getElementById('message'),
  statePill: document.getElementById('state-pill'),
  stateDetail: document.getElementById('state-detail'),
  bridgeUrl: document.getElementById('bridge-url'),
  browserId: document.getElementById('browser-id'),
  extVersion: document.getElementById('ext-version'),
  configSource: document.getElementById('config-source'),
  lastError: document.getElementById('last-error'),
};

const STATE_LABELS = {
  unconfigured: ['未配置', 'warn'],
  connecting: ['连接中', 'warn'],
  connected: ['已连接（等待注册）', 'warn'],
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

function setMessage(text, kind) {
  els.message.textContent = text || '';
  els.message.className = `message${kind ? ` ${kind}` : ''}`;
}

function renderState(status) {
  if (!status) return;
  const [label, kind] = STATE_LABELS[status.state] || [status.state || '未知', 'warn'];
  els.statePill.textContent = label;
  els.statePill.className = `pill ${kind}`;
  els.stateDetail.textContent = status.registered ? '注册成功，节点可以使用浏览器能力' : '';
  els.bridgeUrl.textContent = status.bridge_url || '—';
  els.browserId.textContent = status.browser_id || '—';
  els.extVersion.textContent = status.extension_version || '—';
  els.configSource.textContent =
    status.config_source === 'config-file'
      ? 'bridge-config.json（节点托管模式）'
      : status.config_source === 'storage'
        ? '本页保存的设置'
        : '默认值（尚未配置令牌）';
  els.lastError.textContent = status.last_error || '—';
}

function renderConfig(data) {
  if (!data || !data.config) return;
  els.host.value = data.config.host || '';
  els.port.value = String(data.config.port || '');
  els.token.value = data.config.token || '';
  if (data.has_config_file) {
    els.configSource.textContent = 'bridge-config.json（节点托管模式）';
  }
}

async function refresh() {
  const response = await send({ type: 'bridge.status' });
  if (response && response.ok) renderState(response.status);
}

async function loadConfig() {
  const response = await send({ type: 'settings.get' });
  if (response && response.ok) renderConfig(response);
}

async function saveConfig() {
  const payload = {
    host: els.host.value.trim(),
    port: els.port.value.trim(),
    token: els.token.value.trim(),
  };
  const response = await send({ type: 'settings.save', config: payload });
  if (!response.ok) {
    setMessage(`保存失败：${(response.error && response.error.message) || '未知错误'}`, 'err');
    return false;
  }
  setMessage('已保存，正在重连…', 'ok');
  await refresh();
  return true;
}

els.showToken.addEventListener('change', () => {
  els.token.type = els.showToken.checked ? 'text' : 'password';
});

els.save.addEventListener('click', () => {
  void saveConfig();
});

els.test.addEventListener('click', async () => {
  els.test.disabled = true;
  setMessage('正在保存并测试连接…');
  try {
    if (!(await saveConfig())) return;
    const response = await send({ type: 'bridge.testConnection' });
    const status = response.status || {};
    if (response.ok && status.registered) {
      setMessage(`连接成功：${status.bridge_url || ''}`, 'ok');
    } else {
      setMessage(
        `连接失败：${(status.last_error || (response.error && response.error.message) || '节点桥接无响应')}`,
        'err',
      );
    }
    renderState(status);
  } finally {
    els.test.disabled = false;
  }
});

els.reconnect.addEventListener('click', async () => {
  els.reconnect.disabled = true;
  try {
    const response = await send({ type: 'bridge.reconnect' });
    const status = response.status || {};
    if (response.ok && status.registered) setMessage('已重新连接', 'ok');
    else setMessage(`重新连接失败：${status.last_error || '桥接不可达'}`, 'err');
    renderState(status);
  } finally {
    els.reconnect.disabled = false;
  }
});

els.clear.addEventListener('click', async () => {
  const response = await send({ type: 'settings.clear' });
  if (response.ok) {
    setMessage('已清除本地设置；托管模式会回退到 bridge-config.json', 'ok');
    await loadConfig();
    await refresh();
  } else {
    setMessage('清除失败', 'err');
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message && message.type === 'bridge.status') renderState(message.status);
});

void (async () => {
  await loadConfig();
  await refresh();
  setInterval(() => void refresh(), 2000);
})();
