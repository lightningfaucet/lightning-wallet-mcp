'use strict';

// Pin the LF API base BEFORE requiring the client (it reads the env at import).
process.env.LIGHTNING_WALLET_API_URL = 'https://lf.test/api';

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { LightningFaucetClient } = require('../dist/lightning-faucet.js');
const { PolicyDenied } = require('../dist/pre-payment-hook.js');

const API = 'https://lf.test/api';
const HOOK = 'https://hook.test/policy';
const realFetch = global.fetch;

const jsonResponse = (obj, ok = true, status = 200) => ({ ok, status, json: async () => obj });

afterEach(() => {
  global.fetch = realFetch;
  delete process.env.PRE_PAYMENT_HOOK_URL;
  delete process.env.PRE_PAYMENT_HOOK_TIMEOUT_MS;
  delete process.env.PRE_PAYMENT_HOOK_FAIL_MODE;
});

// Build a fetch stub. `hook` decides the hook response (or 'timeout'); records
// whether the funds-moving LF payment action was ever sent.
function stubFetch(hook) {
  const state = { paymentExecuted: false, hookCalled: false };
  global.fetch = async (url, opts) => {
    if (url === HOOK) {
      state.hookCalled = true;
      if (hook === 'timeout') {
        return new Promise((_, reject) => {
          opts.signal.addEventListener('abort', () => {
            const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
          });
        });
      }
      return jsonResponse(hook);
    }
    // Otherwise it's the LF backend (single POST endpoint, action in the body).
    const body = JSON.parse(opts.body);
    if (body.action === 'whoami') return jsonResponse({ success: true, type: 'agent', id: 7 });
    if (body.action === 'l402_pay') {
      state.paymentExecuted = true;
      return jsonResponse({ success: true, status_code: 200, body: '{"ok":true}' });
    }
    return jsonResponse({ success: true });
  };
  return state;
}

test('deny: l402Pay raises PolicyDenied and executes NO payment', async () => {
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  const state = stubFetch({ decision: 'deny', reason: { code: 'over_limit', message: 'exceeds delegation ceiling' } });
  const client = new LightningFaucetClient('test-key');

  await assert.rejects(
    () => client.l402Pay('https://api.example/paid', 'GET', undefined, 1000),
    (err) => err instanceof PolicyDenied && err.code === 'over_limit'
  );
  assert.equal(state.paymentExecuted, false, 'payment must not execute on deny');
  assert.equal(state.hookCalled, true);
});

test('allow: l402Pay proceeds and executes the payment', async () => {
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  const state = stubFetch({ decision: 'allow' });
  const client = new LightningFaucetClient('test-key');

  const res = await client.l402Pay('https://api.example/paid', 'GET', undefined, 1000);
  assert.equal(state.paymentExecuted, true);
  assert.equal(res.statusCode, 200);
});

test('unconfigured: no hook call, payment proceeds unchanged', async () => {
  // PRE_PAYMENT_HOOK_URL intentionally unset.
  const state = stubFetch({ decision: 'deny' }); // would deny IF the hook were called
  const client = new LightningFaucetClient('test-key');

  await client.l402Pay('https://api.example/paid', 'GET', undefined, 1000);
  assert.equal(state.hookCalled, false, 'hook must not be contacted when unconfigured');
  assert.equal(state.paymentExecuted, true);
});

test('timeout: fail-closed denies and executes NO payment', async () => {
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  process.env.PRE_PAYMENT_HOOK_TIMEOUT_MS = '50';
  const state = stubFetch('timeout');
  const client = new LightningFaucetClient('test-key');

  await assert.rejects(
    () => client.l402Pay('https://api.example/paid', 'GET', undefined, 1000),
    (err) => err instanceof PolicyDenied && err.code === 'policy_hook_unavailable'
  );
  assert.equal(state.paymentExecuted, false);
});

test('proposal_id is unique per payment attempt', async () => {
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  const ids = [];
  global.fetch = async (url, opts) => {
    if (url === HOOK) {
      ids.push(JSON.parse(opts.body).proposal_id);
      return jsonResponse({ decision: 'allow' });
    }
    const body = JSON.parse(opts.body);
    if (body.action === 'whoami') return jsonResponse({ success: true, id: 7 });
    return jsonResponse({ success: true, status_code: 200, body: '{}' });
  };
  const client = new LightningFaucetClient('test-key');
  await client.l402Pay('https://api.example/a', 'GET', undefined, 1000);
  await client.l402Pay('https://api.example/b', 'GET', undefined, 1000);
  assert.equal(ids.length, 2);
  assert.notEqual(ids[0], ids[1]);
  assert.ok(ids[0] && ids[1]);
});

