'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const x = require('../dist/x402-lnbtc.js');
const { makeInvoice, sha256 } = require('./lnbtc-invoice-helper.js');

// Test vectors from x402-foundation/x402 specs/schemes/exact/scheme_exact_lnbtc.md
const NOW = 1700000000;
const PAY_TO = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const INVOICE = 'lnbc250n1pj48ugqpp54y3u9s8ylemsv8l3ewyzzu0klhujvuvmkl6llchq23vy8rzjsf0qsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygshp5p4nz8am4uqj4q8a87z3sk4x6yk4dv2mvel34epw68qqkwy0xcqvqxqzfvcqpjr4rx6ls6j5rpwknuea64evlk7yfx56wmqcer5eerekdsn9tlv6v4ex9mlz5dtm9qapl3svwlqcf7837dmjkru9z9w4h2rvm0md52w2sqxrwu5f';
const HASH_A = '0d6623f775e025501fa7f0a30b54da25aad62b6ccfe35c85da38016711e6c018';
const HASH_B = '4a99860f75eed1ea8178a5db488e044173bc570c8a6210f2c8590cdf8622d509';
const REQ = {
  scheme: 'exact', network: x.LNBTC_MAINNET, amount: '25000', asset: 'BTC', payTo: PAY_TO, maxTimeoutSeconds: 300,
  extra: {
    assetTransferMethod: 'bolt11', paymentFlow: 'upfront', requestHash: HASH_A,
    requestBindingProfile: 'http:1', requestBindingParams: { headers: [] }, invoice: INVOICE,
  },
};
const reqA = { method: 'GET', url: 'https://api.example.com/article/A' };
const opts = (over = {}) => ({ request: reqA, resourceUrl: 'https://api.example.com/article/A', nowSec: NOW, ...over });
const reason = (fn) => { try { fn(); } catch (e) { return e.reason; } return null; };
const clone = (o) => JSON.parse(JSON.stringify(o));

test('http:1 request hash matches the spec vectors', () => {
  assert.equal(x.jcs(x.httpBinding(reqA, [])),
    '{"bodyHash":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855","domain":"x402:exact:lnbtc:bolt11:http:1","headers":[],"method":"GET","url":"https://api.example.com/article/A"}');
  assert.equal(x.httpRequestHash(reqA, []), HASH_A);
  assert.equal(x.httpRequestHash({ method: 'GET', url: 'https://api.example.com/article/B' }, []), HASH_B);
});

test('mcp:1 request hash matches the spec vectors', () => {
  const base = { server: 'https://api.example.com/mcp', name: 'get_article', arguments: { article: 'A' }, metadataNames: [] };
  assert.equal(x.jcs(x.mcpBinding(base)),
    '{"arguments":{"article":"A"},"domain":"x402:exact:lnbtc:bolt11:mcp:1","metadata":[],"method":"tools/call","name":"get_article","server":"https://api.example.com/mcp"}');
  assert.equal(x.mcpRequestHash(base), '03941bfedc6af8a09b2f459fe83470284a76a8c75801caa9e1487a9276a693f4');
  assert.equal(x.mcpRequestHash({ ...base, arguments: { article: 'B' } }), 'b3e425970d64cd4f08fc4d57a11b76da59ce6a5760d92687398c91f063120678');
  assert.equal(x.mcpRequestHash({ ...base, name: 'delete_article' }), '3a52bbf19dda8b5765a27246b12e805770298273b48526956c421f02fe043455');
  assert.equal(x.mcpRequestHash({ ...base, server: 'https://other.example.com/mcp' }), '96903c29186c6aabc95e48abafd8ce3ad32b4060f5d5bf22cf75f3fbfe816e45');
  // omitted arguments are the same as {}
  assert.equal(x.mcpRequestHash({ ...base, arguments: undefined }), x.mcpRequestHash({ ...base, arguments: {} }));
});

test('mcp:1 metadata: absent and null hash to the spec values', () => {
  const b = (meta) => x.mcpBinding({ server: 'https://api.example.com/mcp', name: 't', metadataNames: ['k'], meta }).metadata[0].valueHash;
  assert.equal(b({}), '6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d');
  assert.equal(b({ k: null }), 'c58dcb77cee9027d1f4b3207bd876d232e61f79ee9f9dbd4e6d834778da78b16');
  assert.equal(reason(() => x.mcpBinding({ server: 'https://a/b', name: 't', metadataNames: ['progressToken'] })), 'invalid_exact_lnbtc_request_binding');
});

