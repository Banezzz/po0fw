import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../clash/po0fw.sh', import.meta.url));
const TOKEN = 'pgnfw_fixture0';
const PRIMARY = 'https://43.142.1.200/api/firewall';
const LEGACY = 'https://124.221.69.228/api/firewall';
const CONSOLE = 'https://console.po0.io/modules/servers/penguin/api/firewall.php';
const OK = '{"enabled":true,"whitelist":[{"ip":"203.0.113.0\\/24","slot":0}],"limit":5,"currentIp":"203.0.113.0\\/24"}\n200';
const REDIRECT = '\n302';
const DOWN = 'curl: (28) timed out\n000';
const UNAUTHORIZED = '{"code":401,"message":"Unauthorized"}\n401';

// Runs the real script with a stub curl that replays responses and records requests.
async function run(tokens, responses, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'po0fw-test-'));
  try {
    responses.forEach((body, i) => writeFileSync(join(dir, `r${i + 1}`), body));
    writeFileSync(join(dir, 'requests'), '');
    writeFileSync(join(dir, 'curl'), `#!/bin/sh
for url; do
  # Real curl rejects --option=value.
  case "$url" in --*=*) echo "curl: option $url: is unknown"; exit 2 ;; esac
done
echo "$3 $url" >>"$STUB/requests"
cat "$STUB/r$(wc -l <"$STUB/requests" | tr -d ' ')"
`);
    chmodSync(join(dir, 'curl'), 0o755);
    const child = spawn('sh', [SCRIPT, '-v'], { env: {
      PATH: `${dir}:${process.env.PATH}`, STUB: dir, PO0FW_CONF: join(dir, 'none'), PO0FW_STATE_DIR: dir,
      PO0FW_NOTIFY: 'off', PO0FW_RETRY_BASE: '0', PO0FW_TOKENS: tokens, ...extraEnv,
    } });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    const requests = readFileSync(join(dir, 'requests'), 'utf8').trim().split('\n').filter(Boolean);
    return { code, output, requests };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('token only: primary endpoint, no serviceId needed', async () => {
  const { code, output, requests } = await run(TOKEN, [OK]);
  assert.deepEqual(requests, [`POST ${PRIMARY}/${TOKEN}/add`]);
  assert.match(output, /✅/);
  assert.equal(code, 0);
});

test('every accepted token format in one list', async () => {
  const { code, requests } = await run([
    `${TOKEN}a@1`, `1467:${TOKEN}b`, `${CONSOLE}?action=add&serviceId=2000&token=${TOKEN}c`,
    `${PRIMARY}/${TOKEN}d/add?slot=2`,
  ].join('|'), [OK, OK, OK, OK]);
  assert.deepEqual(requests, [
    `POST ${PRIMARY}/${TOKEN}a/add?slot=1`, `POST ${PRIMARY}/${TOKEN}b/add`,
    `POST ${PRIMARY}/${TOKEN}c/add`, `POST ${PRIMARY}/${TOKEN}d/add?slot=2`,
  ]);
  assert.equal(code, 0);
});

test('fails over through console (with serviceId) to the legacy endpoint', async () => {
  const { code, requests } = await run(`1467:${TOKEN}@0`, [DOWN, 'oops\n503', OK]);
  assert.deepEqual(requests, [
    `POST ${PRIMARY}/${TOKEN}/add?slot=0`,
    `GET ${CONSOLE}?action=add&serviceId=1467&token=${TOKEN}&slot=0`,
    `POST ${LEGACY}/${TOKEN}/add?slot=0`,
  ]);
  assert.equal(code, 0);
});

test('without serviceId the console endpoint is skipped', async () => {
  const { requests } = await run(TOKEN, [DOWN, OK]);
  assert.deepEqual(requests, [`POST ${PRIMARY}/${TOKEN}/add`, `POST ${LEGACY}/${TOKEN}/add`]);
});

test('invalid token reports a clear error and never prints the token', async () => {
  const withSid = await run(`1467:${TOKEN}`, [REDIRECT, UNAUTHORIZED]);
  assert.match(withSid.output, /HTTP 401 Unauthorized/);
  const tokenOnly = await run(TOKEN, [REDIRECT, REDIRECT, REDIRECT]);
  assert.match(tokenOnly.output, /HTTP 302 接口返回跳转，多半是 token 无效/);
  for (const { code, output } of [withSid, tokenOnly]) {
    assert.equal(code, 1);
    assert.ok(!output.includes(TOKEN));
  }
});

test('PO0FW_API: known hosts are ignored, a custom endpoint is used alone', async () => {
  const known = await run(TOKEN, [OK], { PO0FW_API: CONSOLE });
  assert.deepEqual(known.requests, [`POST ${PRIMARY}/${TOKEN}/add`]);
  const custom = await run(`1467:${TOKEN}`, [OK], { PO0FW_API: 'https://example.test/fw' });
  assert.deepEqual(custom.requests, [`GET https://example.test/fw?action=add&serviceId=1467&token=${TOKEN}`]);
});
