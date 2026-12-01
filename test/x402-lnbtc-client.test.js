'use strict';
// End-to-end client behaviour for x402 lnbtc: mock seller + mock LF backend behind global fetch.
process.env.LIGHTNING_WALLET_API_URL = 'https://lf.test/api';
const { test, afterEach, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { LightningFaucetClient } = require('../dist/lightning-faucet.js');
const { PolicyDenied } = require('../dist/pre-payment-hook.js');
const x = require('../dist/x402-lnbtc.js');
const { makeInvoice } = require('./lnbtc-invoice-helper.js');

const SELLER_KEY = '0000000000000000000000000000000000000000000000000000000000000001';
const PAY_TO = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const EVIL_KEY = '00000000000000000000000000000000000000000000000000000000000000ff';
const URL_A = 'https://api.example.com/article/A';
const HOOK = 'https://hook.test/policy';
const realFetch = global.fetch;
const sha = (b) => createHash('sha256').update(b).digest();
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });

let st;
beforeEach(() => { st = { payInvoiceCalls: [], l402PayCalls: 0, hook: [], sellerHits: [], paid: null, preimages: new Map() }; });
afterEach(() => { global.fetch = realFetch; delete process.env.PRE_PAYMENT_HOOK_URL; delete process.env.LIGHTNING_WALLET_X402_LNBTC; });

/** seller(): returns the 402 challenge for the request; verifies the payment on the paid retry. */
function install({ offers, backend = {}, hookDecision = { decision: 'allow' }, resourceUrl } = {}) {
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u === HOOK) { st.hook.push(JSON.parse(opts.body)); return json(hookDecision); }
    if (u === 'https://lf.test/api') {
      const body = JSON.parse(opts.body);
      if (body.action === 'whoami') return json({ success: true, type: 'agent', id: 7 });
      if (body.action === 'pay_invoice') {
        st.payInvoiceCalls.push(body.invoice);
        if (backend.pending) return json({ success: false, error: 'in flight', pending: true });
        const dec = x.decodeInvoice(body.invoice);
        const pre = st.preimages.get(dec.paymentHash) ?? '11'.repeat(32);
        return json({ success: true, preimage: backend.preimage ?? pre, payment_hash: dec.paymentHash, amount_sats: Number(dec.amountMsat / 1000n), platform_fee_sats: 1, routing_fee_sats: 0 });
      }
      if (body.action === 'l402_pay') { st.l402PayCalls++; return json({ success: true, status_code: 200, body: '{"via":"backend"}', payment_protocol: 'x402', usdc_amount: 0.03 }); }
      return json({ success: true });
    }
    // seller
    const headers = Object.fromEntries(new Headers(opts.headers).entries());
    st.sellerHits.push({ url: u, method: opts.method, headers });
    const sig = headers['payment-signature'];
    const request = { method: opts.method, url: u, headers: { accept: headers.accept, ...(headers['content-type'] ? { 'content-type': headers['content-type'] } : {}) }, body: opts.body };
    if (!sig) {
      const o = typeof offers === 'function' ? offers(request, st) : offers;
      return json({ error: 'payment required' }, 402, { 'payment-required': b64({ x402Version: 2, resource: { url: resourceUrl ?? u }, accepts: o }) });
    }
    const payload = JSON.parse(Buffer.from(sig, 'base64').toString());
    const v = x.verifyLnbtcProof(payload.accepted.extra.invoice, payload.payload.preimage, PAY_TO);
    st.paid = { payload, ...v, expected: x.httpRequestHash(request, payload.accepted.extra.requestBindingParams.headers) };
    return json({ article: 'A body' }, 200, { 'payment-response': b64({ success: true, transaction: v.paymentHash, network: x.LNBTC_MAINNET }) });
  };
}

function lnbtcOffer(request, over = {}) {
  const now = Math.floor(Date.now() / 1000);
  const bound = over.headers ?? [];
  const requestHash = over.requestHash ?? x.httpRequestHash(request, bound);
  const pre = sha(Buffer.from('preimage-' + Math.random()));
  const paymentHash = sha(pre).toString('hex');
  const invoice = makeInvoice({
    privKey: over.invoiceKey ?? SELLER_KEY, currency: over.currency ?? 'bc', amountMsat: over.invoiceMsat ?? BigInt(over.amount ?? '25000'),
    createdAt: over.createdAt ?? now, expiry: over.invoiceExpiry ?? 300, paymentHash, descriptionHash: over.descHash ?? requestHash,
  });
  st.preimages.set(paymentHash, pre.toString('hex'));
  return {
    scheme: 'exact', network: x.LNBTC_MAINNET, amount: over.amount ?? '25000', asset: 'BTC', payTo: PAY_TO, maxTimeoutSeconds: 300,
    extra: { assetTransferMethod: 'bolt11', paymentFlow: 'upfront', requestHash, requestBindingProfile: over.profile ?? 'http:1', requestBindingParams: over.params ?? { headers: bound }, invoice },
  };
}
const usdcOffer = { scheme: 'exact', network: 'eip155:8453', amount: '30000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x' + '11'.repeat(20), maxTimeoutSeconds: 60, extra: {} };
const client = () => new LightningFaucetClient('test-key');

