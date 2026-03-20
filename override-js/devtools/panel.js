// DevTools Panel logic for JS Overrider

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// State
let currentRules = [];
let editingId = null;
let globalEnabled = false;

// --- Messaging ---

function sendMsg(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          console.warn('sendMsg error:', chrome.runtime.lastError.message);
          resolve(null);
          return;
        }
        resolve(resp);
      });
    } catch {
      // Extension context invalidated — extension was reloaded
      resolve(null);
    }
  });
}

// --- Toast ---

let toastTimer = null;
function toast(text, duration = 2000) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

// --- Tabs ---

$$('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.tab-btn').forEach((b) => b.classList.remove('active'));
    $$('.tab-content').forEach((c) => c.classList.remove('active'));
    btn.classList.add('active');
    $(`#tab-${btn.dataset.tab}`).classList.add('active');
    if (btn.dataset.tab === 'log') refreshLog();
    if (btn.dataset.tab === 'server') testServerConnection();
  });
});

// --- Global toggle ---

$('#global-toggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  const resp = await sendMsg({ action: 'setGlobalEnabled', enabled });
  if (resp?.success) {
    globalEnabled = resp.enabled;
    updateGlobalState();
    toast(globalEnabled ? 'Overrider ON' : 'Overrider OFF');
  }
});

function updateGlobalState() {
  $('#global-toggle').checked = globalEnabled;
  $('#global-status').textContent = globalEnabled ? 'ON' : 'OFF';
  $('#global-status').className = 'global-status-text ' + (globalEnabled ? 'on' : 'off');
  // Dim the rules table when globally off
  $('#rules-container').style.opacity = globalEnabled ? '1' : '0.5';
}

// --- Rules rendering ---

async function loadRules() {
  const resp = await sendMsg({ action: 'getRules' });
  if (resp?.success) {
    currentRules = resp.rules;
    globalEnabled = resp.globalEnabled || false;
    updateGlobalState();
    renderRules();
    // Show rule validation errors
    if (resp.ruleErrors && resp.ruleErrors.length > 0) {
      const msgs = resp.ruleErrors.map((e) => `"${e.name}": ${e.reason}`).join('\n');
      toast('Rule errors: ' + msgs, 5000);
    }
  }
}

function renderRules() {
  const tbody = $('#rules-body');
  const empty = $('#empty-state');

  if (currentRules.length === 0) {
    tbody.innerHTML = '';
    empty.style.display = 'block';
    return;
  }

  empty.style.display = 'none';
  tbody.innerHTML = currentRules
    .map(
      (r) => `
    <tr data-id="${r.id}">
      <td>
        <label class="toggle">
          <input type="checkbox" ${r.enabled ? 'checked' : ''} data-action="toggle" data-id="${r.id}">
          <span class="slider"></span>
        </label>
      </td>
      <td>${esc(r.name)}</td>
      <td><span class="type-badge ${r.matchType}">${r.matchType}</span></td>
      <td title="${esc(r.matchPattern)}">${esc(truncate(r.matchPattern, 40))}</td>
      <td title="${esc(r.redirectUrl || r.regexSubstitution)}">${esc(truncate(r.redirectUrl || r.regexSubstitution, 40))}</td>
      <td>${(r.resourceTypes || []).join(', ')}</td>
      <td>
        <div class="btn-group">
          <button class="btn btn-sm" data-action="edit" data-id="${r.id}">Edit</button>
          <button class="btn btn-sm btn-danger" data-action="delete" data-id="${r.id}">Del</button>
        </div>
      </td>
    </tr>`
    )
    .join('');
}

function esc(str) {
  const d = document.createElement('div');
  d.textContent = str || '';
  return d.innerHTML;
}

function truncate(str, max) {
  if (!str) return '';
  return str.length > max ? str.slice(0, max) + '...' : str;
}

// --- Table event delegation ---

$('#rules-body').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const id = parseInt(btn.dataset.id, 10);
  const action = btn.dataset.action;

  if (action === 'delete') {
    if (!confirm('Delete this rule?')) return;
    const resp = await sendMsg({ action: 'deleteRule', id });
    if (resp?.success) {
      toast('Rule deleted');
      loadRules();
    }
  } else if (action === 'edit') {
    const rule = currentRules.find((r) => r.id === id);
    if (rule) openForm(rule);
  }
});

