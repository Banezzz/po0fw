import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const primary = '43.142.1.200';
const legacy = '124.221.69.228';
const fixtureToken = 'pgnfw_fixture';
const path = `/api/firewall/${fixtureToken}/add?slot=0`;
const surgeScript = read('../scripts/po0-firewall-whitelist.js');
const { default: runEgern } = await import(`data:text/javascript,${encodeURIComponent(read('../egern/po0-firewall-whitelist.js'))}`);

function read(relativePath) {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function json(status, value) {
  return { status, body: JSON.stringify(value) };
}

const applied = json(200, {
  enabled: true,
  currentIp: '203.0.113.9',
  whitelist: [{ ip: '203.0.113.0/24', slot: 0 }],
  limit: 5,
});
const appliedLegacy = json(200, {
  enabled: true,
  currentIp: '203.0.113.0/24',
  whitelist: ['203.0.113.9'],
  limit: 5,
});

async function simulate(client, responses, tokens = `${fixtureToken}@0`) {
  const requests = [];
  const notes = [];
  const values = new Map();
  function next(options) {
    const result = responses[requests.length];
    requests.push(options);
    return result;
  }

  if (client === 'Egern') {
    await runEgern({
      env: { tokens },
      http: { async post(url, options) {
        const response = next({ ...options, url });
        if (!response) throw new Error(url);
        return { status: response.status, text: async () => response.body };
      } },
      storage: {
        get: (key) => values.get(key),
        set: (key, value) => values.set(key, value),
        getJSON: (key) => values.get(key),
        setJSON: (key, value) => values.set(key, value),
      },
      notify: ({ body }) => notes.push(body),
    });
  } else {
    const storage = {
      read: (key) => values.get(key),
      write: (value, key) => values.set(key, value),
    };
    const httpClient = { post(options, callback) {
      const response = next(options);
      if (!response) callback(new Error(options.url));
      else callback(null, { status: response.status }, response.body);
    } };
    const env = {
      $argument: `tokens=${tokens}`,
      $httpClient: httpClient,
      $persistentStore: storage,
      $notification: { post: (_title, _subtitle, body) => notes.push(body) },
    };
    if (client === 'Loon') env.$loon = 'fixture';
    if (client === 'Stash') env.$environment = { 'stash-version': 'fixture' };
    if (client === 'QX') {
      values.set('po0fw_tokens', tokens);
      delete env.$argument;
      env.$prefs = { valueForKey: storage.read, setValueForKey: storage.write };
      env.$notify = env.$notification.post;
      env.$task = { async fetch(options) {
        const response = next(options);
        if (!response) throw new Error(options.url);
        return { statusCode: response.status, body: response.body };
      } };
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${client} did not finish`)), 1000);
      runInNewContext(surgeScript, { ...env, $done: () => { clearTimeout(timer); resolve(); } });
    });
  }
  return { requests, message: notes.join('\n'), values };
}

for (const client of ['Surge', 'Egern']) {
  for (const [name, responses, hosts, message] of [
    ['new API success', [applied], [primary], /✅.*\n.*203\.0\.113\.0\/24 📌0 ←/],
    ['new API connection failure', [null, appliedLegacy], [primary, legacy], /✅.*\n.*203\.0\.113\.9 ←/],
    ['new API server error', [json(503, {}), applied], [primary, legacy], /✅/],
    ['new API returned HTML', [{ status: 200, body: '<html>' }, applied], [primary, legacy], /✅/],
    ['new API redirected', [{ status: 302 }, applied], [primary, legacy], /✅/],
    ['slot conflict', [json(403, {})], [primary], /槽位冲突/],
    ['invalid token', [json(400, { message: fixtureToken })], [primary], /HTTP 400/],
    ['rate limited', [json(429, {})], [primary], /请求太频繁/],
    ['firewall disabled', [json(200, { enabled: false })], [primary], /防火墙未启用/],
    ['both APIs unavailable', [null, { status: 503, body: fixtureToken }], [primary, legacy], /新版 API.*旧版 API.*503/],
  ]) {
    test(`${client}: ${name}`, async () => {
      const result = await simulate(client, responses);
      assert.deepEqual(result.requests.map(({ url }) => url), hosts.map((host) => `https://${host}${path}`));
      assert.match(result.message, message);
      assert.ok(!result.message.includes(fixtureToken));
    });
  }
}

test('legacy module arguments and per-client direct options', async () => {
  for (const client of ['Surge', 'Stash', 'Shadowrocket', 'Loon', 'QX', 'Egern']) {
    const { requests } = await simulate(client, [applied, applied], `${fixtureToken}|${fixtureToken}_second@2`);
    assert.equal(requests.length, 2);
    assert.equal(new URL(requests[0].url).search, '');
    assert.equal(new URL(requests[1].url).search, '?slot=2');
    assert.equal(requests[0].policy || requests[0].node || requests[0].headers['X-Stash-Selected-Proxy'] || requests[0].opts.policy,
      client === 'QX' ? 'direct' : 'DIRECT');
    assert.equal(requests[0].redirect ?? requests[0]['auto-redirect'] ?? requests[0].opts?.redirection,
      client === 'Egern' ? 'manual' : false);
  }
});

test('all six install configurations route both endpoints directly', () => {
  for (const file of [
    'po0-firewall-whitelist.sgmodule', 'egern/po0-firewall-whitelist.yaml',
    'loon/po0-firewall-whitelist.plugin', 'quantumultx/po0-firewall-whitelist.snippet',
    'shadowrocket/po0-firewall-whitelist.srmodule', 'stash/po0-firewall-whitelist.stoverride',
  ]) {
    const config = read(`../${file}`);
    for (const ip of [primary, legacy]) {
      assert.match(config, new RegExp(`${ip.replaceAll('.', '\\.')}\/32(?:,\\s*direct,\\s*no-resolve|\\n\\s+policy: DIRECT\\n\\s+no_resolve: true)`, 'i'), file);
    }
  }
});