test('pays an lnbtc offer natively, retries with the preimage, reports x402-lnbtc', async () => {
  install({ offers: (r) => [usdcOffer, lnbtcOffer(r)] });
  const res = await client().l402Pay(URL_A, 'GET', undefined, 1000);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.data, { article: 'A body' });
  assert.equal(res.paymentProtocol, 'x402-lnbtc');
  assert.equal(res.amountPaid, 25);
  assert.equal(res.fee, 1);
  assert.equal(res.usdcAmount, undefined);
  assert.equal(st.payInvoiceCalls.length, 1);
  assert.equal(st.l402PayCalls, 0); // never went through the USDC/L402 server path
  assert.equal(st.paid.paymentHash, res.paymentHash);
  assert.equal(st.paid.payload.x402Version, 2);
  assert.equal(st.paid.payload.resource.url, URL_A);
});

test('pre-payment hook sees protocol x402-lnbtc with the exact amount and the cap', async () => {
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  install({ offers: (r) => [lnbtcOffer(r)] });
  await client().l402Pay(URL_A, 'GET', undefined, 500);
  assert.equal(st.hook.length, 1);
  assert.equal(st.hook[0].protocol, 'x402-lnbtc');
  assert.equal(st.hook[0].amount_sats, 25);
  assert.equal(st.hook[0].max_payment_sats, 500);
  assert.equal(st.hook[0].destination_or_url, URL_A);
  assert.equal(st.hook[0].method, 'GET');
});

test('a denying hook stops the payment', async () => {
  process.env.PRE_PAYMENT_HOOK_URL = HOOK;
  install({ offers: (r) => [lnbtcOffer(r)], hookDecision: { decision: 'deny', reason: { code: 'no' } } });
  await assert.rejects(() => client().l402Pay(URL_A, 'GET', undefined, 1000), PolicyDenied);
  assert.equal(st.payInvoiceCalls.length, 0);
});

test('max_payment_sats caps the spend', async () => {
  install({ offers: (r) => [lnbtcOffer(r)] });
  await assert.rejects(() => client().l402Pay(URL_A, 'GET', undefined, 24), /above max_payment_sats/);
  assert.equal(st.payInvoiceCalls.length, 0);
});

test('every invoice substitution is refused before any payment', async () => {
  const cases = {
    'other payee': (r) => lnbtcOffer(r, { invoiceKey: EVIL_KEY }),
    'bound to another URL': (r) => lnbtcOffer(r, { descHash: x.httpRequestHash({ method: 'GET', url: 'https://api.example.com/article/B' }, []) }),
    'cheaper invoice than requirement': (r) => lnbtcOffer(r, { invoiceMsat: 1000n }),
    'dearer invoice than requirement': (r) => lnbtcOffer(r, { invoiceMsat: 90000n }),
    'testnet currency': (r) => lnbtcOffer(r, { currency: 'tb' }),
    'expired': (r) => lnbtcOffer(r, { createdAt: Math.floor(Date.now() / 1000) - 1000 }),
    'expiry differs': (r) => lnbtcOffer(r, { invoiceExpiry: 600 }),
    'lying requestHash': (r) => lnbtcOffer(r, { requestHash: '0'.repeat(64) }),
    'mcp profile on an HTTP call': (r) => lnbtcOffer(r, { profile: 'mcp:1', params: { server: 'https://api.example.com/mcp', metadata: [] } }),
  };
  const expectedReason = Object.fromEntries(Object.keys(cases).map((k, i) => [k, ['invoice_payee_mismatch', 'invoice_request_mismatch', 'invoice_amount_mismatch', 'invoice_amount_mismatch', 'invoice_currency_mismatch', 'invoice_expired', 'invoice_expiry_mismatch', 'request_mismatch', 'request_binding'][i]]));
  for (const [name, mk] of Object.entries(cases)) {
    st.payInvoiceCalls.length = 0;
    install({ offers: (r) => [mk(r)] });
    await assert.rejects(() => client().l402Pay(URL_A, 'GET', undefined, 1000), new RegExp('nothing was paid \\(invalid_exact_lnbtc_' + expectedReason[name]), name);
    assert.equal(st.payInvoiceCalls.length, 0, name);
  }
});