test('spec invoice decodes: 25 sat, bc, payee G, 300s expiry, bound to the article A hash', () => {
  const d = x.decodeInvoice(INVOICE);
  assert.equal(d.currency, 'bc');
  assert.equal(d.amountMsat, 25000n);
  assert.equal(d.createdAt, NOW);
  assert.equal(d.expirySeconds, 300);
  assert.equal(d.descriptionHash, HASH_A);
  assert.equal(d.signingKey, PAY_TO);
  assert.equal(d.paymentHash, 'a923c2c0e4fe77061ff1cb882171f6fdf926719bb7f5ffe2e05458438c52825e');
});

test('spec requirement validates for the actual request', () => {
  const v = x.validateLnbtcRequirement(REQ, opts());
  assert.equal(v.amountSats, 25);
  assert.equal(v.paymentHash, 'a923c2c0e4fe77061ff1cb882171f6fdf926719bb7f5ffe2e05458438c52825e');
});

test('spec preimage proves the invoice (facilitator helper)', () => {
  const pre = '0001020304050607080900010203040506070809000102030405060708090102';
  assert.equal(x.verifyLnbtcProof(INVOICE, pre, PAY_TO).paymentHash, 'a923c2c0e4fe77061ff1cb882171f6fdf926719bb7f5ffe2e05458438c52825e');
  assert.equal(reason(() => x.verifyLnbtcProof(INVOICE, pre.replace(/2$/, '3'), PAY_TO)), 'invalid_exact_lnbtc_preimage_hash_mismatch');
  assert.equal(reason(() => x.verifyLnbtcProof(INVOICE, 'A'.repeat(64), PAY_TO)), 'invalid_exact_lnbtc_preimage_malformed');
  assert.equal(reason(() => x.verifyLnbtcProof(INVOICE, pre.slice(2), PAY_TO)), 'invalid_exact_lnbtc_preimage_length');
  assert.equal(reason(() => x.verifyLnbtcProof(INVOICE, undefined, PAY_TO)), 'invalid_exact_lnbtc_preimage_missing');
  assert.equal(reason(() => x.verifyLnbtcProof(INVOICE, pre, '02' + 'c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5')), 'invalid_exact_lnbtc_invoice_payee_mismatch');
});

test('refuses a proof or invoice for a different request (invoice substitution)', () => {
  // article B at the same price, server echoing the old hash
  assert.equal(reason(() => x.validateLnbtcRequirement(REQ, opts({ request: { method: 'GET', url: 'https://api.example.com/article/B' }, resourceUrl: 'https://api.example.com/article/B' }))), 'invalid_exact_lnbtc_request_mismatch');
  // server also echoes the B hash but the invoice still commits to A
  const r = clone(REQ); r.extra.requestHash = HASH_B;
  assert.equal(reason(() => x.validateLnbtcRequirement(r, opts({ request: { method: 'GET', url: 'https://api.example.com/article/B' }, resourceUrl: 'https://api.example.com/article/B' }))), 'invalid_exact_lnbtc_invoice_request_mismatch');
  // method and body changes
  for (const request of [{ method: 'POST', url: reqA.url }, { method: 'GET', url: reqA.url, body: Buffer.from([0x78]) }]) {
    const rr = clone(REQ); rr.extra.requestHash = x.httpRequestHash(request, []);
    assert.equal(reason(() => x.validateLnbtcRequirement(rr, opts({ request }))), 'invalid_exact_lnbtc_invoice_request_mismatch');
  }
});

test('refuses missing or malformed binding fields and unsupported profiles', () => {
  for (const k of ['requestHash', 'requestBindingProfile', 'requestBindingParams']) {
    const r = clone(REQ); delete r.extra[k];
    assert.equal(reason(() => x.validateLnbtcRequirement(r, opts())), 'invalid_exact_lnbtc_request_binding', k);
  }
  for (const [profile, params] of [['http:2', { headers: [] }], ['mcp:1', { server: 'https://api.example.com/mcp', metadata: [] }], ['http:1', {}], ['http:1', { headers: [], extra: 1 }], ['http:1', { headers: ['b', 'a'] }], ['http:1', { headers: ['Accept'] }], ['http:1', { headers: ['payment-signature'] }]]) {
    const r = clone(REQ); r.extra.requestBindingProfile = profile; r.extra.requestBindingParams = params;
    assert.equal(reason(() => x.validateLnbtcRequirement(r, opts())), 'invalid_exact_lnbtc_request_binding', profile + JSON.stringify(params));
  }
});

test('changing the accepted header list is a request mismatch', () => {
  const r = clone(REQ); r.extra.requestBindingParams = { headers: ['accept'] };
  assert.equal(reason(() => x.validateLnbtcRequirement(r, opts())), 'invalid_exact_lnbtc_request_mismatch');
});

