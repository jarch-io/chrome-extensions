// Service Worker for Local JS Overrider
// Manages dynamic redirect rules via chrome.declarativeNetRequest

const STORAGE_KEY = 'overrider_rules';
const NEXT_ID_KEY = 'overrider_next_id';
const GLOBAL_ENABLED_KEY = 'overrider_global_enabled';
const MIN_RULE_ID = 100;

// Convert our rule model to a DNR rule
function toDnrRule(rule) {
  const dnr = {
    id: rule.id,
    priority: 1,
    condition: {
      resourceTypes: rule.resourceTypes || ['script'],
    },
    action: {
      type: 'redirect',
    },
  };

  if (rule.matchType === 'regex') {
    dnr.condition.regexFilter = rule.matchPattern;
    if (rule.regexSubstitution) {
      dnr.action.redirect = { regexSubstitution: rule.regexSubstitution };
    } else {
      dnr.action.redirect = { url: rule.redirectUrl };
    }
  } else {
    dnr.condition.urlFilter = rule.matchPattern;
    dnr.action.redirect = { url: rule.redirectUrl };
  }

  return dnr;
}

// Get global enabled state
async function isGlobalEnabled() {
  const data = await chrome.storage.local.get(GLOBAL_ENABLED_KEY);
  // Default to false (off) — user must explicitly enable
  return data[GLOBAL_ENABLED_KEY] === true;
}

// Get all stored rules
async function getRules() {
  const data = await chrome.storage.local.get([STORAGE_KEY, NEXT_ID_KEY]);
  return {
    rules: data[STORAGE_KEY] || [],
    nextId: data[NEXT_ID_KEY] || MIN_RULE_ID,
  };
}

// Save rules to storage and sync DNR
async function saveRules(rules, nextId) {
  await chrome.storage.local.set({
    [STORAGE_KEY]: rules,
    [NEXT_ID_KEY]: nextId,
  });
  await syncDnrRules(rules);
}

// Validate a regex rule before adding it
async function validateRegexRule(rule) {
  if (rule.matchType !== 'regex') return { isSupported: true };
  return chrome.declarativeNetRequest.isRegexSupported({
    regex: rule.matchPattern,
    isCaseSensitive: true,
  });
}

// Sync DNR dynamic rules to match stored rules
async function syncDnrRules(rules) {
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existing.map((r) => r.id);

  const globalOn = await isGlobalEnabled();

  if (!globalOn) {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds,
      addRules: [],
    });
    return;
  }

  const enabledRules = rules.filter((r) => r.enabled);
  const addRules = [];
  const errors = [];

  for (const r of enabledRules) {
    const validation = await validateRegexRule(r);
    if (!validation.isSupported) {
      errors.push({ id: r.id, name: r.name, reason: validation.reason });
      continue;
    }
    addRules.push(toDnrRule(r));
  }

  try {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds,
      addRules,
    });
  } catch (err) {
    // If batch fails, try adding rules one by one to isolate the bad one
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds,
      addRules: [],
    });
    for (const dnr of addRules) {
      try {
        await chrome.declarativeNetRequest.updateDynamicRules({
          removeRuleIds: [],
          addRules: [dnr],
        });
      } catch (e) {
        const r = rules.find((rule) => rule.id === dnr.id);
        errors.push({ id: dnr.id, name: r?.name || `Rule ${dnr.id}`, reason: e.message });
      }
    }
  }

  // Store errors so panel can display them
  await chrome.storage.session.set({ rule_errors: errors });
}

// CRUD operations
async function addRule(ruleData) {
  const { rules, nextId } = await getRules();
  const newRule = {
    id: nextId,
    name: ruleData.name || `Rule ${nextId}`,
    enabled: ruleData.enabled !== false,
    matchType: ruleData.matchType || 'urlFilter',
    matchPattern: ruleData.matchPattern,
    resourceTypes: ruleData.resourceTypes || ['script'],
    redirectUrl: ruleData.redirectUrl || '',
    regexSubstitution: ruleData.regexSubstitution || '',
  };
  rules.push(newRule);
  await saveRules(rules, nextId + 1);
  return newRule;
}

async function updateRule(id, updates) {
  const { rules, nextId } = await getRules();
  const idx = rules.findIndex((r) => r.id === id);
  if (idx === -1) throw new Error(`Rule ${id} not found`);
  Object.assign(rules[idx], updates);
  await saveRules(rules, nextId);
  return rules[idx];
}

async function deleteRule(id) {
  const { rules, nextId } = await getRules();
  const filtered = rules.filter((r) => r.id !== id);
  if (filtered.length === rules.length) throw new Error(`Rule ${id} not found`);
  await saveRules(filtered, nextId);
}