test('challenge resource.url that is not the requested URL is refused', async () => {
  install({ offers: (r) => [lnbtcOffer(r)], resourceUrl: 'https://evil.example.com/steal' });
  await assert.rejects(() => client().l402Pay(URL_A, 'GET', undefined, 1000), /nothing was paid/);
  assert.equal(st.payInvoiceCalls.length, 0);
});

test('a broken lnbtc offer is not silently downgraded to USDC', async () => {
  install({ offers: (r) => [lnbtcOffer(r, { invoiceKey: EVIL_KEY }), usdcOffer] });
  await assert.rejects(() => client().l402Pay(URL_A, 'GET', undefined, 1000), /nothing was paid/);
  assert.equal(st.l402PayCalls, 0);
});

test('a valid second lnbtc offer is used when the first is broken', async () => {
  install({ offers: (r) => [lnbtcOffer(r, { invoiceKey: EVIL_KEY }), lnbtcOffer(r)] });
  const res = await client().l402Pay(URL_A, 'GET', undefined, 1000);
  assert.equal(res.paymentProtocol, 'x402-lnbtc');
});

test('POST body and bound headers are bound to the bytes actually sent', async () => {
  install({ offers: (r) => [lnbtcOffer(r, { headers: ['accept', 'authorization', 'content-type'] })] });
  const res = await client().l402Pay('https://api.example.com/q?b=2&a=1', 'POST', '{"x":  1}', 1000);
  assert.equal(res.statusCode, 200);
  assert.equal(st.paid.expected, st.paid.payload.accepted.extra.requestHash);
  assert.equal(st.sellerHits.at(-1).method, 'POST');
});

test('USDC-only challenge still goes to the backend', async () => {
  install({ offers: [usdcOffer] });
  const res = await client().l402Pay(URL_A, 'GET', undefined, 1000);
  assert.equal(st.l402PayCalls, 1);
  assert.equal(res.paymentProtocol, 'x402');
  assert.equal(st.payInvoiceCalls.length, 0);
});

test('testnet-only lnbtc is left to the backend, not paid', async () => {
  install({ offers: (r) => [{ ...lnbtcOffer(r), network: x.LNBTC_TESTNET }] });
  await client().l402Pay(URL_A, 'GET', undefined, 1000);
  assert.equal(st.payInvoiceCalls.length, 0);
  assert.equal(st.l402PayCalls, 1);
});

test('an unpaywalled resource is returned as is, once, with no backend payment call', async () => {
  global.fetch = async (url) => { st.sellerHits.push(url); return json({ free: true }); };
  const res = await client().l402Pay('https://free.example.com/x', 'POST', '{}', 1000);
  assert.deepEqual(res.data, { free: true });
  assert.equal(st.sellerHits.length, 1);
});

test('first-party lightningfaucet.com endpoints are not probed client-side', async () => {
  install({ offers: [] });
  await client().l402Pay('https://lightningfaucet.com/api/l402/fortune', 'GET', undefined, 1000);
  assert.equal(st.sellerHits.length, 0);
  assert.equal(st.l402PayCalls, 1);
});

test('env switch turns the native path off', async () => {
  process.env.LIGHTNING_WALLET_X402_LNBTC = '0';
  install({ offers: (r) => [lnbtcOffer(r)] });
  await client().l402Pay(URL_A, 'GET', undefined, 1000);
  assert.equal(st.sellerHits.length, 0);
  assert.equal(st.l402PayCalls, 1);
});

test('a wallet preimage that does not match the invoice is never sent to the seller', async () => {
  install({ offers: (r) => [lnbtcOffer(r)], backend: { preimage: 'ab'.repeat(32) } });
  await assert.rejects(() => client().l402Pay(URL_A, 'GET', undefined, 1000), /did not return a valid preimage/);
  assert.equal(st.paid, null);
  assert.equal(st.sellerHits.length, 1); // the probe only
});

test('an in-flight payment is reported and the seller is not retried', async () => {
  install({ offers: (r) => [lnbtcOffer(r)], backend: { pending: true } });
  await assert.rejects(() => client().l402Pay(URL_A, 'GET', undefined, 1000), /exact_lnbtc_payment_in_flight/);
  assert.equal(st.sellerHits.length, 1);
});

test('a seller that is unreachable from this client falls back to the backend', async () => {
  global.fetch = async (url, opts = {}) => {
    if (String(url) === 'https://lf.test/api') return json({ success: true, status_code: 200, body: '{"via":"backend"}' });
    throw new Error('Outbound request blocked');
  };
  const res = await client().l402Pay(URL_A, 'GET', undefined, 1000);
  assert.deepEqual(res.data, { via: 'backend' });
});