test('bound headers hash what the client really sends; auto-added headers are refused', () => {
  const request = { method: 'POST', url: 'https://api.example.com/q?b=2&a=1', body: '{"x": 1}', headers: { 'Content-Type': 'application/json', Accept: 'application/json' } };
  const names = ['accept', 'authorization', 'content-type'];
  const b = x.httpBinding(request, names);
  assert.equal(b.headers[1].valueHash, sha256(Buffer.from([0])).toString('hex')); // absent
  assert.equal(b.headers[2].valueHash, sha256(Buffer.concat([Buffer.from([1]), Buffer.from('application/json')])).toString('hex'));
  assert.equal(b.url, 'https://api.example.com/q?b=2&a=1'); // query order preserved
  assert.equal(b.bodyHash, sha256(Buffer.from('{"x": 1}')).toString('hex')); // raw bytes, not reparsed
  assert.equal(reason(() => x.httpBinding(request, ['accept-encoding'])), 'invalid_exact_lnbtc_request_binding');
});

test('refuses resource.url that differs from the request URL', () => {
  assert.equal(reason(() => x.validateLnbtcRequirement(REQ, opts({ resourceUrl: 'https://evil.example.com/article/A' }))), 'invalid_exact_lnbtc_request_binding');
  assert.equal(reason(() => x.validateLnbtcRequirement(REQ, opts({ resourceUrl: undefined }))), 'invalid_exact_lnbtc_request_binding');
});

test('refuses core field defects', () => {
  const mut = (f) => { const r = clone(REQ); f(r); return reason(() => x.validateLnbtcRequirement(r, opts())); };
  assert.equal(mut((r) => { r.scheme = 'upto'; }), 'unsupported_scheme');
  assert.equal(mut((r) => { r.network = x.LNBTC_TESTNET; }), 'unsupported_network');
  assert.equal(mut((r) => { r.network = 'lnbtc:deadbeef'; }), 'unsupported_network');
  assert.equal(mut((r) => { r.asset = 'USDC'; }), 'invalid_exact_lnbtc_asset');
  for (const a of ['0', '-5', '1.5', '1e3', '25 sat', 25000, '']) assert.equal(mut((r) => { r.amount = a; }), 'invalid_exact_lnbtc_amount', String(a));
  assert.equal(mut((r) => { r.maxTimeoutSeconds = 0; }), 'invalid_exact_lnbtc_max_timeout');
  assert.equal(mut((r) => { r.maxTimeoutSeconds = '300'; }), 'invalid_exact_lnbtc_max_timeout');
  assert.equal(mut((r) => { r.payTo = PAY_TO.toUpperCase(); }), 'invalid_exact_lnbtc_pay_to_malformed');
  assert.equal(mut((r) => { r.payTo = '05' + PAY_TO.slice(2); }), 'invalid_exact_lnbtc_pay_to_malformed');
  assert.equal(mut((r) => { r.extra.paymentFlow = 'deferred'; }), 'invalid_exact_lnbtc_payment_flow');
  assert.equal(mut((r) => { delete r.extra.paymentFlow; }), 'invalid_exact_lnbtc_payment_flow');
  assert.equal(mut((r) => { r.extra.assetTransferMethod = 'bolt12'; }), 'invalid_exact_lnbtc_asset_transfer_method');
  assert.equal(mut((r) => { delete r.extra.assetTransferMethod; }), null);
  assert.equal(mut((r) => { delete r.extra.invoice; }), 'invalid_exact_lnbtc_invoice_missing');
  assert.equal(mut((r) => { r.extra.invoice = INVOICE.slice(0, -3) + 'qqq'; }), 'invalid_exact_lnbtc_invoice_decode_failed');
});