$('#rules-body').addEventListener('change', async (e) => {
  const input = e.target.closest('[data-action="toggle"]');
  if (!input) return;
  const id = parseInt(input.dataset.id, 10);
  const resp = await sendMsg({ action: 'toggleRule', id });
  if (resp?.success) {
    toast(resp.rule.enabled ? 'Rule enabled' : 'Rule disabled');
    loadRules();
  }
});

// --- Form ---

$('#btn-add').addEventListener('click', () => openForm(null));
$('#btn-add-first').addEventListener('click', () => openForm(null));
$('#btn-cancel').addEventListener('click', closeForm);
$('#btn-save').addEventListener('click', saveForm);
$('#btn-test').addEventListener('click', testUrl);

$('#form-match-type').addEventListener('change', () => {
  const isRegex = $('#form-match-type').value === 'regex';
  $('#regex-sub-row').classList.toggle('visible', isRegex);
});

function openForm(rule) {
  editingId = rule ? rule.id : null;
  $('#form-title').textContent = rule ? 'Edit Rule' : 'Add Rule';
  $('#form-rule-id').value = rule ? rule.id : '';
  $('#form-name').value = rule ? rule.name : '';
  $('#form-match-type').value = rule ? rule.matchType : 'urlFilter';
  $('#form-pattern').value = rule ? rule.matchPattern : '';
  $('#form-redirect').value = rule ? rule.redirectUrl || '' : '';
  $('#form-regex-sub').value = rule ? rule.regexSubstitution || '' : '';

  const isRegex = (rule ? rule.matchType : 'urlFilter') === 'regex';
  $('#regex-sub-row').classList.toggle('visible', isRegex);

  // Resource types
  const types = rule ? rule.resourceTypes || ['script'] : ['script'];
  $$('.checkbox-group input[type="checkbox"]').forEach((cb) => {
    cb.checked = types.includes(cb.value);
  });

  $('#guide-box').classList.remove('visible');
  $('#rule-form').style.display = 'block';
  $('#form-name').focus();
}

function closeForm() {
  $('#rule-form').style.display = 'none';
  editingId = null;
}

async function saveForm() {
  const name = $('#form-name').value.trim();
  const matchType = $('#form-match-type').value;
  const matchPattern = $('#form-pattern').value.trim();
  const redirectUrl = $('#form-redirect').value.trim();
  const regexSubstitution = $('#form-regex-sub').value.trim();

  if (!matchPattern) {
    toast('Match pattern is required');
    return;
  }
  if (!redirectUrl && !regexSubstitution) {
    toast('Redirect URL or regex substitution is required');
    return;
  }

  const resourceTypes = [];
  $$('.checkbox-group input[type="checkbox"]:checked').forEach((cb) => {
    resourceTypes.push(cb.value);
  });

  if (resourceTypes.length === 0) {
    toast('Select at least one resource type');
    return;
  }

  const data = {
    name: name || matchPattern,
    matchType,
    matchPattern,
    resourceTypes,
    redirectUrl: matchType === 'regex' && regexSubstitution ? '' : redirectUrl,
    regexSubstitution: matchType === 'regex' ? regexSubstitution : '',
  };

  let resp;
  if (editingId !== null) {
    resp = await sendMsg({ action: 'updateRule', id: editingId, data });
  } else {
    resp = await sendMsg({ action: 'addRule', data });
  }

  if (resp?.success) {
    toast(editingId !== null ? 'Rule updated' : 'Rule added');
    closeForm();
    loadRules();
  } else {
    toast('Error: ' + (resp?.error || 'unknown'));
  }
}

