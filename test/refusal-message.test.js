const { test } = require('node:test');
const assert = require('node:assert/strict');
const { callTool } = require('../dist/tools.js');
const { LightningFaucetClient } = require('../dist/lightning-faucet.js');

const client = new LightningFaucetClient('lf_' + '0'.repeat(40));
const session = { keySource: 'header', getClient: () => client, setClient() {}, requireClient: () => client };

async function refuse(reply, name, args) {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => reply });
  try {
    const res = await callTool(name, args, { session, creds: {} });
    assert.equal(res.isError, true);
    return JSON.parse(res.content[0].text);
  } finally { globalThis.fetch = original; }
}

test('a refusal keeps the explanation, not only the code', async () => {
  const out = await refuse(
    { success: false, error: 'account_not_linked', message: 'Link this operator to an account first.', http_code: 403 },
    'get_earn_status', {});
  assert.equal(out.error, 'account_not_linked');
  assert.equal(out.message, 'Link this operator to an account first.');
  assert.equal(out.http_code, 403);
});

test('an owner limit refusal carries the numbers the agent needs', async () => {
  const out = await refuse(
    { success: false, error: 'owner_cap_per_day', message: 'Over the daily limit.', limit_sats: 2000, remaining_today_sats: 150, allowed_sats: 120, tool: 'send_sats' },
    'get_agent_limits', {});
  assert.equal(out.limit_sats, 2000);
  assert.equal(out.remaining_today_sats, 150);
  assert.equal(out.allowed_sats, 120);
  assert.equal(out.tool, 'send_sats');
});

test('message is cleaned like error, and not repeated when identical', async () => {
  const same = await refuse({ success: false, error: 'Nope', message: 'Nope' }, 'get_earn_status', {});
  assert.equal('message' in same, false);
  const odd = await refuse({ success: false, error: 'x', message: { a: 1 } }, 'get_earn_status', {});
  assert.equal('message' in odd, false);
  const long = await refuse({ success: false, error: 'x', message: 'y'.repeat(5000) }, 'get_earn_status', {});
  assert.ok(long.message.length < 1000);
});

test('plain English "at" survives; stack frames do not', () => {
  const { sanitizeErrorMessage } = require('../dist/tools.js');
  const help = 'The owner can change it at https://lightningfaucet.com/casino/profile/#account';
  assert.equal(sanitizeErrorMessage(help), help);
  assert.equal(sanitizeErrorMessage('boom\n    at foo (/srv/app/x.js:10:5)\n    at bar (y.js:1:1)'), 'boom');
  assert.equal(sanitizeErrorMessage('boom at foo (/srv/app/x.js:10:5)'), 'boom');
  assert.equal(sanitizeErrorMessage('boom at foo (/srv/a.ts:10:5) at bar (/srv/b.ts:1:1)'), 'boom');
});
