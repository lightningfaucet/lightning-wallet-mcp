'use strict';
// Test-only BOLT11 encoder/signer, used to mint invoices for the x402 lnbtc tests and mock seller.
const { createHash } = require('node:crypto');
const { secp256k1 } = require('@noble/curves/secp256k1');

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const sha256 = (b) => createHash('sha256').update(b).digest();

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
function bytesToWords(bytes) {
  const out = [];
  let acc = 0, bits = 0;
  for (const b of bytes) {
    acc = ((acc << 8) | b) & 0xfff;
    bits += 8;
    while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}
function intToWords(n, len) {
  const w = [];
  for (let i = 0; i < len; i++) { w.unshift(n % 32); n = Math.floor(n / 32); }
  return w;
}
function field(tag, words) {
  return [CHARSET.indexOf(tag), Math.floor(words.length / 32), words.length % 32, ...words];
}
function hrpFor(currency, amountMsat) {
  if (amountMsat === null || amountMsat === undefined) return 'ln' + currency;
  const msat = BigInt(amountMsat);
  // pico units are exact for any msat amount; shrink to the largest unit that stays integral.
  let pico = msat * 10n;
  let unit = 'p';
  for (const [u, f] of [['m', 1_000_000_000n], ['u', 1_000_000n], ['n', 1000n]]) {
    if (pico % f === 0n) { pico /= f; unit = u; break; }
  }
  return 'ln' + currency + pico.toString() + unit;
}

/**
 * opts: privKey (hex), currency ('bc'), amountMsat, createdAt, expiry, paymentHash (hex),
 *       descriptionHash (hex) | description (string), includePayee (bool), extraFields
 */
function makeInvoice(opts) {
  const hrp = hrpFor(opts.currency || 'bc', opts.amountMsat);
  let data = intToWords(opts.createdAt, 7);
  data = data.concat(field('p', bytesToWords(Buffer.from(opts.paymentHash, 'hex'))));
  if (opts.descriptionHash) data = data.concat(field('h', bytesToWords(Buffer.from(opts.descriptionHash, 'hex'))));
  if (opts.description !== undefined) data = data.concat(field('d', bytesToWords(Buffer.from(opts.description, 'utf8'))));
  if (opts.expiry !== undefined) data = data.concat(field('x', intToWords(opts.expiry, 2)));
  if (opts.includePayee) {
    const pub = Buffer.from(secp256k1.getPublicKey(opts.privKey, true));
    data = data.concat(field('n', bytesToWords(pub)));
  }
  const toSign = Buffer.concat([Buffer.from(hrp, 'utf8'), Buffer.from(wordsToBytesPad(data))]);
  const sig = secp256k1.sign(sha256(toSign), opts.privKey, { lowS: true });
  const sigBytes = Buffer.concat([Buffer.from(sig.toCompactRawBytes()), Buffer.from([sig.recovery])]);
  const words = data.concat(bytesToWords(sigBytes));
  const hrpExp = [];
  for (const ch of hrp) hrpExp.push(ch.charCodeAt(0) >> 5);
  hrpExp.push(0);
  for (const ch of hrp) hrpExp.push(ch.charCodeAt(0) & 31);
  const pm = polymod([...hrpExp, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [];
  for (let i = 0; i < 6; i++) checksum.push((pm >> (5 * (5 - i))) & 31);
  return hrp + '1' + words.concat(checksum).map((w) => CHARSET[w]).join('');
}
function wordsToBytesPad(words) {
  let acc = 0, bits = 0;
  const out = [];
  for (const w of words) {
    acc = ((acc << 5) | w) & 0xfff;
    bits += 5;
    while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  if (bits > 0) out.push((acc << (8 - bits)) & 0xff);
  return out;
}

module.exports = { makeInvoice, sha256 };