async function testUrl() {
  let url = $('#form-redirect').value.trim();
  const regexSub = $('#form-regex-sub').value.trim();

  // If using regex substitution, extract the server origin to test connectivity
  if (!url && regexSub) {
    const originMatch = regexSub.match(/^(https?:\/\/[^/]+)/);
    if (originMatch) {
      url = originMatch[1] + '/';
    } else {
      toast('Cannot extract server URL from regex substitution');
      return;
    }
  }

  if (!url) {
    toast('No redirect URL to test');
    return;
  }

  toast('Testing...');
  const resp = await sendMsg({ action: 'testUrl', url });

  if (resp?.success && resp.reachable) {
    toast('Server is reachable!');
    $('#guide-box').classList.remove('visible', 'ssl-guide');
  } else if (resp?.sslNote) {
    toast('Cannot verify (SSL/self-signed cert)');
    showSslGuide(url);
  } else {
    toast('Server is not reachable');
    if (url.includes('localhost') || url.includes('127.0.0.1')) {
      const match = url.match(/:(\d+)/);
      const port = match ? match[1] : '8765';
      const guideBox = $('#guide-box');
      guideBox.innerHTML =
        `<strong>Destination not reachable.</strong> You need a local server serving your files.<br>` +
        `Quick start with the bundled helper:<br>` +
        `<code id="guide-cmd">node server/serve.js ${port} /path/to/your/js/files</code><br>` +
        `<small>Click the command to copy it. Or use any HTTP server (Apache, nginx, etc).</small>`;
      guideBox.classList.remove('ssl-guide');
      guideBox.classList.add('visible');
    }
  }
}

function showSslGuide(url) {
  const origin = url.match(/^(https?:\/\/[^/]+)/)?.[1] || url;
  const guideBox = $('#guide-box');
  guideBox.classList.add('ssl-guide');

  guideBox.innerHTML =
    `<strong>SSL/self-signed certificate detected.</strong><br>` +
    `The extension cannot verify <code>${esc(origin)}</code> due to a self-signed or invalid certificate.<br><br>` +
    `<strong>Options to fix:</strong><br>` +
    `<strong>1.</strong> Open <code id="guide-cmd">${esc(origin)}</code> in your browser and accept the certificate.<br>` +
    `<strong>2.</strong> Use <code>http://</code> instead of <code>https://</code> for local servers.<br>` +
    `<strong>3.</strong> Start the bundled server (HTTP, no cert needed):<br>` +
    `<code id="guide-cmd-http">node server/serve.js 8765 /path/to/your/js/files</code><br><br>` +
    `<small>Click any <code>code</code> block to copy. After accepting the cert in your browser, click "Test URL" again.</small>`;

  guideBox.classList.add('visible');
}

// Copy command on click
document.addEventListener('click', (e) => {
  const guideCode = e.target.closest('#guide-box code[id]');
  if (guideCode) {
    navigator.clipboard.writeText(guideCode.textContent).then(() => {
      toast('Copied!');
    });
  }
});

// --- Log ---

