import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const API = 'https://console.po0.io/modules/servers/penguin/api/firewall.php';
const IP_HOSTS = ['43.142.1.200', '124.221.69.228'];
const [PRIMARY, LEGACY] = IP_HOSTS.map((host) => (path) => `POST https://${host}/api/firewall/${path}`);
const TOKEN = 'pgnfw_fixture0';
const ITEM = `1467:${TOKEN}@0`;
const CLIENTS = ['Surge', 'Stash', 'Shadowrocket', 'Loon', 'QX', 'Egern', 'FlClash'];
const LONG_RETRY_CLIENTS = ['Loon', 'FlClash'];
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flclashModule = read('flclash/po0-firewall-whitelist.sgmodule');
const sharedScript = read('scripts/po0-firewall-whitelist.js');
const egernScript = read('egern/po0-firewall-whitelist.js')
  .replace(/^export default async function/m, 'globalThis.run = async function');

const json = (status, value) => ({ status, body: JSON.stringify(value) });
const applied = json(200, {
  enabled: true,
  currentIp: '203.0.113.9',
  whitelist: [{ ip: '203.0.113.0/24', slot: 0 }],
  limit: 5,
});

// Virtual clock: settle delays and retry backoff run in order without real waiting.
function createClock() {
  const timers = new Map();
  let now = 0;
  let nextId = 1;
  return {
    setTimeout(fn, ms = 0) {
      timers.set(nextId, { at: now + ms, fn });
      return nextId++;
    },
    clearTimeout: (id) => timers.delete(id),
    now: () => now,
    async runUntil(isDone) {
      while (!isDone()) {
        await new Promise((resolve) => setImmediate(resolve));
        if (isDone()) return;
        const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
        assert.ok(timer, 'script stalled without finishing');
        timers.delete(id);
        now = timer.at;
        timer.fn();
      }
    },
  };
}

// A null response simulates a transport failure whose error text contains the full URL.
async function simulate(client, responses, tokens = ITEM) {
  const requests = [];
  const notes = [];
  const logs = [];
  const values = new Map();
  const clock = createClock();
  let done = false;
  const next = (method, options) => {
    const response = responses[requests.length];
    requests.push({ ...options, method, at: clock.now() });
    if (!response) throw new Error(`failed: ${options.url}`);
    return response;
  };
  const env = {
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    console: { log: (line) => logs.push(line) },
  };

  if (client === 'Egern') {
    runInNewContext(egernScript, env);
    const fetch = (method) => async (url, options) => {
      const response = next(method, { ...options, url });
      return { status: response.status, text: async () => response.body };
    };
    env.run({
      env: { tokens },
      http: { get: fetch('GET'), post: fetch('POST') },
      storage: {
        get: (key) => values.get(key),
        set: (key, value) => values.set(key, value),
        getJSON: (key) => values.get(key),
        setJSON: (key, value) => values.set(key, value),
      },
      notify: ({ body }) => notes.push(body),
    }).then(() => { done = true; });
  } else {
    const post = (_title, _subtitle, body) => notes.push(body);
    env.$done = () => { done = true; };
    if (client === 'QX') {
      values.set('po0fw_tokens', tokens);
      env.$prefs = {
        valueForKey: (key) => values.get(key),
        setValueForKey: (value, key) => values.set(key, value),
      };
      env.$notify = post;
      env.$task = { async fetch(options) {
        const response = next(options.method, options);
        return { statusCode: response.status, body: response.body };
      } };
    } else {
      const send = (method) => (options, callback) => {
        let response;
        try {
          response = next(method, options);
        } catch (error) {
          callback(error);
          return;
        }
        callback(null, { status: response.status }, response.body);
      };
      env.$argument = client === 'FlClash'
        ? flclashModule.match(/argument="(.*)"$/m)[1].replace('{{{tokens}}}', tokens)
        : `tokens=${tokens}`;
      env.$httpClient = { get: send('GET'), post: send('POST') };
      env.$persistentStore = {
        read: (key) => values.get(key),
        write: (value, key) => values.set(key, value),
      };
      env.$notification = { post };
      if (client === 'Loon') env.$loon = 'fixture';
      if (client === 'Shadowrocket') env.$rocket = {};
      if (client === 'Surge' || client === 'FlClash') env.$environment = { 'surge-version': 'fixture' };
      if (client === 'Stash') env.$environment = { 'stash-version': 'fixture' };
    }
    runInNewContext(sharedScript, env);
  }
  await clock.runUntil(() => done);
  return { requests, message: notes.join('\n'), logs: logs.join('\n') };
}