async function toggleRule(id) {
  const { rules, nextId } = await getRules();
  const rule = rules.find((r) => r.id === id);
  if (!rule) throw new Error(`Rule ${id} not found`);
  rule.enabled = !rule.enabled;
  await saveRules(rules, nextId);
  return rule;
}

async function setGlobalEnabled(enabled) {
  await chrome.storage.local.set({ [GLOBAL_ENABLED_KEY]: enabled });
  const { rules } = await getRules();
  await syncDnrRules(rules);
  return enabled;
}

// Track intercepted requests (only works in unpacked extensions)
// Batched writes to avoid storage spam
let logBuffer = [];
let logFlushTimer = null;

function setupTracking() {
  if (!chrome.declarativeNetRequest.onRuleMatchedDebug) return;

  // Increase session storage quota from default 1MB to 10MB
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });

  chrome.declarativeNetRequest.onRuleMatchedDebug.addListener(async (info) => {
    // Don't track anything if globally disabled
    const on = await isGlobalEnabled();
    if (!on) return;

    // Cap buffer to avoid unbounded memory growth
    if (logBuffer.length >= 50) return;

    logBuffer.push({
      timestamp: Date.now(),
      ruleId: info.rule.ruleId,
      // Truncate long URLs to save space
      url: info.request.url.slice(0, 200),
      tabId: info.request.tabId,
    });

    // Flush every 3 seconds instead of per-request
    if (!logFlushTimer) {
      logFlushTimer = setTimeout(flushLog, 3000);
    }
  });
}

async function flushLog() {
  logFlushTimer = null;
  if (logBuffer.length === 0) return;

  const entries = logBuffer.splice(0);

  // Enrich with rule names in batch
  const { rules } = await getRules();
  const ruleMap = new Map(rules.map((r) => [r.id, r]));
  for (const entry of entries) {
    const rule = ruleMap.get(entry.ruleId);
    if (rule) {
      entry.ruleName = rule.name;
      entry.redirectUrl = rule.redirectUrl || rule.regexSubstitution || '';
    }
  }

  const sessionData = await chrome.storage.session.get('intercept_log');
  const log = sessionData.intercept_log || [];
  log.push(...entries);
  // Keep last 50 entries to stay well under session storage quota
  if (log.length > 50) log.splice(0, log.length - 50);
  try {
    await chrome.storage.session.set({ intercept_log: log });
  } catch {
    // If still over quota, drop everything and start fresh
    await chrome.storage.session.set({ intercept_log: entries.slice(-10) });
  }
}

// Message handler for DevTools panel
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = async () => {
    try {
      switch (msg.action) {
        case 'getRules': {
          const { rules } = await getRules();
          const globalEnabled = await isGlobalEnabled();
          const errData = await chrome.storage.session.get('rule_errors');
          const ruleErrors = errData.rule_errors || [];
          return { success: true, rules, globalEnabled, ruleErrors };
        }
        case 'addRule':
          return { success: true, rule: await addRule(msg.data) };
        case 'updateRule':
          return { success: true, rule: await updateRule(msg.id, msg.data) };
        case 'deleteRule':
          await deleteRule(msg.id);
          return { success: true };
        case 'toggleRule':
          return { success: true, rule: await toggleRule(msg.id) };
        case 'setGlobalEnabled': {
          const enabled = await setGlobalEnabled(msg.enabled);
          return { success: true, enabled };
        }
        case 'getLog': {
          // Flush pending entries before reading
          await flushLog();
          const sessionData = await chrome.storage.session.get('intercept_log');
          let log = sessionData.intercept_log || [];
          if (msg.tabId) {
            log = log.filter((e) => e.tabId === msg.tabId);
          }
          return { success: true, log };
        }
        case 'clearLog':
          await chrome.storage.session.set({ intercept_log: [] });
          return { success: true };
        case 'testUrl': {
          try {
            const resp = await fetch(msg.url, { method: 'HEAD', mode: 'no-cors' });
            // no-cors returns opaque response (status 0) — that's still reachable
            return { success: true, reachable: true, status: resp.status, sslNote: false };
          } catch (fetchErr) {
            // SSL self-signed certs fail in service worker fetch
            // If it's https, assume it might be a cert issue
            const isHttps = msg.url.startsWith('https://');
            return {
              success: true,
              reachable: false,
              sslNote: isHttps,
              error: fetchErr.message,
            };
          }
        }
        default:
          return { success: false, error: 'Unknown action' };
      }
    } catch (err) {
      return { success: false, error: err.message };
    }
  };

  handler().then(sendResponse);
  return true; // keep channel open for async response
});

// On startup, sync DNR rules to match global state (clears rules if OFF)
async function init() {
  const { rules } = await getRules();
  await syncDnrRules(rules);
}

init();
setupTracking();