async function refreshLog() {
  const filterTab = $('#log-filter-tab').checked;
  const tabId = filterTab ? chrome.devtools.inspectedWindow.tabId : null;

  const resp = await sendMsg({ action: 'getLog', tabId });
  const tbody = $('#log-body');
  const empty = $('#log-empty');

  if (!resp?.success || !resp.log || resp.log.length === 0) {
    tbody.innerHTML = '';
    empty.style.display = 'block';
    return;
  }

  empty.style.display = 'none';
  const entries = resp.log.slice().reverse(); // newest first
  tbody.innerHTML = entries
    .map(
      (e) => `
    <tr>
      <td>${new Date(e.timestamp).toLocaleTimeString()}</td>
      <td>${esc(e.ruleName || `#${e.ruleId}`)}</td>
      <td title="${esc(e.url)}">${esc(truncate(e.url, 50))}</td>
      <td title="${esc(e.redirectUrl)}">${esc(truncate(e.redirectUrl, 50))}</td>
    </tr>`
    )
    .join('');
}

$('#btn-refresh-log').addEventListener('click', refreshLog);
$('#btn-clear-log').addEventListener('click', async () => {
  await sendMsg({ action: 'clearLog' });
  refreshLog();
  toast('Log cleared');
});

// --- Server Status ---

function extractOrigins(rules) {
  const origins = new Set();
  for (const r of rules) {
    const url = r.redirectUrl || r.regexSubstitution || '';
    const match = url.match(/^(https?:\/\/[^/]+)/);
    if (match) origins.add(match[1]);
  }
  return [...origins];
}

async function refreshServerStatus() {
  const container = $('#server-status');
  const origins = extractOrigins(currentRules);

  if (origins.length === 0) {
    container.innerHTML = '';
    return;
  }

  const results = await Promise.all(
    origins.map(async (origin) => {
      const resp = await sendMsg({ action: 'testUrl', url: origin });
      const status = resp?.reachable ? 'ok' : (resp?.sslNote ? 'ssl' : 'error');
      return { origin, status };
    })
  );

  container.innerHTML = '<span class="server-label">Servers:</span>' +
    results
      .map(
        (r) => {
          const dotClass = r.status === 'ok' ? 'ok' : (r.status === 'ssl' ? 'unknown' : 'error');
          const label = r.status === 'ok' ? '(up)' : (r.status === 'ssl' ? '(SSL - check browser)' : '(down)');
          return `<span class="server-entry">` +
            `<span class="status-dot ${dotClass}"></span>` +
            `${esc(r.origin)} ${label}` +
            `</span>`;
        }
      )
      .join('');
}

// --- Server Tab ---

const SRV_CONFIG_KEY = 'overrider_server_config';

async function loadServerConfig() {
  const data = await chrome.storage.local.get(SRV_CONFIG_KEY);
  const config = data[SRV_CONFIG_KEY] || { port: 8765, directory: '', servePath: '' };
  $('#srv-port').value = config.port;
  $('#srv-directory').value = config.directory;
  $('#srv-serve-path').value = config.servePath;
  updateServerCommand();
}

async function saveServerConfig() {
  const port = parseInt($('#srv-port').value, 10) || 8765;
  const directory = $('#srv-directory').value.trim();
  const servePath = $('#srv-serve-path').value.trim();
  await chrome.storage.local.set({
    [SRV_CONFIG_KEY]: { port, directory, servePath },
  });
  updateServerCommand();
  toast('Server config saved');
  testServerConnection();
}

function updateServerCommand() {
  const port = $('#srv-port').value || '8765';
  const dir = $('#srv-directory').value.trim() || '/path/to/your/files';
  const servePath = $('#srv-serve-path').value.trim() || '/path/to/extension/server/serve.js';
  $('#srv-command').textContent = `node ${servePath} ${port} ${dir}`;
}

async function testServerConnection() {
  const port = $('#srv-port').value || '8765';
  const url = `http://localhost:${port}/`;
  const banner = $('#srv-status-banner');
  const statusText = $('#srv-status-text');

  statusText.textContent = 'Testing...';
  banner.className = 'server-panel-status';
  banner.querySelector('.status-dot').className = 'status-dot unknown';

  const resp = await sendMsg({ action: 'testUrl', url });

  if (resp?.reachable) {
    banner.className = 'server-panel-status connected';
    banner.querySelector('.status-dot').className = 'status-dot ok';
    statusText.textContent = `Connected — http://localhost:${port}`;
    toast('Server is running!');
  } else {
    banner.className = 'server-panel-status disconnected';
    banner.querySelector('.status-dot').className = 'status-dot error';
    statusText.textContent = `Not reachable — http://localhost:${port}`;
    toast('Server is not reachable');
  }
}

$('#srv-save-config').addEventListener('click', saveServerConfig);
$('#srv-test-connection').addEventListener('click', testServerConnection);
$('#srv-serve-path').addEventListener('input', updateServerCommand);
$('#srv-port').addEventListener('input', updateServerCommand);
$('#srv-directory').addEventListener('input', updateServerCommand);

$('#srv-copy-cmd').addEventListener('click', () => {
  const cmd = $('#srv-command').textContent;
  navigator.clipboard.writeText(cmd).then(() => toast('Command copied!'));
});

// --- Init ---

loadRules().then(() => refreshServerStatus());
loadServerConfig();
// No automatic polling — user clicks Refresh or interacts to update status