test('nostrZap is gated by the hook (deny blocks it, no payment)', async () => {
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  let zapExecuted = false;
  global.fetch = async (url, opts) => {
    if (url === HOOK) return jsonResponse({ decision: 'deny', reason: { message: 'blocked' } });
    const body = JSON.parse(opts.body);
    if (body.action === 'whoami') return jsonResponse({ success: true, id: 7 });
    if (body.action === 'nostr_zap') { zapExecuted = true; return jsonResponse({ success: true }); }
    return jsonResponse({ success: true });
  };
  const client = new LightningFaucetClient('test-key');
  await assert.rejects(() => client.nostrZap('alice@example.com', 500), (err) => err instanceof PolicyDenied);
  assert.equal(zapExecuted, false);
});

test('keysend is also gated by the hook (deny blocks it)', async () => {
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  const state = stubFetch({ decision: 'deny', reason: { message: 'blocked' } });
  // Record keysend action separately.
  const prev = global.fetch;
  global.fetch = async (url, opts) => {
    if (url !== HOOK) {
      const body = JSON.parse(opts.body);
      if (body.action === 'keysend') state.paymentExecuted = true;
    }
    return prev(url, opts);
  };
  const client = new LightningFaucetClient('test-key');

  await assert.rejects(() => client.keysend('02abc', 500, 'hi'), (err) => err instanceof PolicyDenied);
  assert.equal(state.paymentExecuted, false);
});

test('deny: link_account and link_user with merge_balance consult the hook and send NO link request (bb#942)', async () => {
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  const sent = [];
  global.fetch = async (url, opts) => {
    if (url === HOOK) return jsonResponse({ decision: 'deny', reason: { code: 'cap', message: 'denied' } });
    const body = JSON.parse(opts.body);
    sent.push(body.action);
    if (body.action === 'whoami') return jsonResponse({ success: true, type: 'agent', id: 7 });
    return jsonResponse({ success: true });
  };
  const client = new LightningFaucetClient('test-key');
  await assert.rejects(() => client.linkAccount('AAAA-BBBB-CCCC-DDDD', true), (e) => e instanceof PolicyDenied);
  // Omitted merge_balance defaults to true on the backend, so it must be gated too.
  await assert.rejects(() => client.linkAccount('AAAA-BBBB-CCCC-DDDD'), (e) => e instanceof PolicyDenied);
  await assert.rejects(() => client.linkUser('abcd1234efgh5678', true), (e) => e instanceof PolicyDenied);
  assert.ok(!sent.includes('link_account') && !sent.includes('link_user'));
  // Without merge_balance there is nothing to sweep: no hook, request goes through.
  await client.linkAccount('AAAA-BBBB-CCCC-DDDD', false);
  assert.ok(sent.includes('link_account'));
});

test('deny: callTool place_bet/play_dice/prediction_place_bet never return uncertain_outcome on PolicyDenied (bb#942)', async () => {
  const { callTool } = require('../dist/tools.js');
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  global.fetch = async (url) => (url === HOOK ? jsonResponse({ decision: 'deny', reason: { code: 'cap', message: 'denied' } }) : jsonResponse({ success: true, type: 'agent', id: 7 }));
  const client = new LightningFaucetClient('test-key');
  const session = { requireClient: () => client, getClient: () => client };
  const cases = [
    ['prediction_place_bet', { market_id: 1, position: 'yes', amount_sats: 100, expected_odds_pct: 50, expected_line_version: 1, idempotency_key: 'k1-abcdefgh' }],
    ['play_dice', { amount_sats: 5, target: 5000, direction: 'over', idempotency_key: 'k2-abcdefgh' }],
  ];
  for (const [name, args] of cases) {
    const r = await callTool(name, args, { session, creds: {} });
    const text = r.content[0].text;
    assert.ok(!text.includes('uncertain_outcome'), `${name}: ${text}`);
    assert.equal(r.isError, true, name);
  }
});
