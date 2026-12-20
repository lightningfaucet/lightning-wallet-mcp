'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { bolt11AmountSats } = require('../dist/bolt11.js');

// The body after the '1' separator is irrelevant to amount parsing; these use
// short placeholder data parts. Only the HRP (ln<currency><amount>) matters.
test('bolt11: decodes nano amounts', () => {
  assert.equal(bolt11AmountSats('lnbc2500n1pjxyzqqdata'), 250);
  assert.equal(bolt11AmountSats('lnbc1500n1pqdata'), 150);
});

test('bolt11: decodes micro and milli amounts', () => {
  assert.equal(bolt11AmountSats('lnbc1u1pqdata'), 100); // 1e-6 BTC
  assert.equal(bolt11AmountSats('lnbc20m1pqdata'), 2_000_000); // 0.02 BTC
});

test('bolt11: handles testnet and regtest prefixes', () => {
  assert.equal(bolt11AmountSats('lntb500u1pqdata'), 50_000);
  assert.equal(bolt11AmountSats('lnbcrt10u1pqdata'), 1_000);
});

test('bolt11: case-insensitive (bech32 may be upper-cased)', () => {
  assert.equal(bolt11AmountSats('LNBC2500N1PJXYZQQDATA'), 250);
});

test('bolt11: amountless / unparseable / non-invoice -> null', () => {
  assert.equal(bolt11AmountSats('lnbc1pqamountless'), null); // no digits before separator
  assert.equal(bolt11AmountSats('not-an-invoice'), null);
  assert.equal(bolt11AmountSats(''), null);
  assert.equal(bolt11AmountSats('lnxx2500n1pqdata'), null); // unknown currency prefix
});

test('bolt11: zero-amount and sub-sat HRPs report unknown, never 0 (bb#343)', () => {
  for (const hrp of ['lnbc0u', 'lnbc0m', 'lnbc0n', 'lnbc0p', 'lnbc0', 'lnbc000p',
    'lntb0u', 'lnbcrt0n', 'lnsb0m', 'lnbc500p']) {
    assert.equal(bolt11AmountSats(hrp + '1pqdata'), null, hrp);
  }
  // Positive controls still decode.
  assert.equal(bolt11AmountSats('lnbc1u1pqdata'), 100);
  assert.equal(bolt11AmountSats('lnbc2500n1pqdata'), 250);
  assert.equal(bolt11AmountSats('lnbc20m1pqdata'), 2_000_000);
});

test('bolt11: strips a lightning: URI prefix and accepts signet lntbs (bb#944)', () => {
  assert.equal(bolt11AmountSats('lightning:lnbc2500n1pqdata'), 250);
  assert.equal(bolt11AmountSats('LIGHTNING:LNBC2500N1PQDATA'), 250);
  assert.equal(bolt11AmountSats('lntbs2500n1pqdata'), 250);
});