for (const client of CLIENTS) {
  const attempts = LONG_RETRY_CLIENTS.includes(client) ? 4 : 3;
  for (const [name, responses, requestCount, message] of [
    ['success', [applied], 1, /✅.*\n.*203\.0\.113\.0\/24 📌0 ←/],
    ['connection failure then success', [null, applied], 2, /✅/],
    ['server error then success', [json(503, {}), applied], 2, /✅/],
    ['invalid token: 302 from the IP endpoint, then a clear 401', [{ status: 302, body: '' }, json(401, { code: 401, message: 'Unauthorized' })], 2, /HTTP 401 Unauthorized/],
    ['slot conflict is not retried', [json(403, { message: 'slot conflict' })], 1, /已在其它槽位/],
    ['firewall disabled', [json(200, { enabled: false })], 1, /防火墙未启用/],
    ['success body without whitelist', [json(200, { code: 200 })], 1, /无法确认是否加白/],
    ['endpoint moved', Array(attempts).fill({ status: 302, body: '' }), attempts, /接口返回跳转（HTTP 302）/],
    ['unreachable', [], attempts, /❌/],
  ]) {
    test(`${client}: ${name}`, async () => {
      const result = await simulate(client, responses);
      assert.equal(result.requests.length, requestCount);
      // Each retry moves on to the next endpoint, then wraps around.
      const expected = [
        PRIMARY(`${TOKEN}/add?slot=0`),
        `GET ${API}?action=add&serviceId=1467&token=${TOKEN}&slot=0`,
        LEGACY(`${TOKEN}/add?slot=0`),
      ];
      assert.deepEqual(
        result.requests.map(({ method, url }) => `${method} ${url}`),
        Array.from({ length: requestCount }, (_, i) => expected[i % expected.length]),
      );
      assert.match(result.message, message);
      assert.ok(!result.message.includes(TOKEN), 'token leaked into notification');
      assert.ok(!result.logs.includes(TOKEN), 'token leaked into log');
    });
  }

  test(`${client}: every accepted token format in one list`, async () => {
    const tokens = [
      `${TOKEN}a`,
      `${TOKEN}b@1`,
      `1467:${TOKEN}c`,
      `${API}?action=add&serviceId=2000&token=${TOKEN}d`,
      `https://${IP_HOSTS[0]}/api/firewall/${TOKEN}e/add?slot=2`,
    ].join('|');
    const { requests } = await simulate(client, Array(5).fill(applied), tokens);
    assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), [
      PRIMARY(`${TOKEN}a/add`),
      PRIMARY(`${TOKEN}b/add?slot=1`),
      PRIMARY(`${TOKEN}c/add`),
      PRIMARY(`${TOKEN}d/add`),
      PRIMARY(`${TOKEN}e/add?slot=2`),
    ]);
  });

  test(`${client}: token without serviceId skips the console endpoint`, async () => {
    const { requests, message } = await simulate(client, [null, applied], TOKEN);
    assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`),
      [PRIMARY(`${TOKEN}/add`), LEGACY(`${TOKEN}/add`)]);
    assert.match(message, /✅/);
  });
}

test('each client forces a direct request and does not follow redirects', async () => {
  const options = Object.fromEntries(await Promise.all(CLIENTS.map(async (client) => {
    const { requests: [request] } = await simulate(client, [applied]);
    if (client === 'Shadowrocket') assert.equal(request.headers['X-Surge-Policy'], 'DIRECT');
    return [client, {
      direct: request.policy ?? request.node ?? request.headers['X-Stash-Selected-Proxy'] ?? request.opts?.policy,
      redirect: request.redirect ?? request['auto-redirect'] ?? request.opts?.redirection,
    }];
  })));
  assert.deepEqual(options, {
    Surge: { direct: 'DIRECT', redirect: false },
    Stash: { direct: 'DIRECT', redirect: false },
    Shadowrocket: { direct: 'DIRECT', redirect: undefined },
    Loon: { direct: 'DIRECT', redirect: false },
    QX: { direct: 'direct', redirect: false },
    Egern: { direct: 'DIRECT', redirect: 'manual' },
    FlClash: { direct: 'DIRECT', redirect: false },
  });
});

test('retry schedule while the network stays down', async () => {
  for (const [client, seconds] of [
    ['Surge', [2, 4, 8]],
    ['Loon', [2, 8, 38, 148]],
    ['FlClash', [2, 8, 38, 148]],
  ]) {
    const { requests } = await simulate(client, []);
    assert.deepEqual(requests.map(({ at }) => at / 1000), seconds, client);
  }
});

test('every FlClash script selects the long retry and allows time for it', () => {
  const scripts = flclashModule.match(/^po0-fw-.*$/gm);
  assert.equal(scripts.length, 3);
  for (const line of scripts) assert.match(line, /,timeout=240,argument="retry=long&tokens=\{\{\{tokens\}\}\}"$/);
});

test('all install configurations route the API host directly', () => {
  for (const [file, rule] of [
    ['po0-firewall-whitelist.sgmodule', /^DOMAIN,console\.po0\.io,DIRECT$/m],
    ['flclash/po0-firewall-whitelist.sgmodule', /^DOMAIN,console\.po0\.io,DIRECT$/m],
    ['shadowrocket/po0-firewall-whitelist.srmodule', /^DOMAIN,console\.po0\.io,DIRECT$/m],
    ['loon/po0-firewall-whitelist.plugin', /^DOMAIN,console\.po0\.io,DIRECT$/m],
    ['clash/override.yaml', /^ {2}- DOMAIN,console\.po0\.io,DIRECT$/m],
    ['stash/po0-firewall-whitelist.stoverride', /^ {2}- DOMAIN,console\.po0\.io,DIRECT$/m],
    ['quantumultx/po0-firewall-whitelist.snippet', /^host, console\.po0\.io, direct$/m],
    ['egern/po0-firewall-whitelist.yaml', /match: console\.po0\.io\n\s+policy: DIRECT$/m],
  ]) {
    assert.match(read(file), rule, file);
    for (const host of IP_HOSTS) {
      const ip = host.replaceAll('.', '\\.');
      assert.match(read(file), new RegExp(`${ip}/32(,\\s*direct,\\s*no-resolve$|\\n\\s+policy: DIRECT\\n\\s+no_resolve: true$)`, 'im'), file);
    }
  }
});