test('refuses amount, payee, currency, expiry and time mismatches', () => {
  const mut = (f, o) => { const r = clone(REQ); f(r); return reason(() => x.validateLnbtcRequirement(r, opts(o))); };
  assert.equal(mut((r) => { r.amount = '24000'; }), 'invalid_exact_lnbtc_invoice_amount_mismatch');
  assert.equal(mut((r) => { r.amount = '26000'; }), 'invalid_exact_lnbtc_invoice_amount_mismatch');
  assert.equal(mut((r) => { r.payTo = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5'; }), 'invalid_exact_lnbtc_invoice_payee_mismatch');
  assert.equal(mut((r) => { r.maxTimeoutSeconds = 301; }), 'invalid_exact_lnbtc_invoice_expiry_mismatch');
  assert.equal(mut(() => {}, { nowSec: NOW - 61 }), 'invalid_exact_lnbtc_invoice_created_in_future');
  assert.equal(mut(() => {}, { nowSec: NOW - 60 }), null); // boundary is valid
  assert.equal(mut(() => {}, { nowSec: NOW + 300 }), null);
  assert.equal(mut(() => {}, { nowSec: NOW + 301 }), 'invalid_exact_lnbtc_invoice_expired');
});

// Invoices minted here exercise paths the single spec invoice does not.
const PRIV = '0000000000000000000000000000000000000000000000000000000000000001';
const PH = sha256(Buffer.alloc(32, 7)).toString('hex');
const mint = (over = {}) => makeInvoice({ privKey: PRIV, currency: 'bc', amountMsat: 25000n, createdAt: NOW, expiry: 300, paymentHash: PH, descriptionHash: HASH_A, ...over });
const withInvoice = (invoice) => { const r = clone(REQ); r.extra.invoice = invoice; return r; };

test('minted invoice round-trips and validates (encoder/decoder agree with the spec invoice)', () => {
  assert.equal(x.validateLnbtcRequirement(withInvoice(mint()), opts()).paymentHash, PH);
  // the n field form of the same invoice also validates
  assert.equal(x.validateLnbtcRequirement(withInvoice(mint({ includePayee: true })), opts()).paymentHash, PH);
});

test('refuses inline description, missing description hash, testnet currency', () => {
  assert.equal(reason(() => x.validateLnbtcRequirement(withInvoice(mint({ descriptionHash: undefined, description: 'article A' })), opts())), 'invalid_exact_lnbtc_invoice_description');
  assert.equal(reason(() => x.validateLnbtcRequirement(withInvoice(mint({ description: 'also inline' })), opts())), 'invalid_exact_lnbtc_invoice_description');
  assert.equal(reason(() => x.validateLnbtcRequirement(withInvoice(mint({ currency: 'tb' })), opts())), 'invalid_exact_lnbtc_invoice_currency_mismatch');
});

test('refuses an invoice signed by an attacker key (self-issued substitution)', () => {
  const evil = mint({ privKey: '00000000000000000000000000000000000000000000000000000000000000ff' });
  assert.equal(reason(() => x.validateLnbtcRequirement(withInvoice(evil), opts())), 'invalid_exact_lnbtc_invoice_payee_mismatch');
  // claiming the honest key in the n field does not help: the signature no longer verifies
  const forged = mint({ privKey: '00000000000000000000000000000000000000000000000000000000000000ff', includePayee: true });
  const d = x.decodeInvoice(forged);
  assert.notEqual(d.signingKey, PAY_TO);
});

test('refuses amountless and sub-satoshi-precision invoices', () => {
  assert.equal(reason(() => x.validateLnbtcRequirement(withInvoice(mint({ amountMsat: null })), opts())), 'invalid_exact_lnbtc_invoice_amount_mismatch');
  assert.equal(x.decodeInvoice(mint({ amountMsat: 1234n })).amountMsat, 1234n);
  assert.equal(x.validateLnbtcRequirement({ ...withInvoice(mint({ amountMsat: 1234n })), amount: '1234' }, opts()).amountSats, null);
});

test('isSelectableLnbtc only selects exact on a supported network', () => {
  assert.equal(x.isSelectableLnbtc(REQ), true);
  assert.equal(x.isSelectableLnbtc({ ...REQ, network: x.LNBTC_TESTNET }), false);
  assert.equal(x.isSelectableLnbtc({ ...REQ, network: 'eip155:8453' }), false);
  assert.equal(x.isSelectableLnbtc({ ...REQ, scheme: 'upto' }), false);
});

test('jcs rejects non-JCS inputs and sorts by UTF-16 code unit', () => {
  assert.equal(x.jcs({ b: 1, a: [true, null, 'é\n'], '€': 2, '😀': 3 }), '{"a":[true,null,"é\\n"],"b":1,"€":2,"😀":3}');
  assert.equal(reason(() => x.jcs('\ud800')), 'invalid_exact_lnbtc_request_binding');
  assert.equal(reason(() => x.jcs({ a: undefined })), 'invalid_exact_lnbtc_request_binding');
  assert.equal(reason(() => x.jcs(NaN)), 'invalid_exact_lnbtc_request_binding');
});

test('payment payload carries the byte-identical invoice and the preimage', () => {
  const b64 = x.encodePaymentPayload({ url: reqA.url }, REQ, '00'.repeat(32));
  const p = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  assert.equal(p.x402Version, 2);
  assert.equal(p.accepted.extra.invoice, INVOICE);
  assert.equal(p.payload.preimage, '00'.repeat(32));
});
