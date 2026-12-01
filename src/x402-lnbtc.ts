/**
 * x402 `exact` scheme on Bitcoin Lightning (`lnbtc`).
 *
 * Spec: x402-foundation/x402 specs/schemes/exact/scheme_exact_lnbtc.md (Block, PR #2861).
 * This module is the pure, network-free half of the client: request binding (JCS request
 * hash for the http:1 and mcp:1 profiles), strict BOLT11 decoding with signature recovery,
 * the "Client Payment Construction" validation, and a facilitator-style proof check.
 * Nothing here moves money; src/lightning-faucet.ts pays through the normal wallet.
 */
import { createHash } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';

export const LNBTC_MAINNET = 'lnbtc:000000000019d6689c085ae165831e93';
export const LNBTC_TESTNET = 'lnbtc:000000000933ea01ad0ee984209779ba';
const NETWORK_CURRENCY: Readonly<Record<string, string>> = {
  [LNBTC_MAINNET]: 'bc',
  [LNBTC_TESTNET]: 'tb',
};
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;
const HEX64 = /^[0-9a-f]{64}$/;
const PAYTO_RE = /^0[23][0-9a-f]{64}$/;
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9a-z]+$/;
/** Headers the HTTP stack adds on its own, so a client cannot vouch for their value. */
const UNCONTROLLED_HEADERS = new Set([
  'accept-encoding', 'accept-language', 'user-agent', 'connection', 'host', 'content-length',
  'transfer-encoding', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-dest', 'keep-alive', 'te',
]);

/** A validation failure with one of the spec's stable reason strings. */
export class LnbtcError extends Error {
  readonly reason: string;
  constructor(reason: string, detail?: string) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = 'LnbtcError';
    this.reason = reason;
  }
}

// ---------------------------------------------------------------- hashing / JCS

const sha256 = (data: Uint8Array | string): Buffer => createHash('sha256').update(data).digest();

function assertWellFormed(s: string): void {
  // JCS rejects invalid Unicode: a lone surrogate has no UTF-8 encoding.
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = s.charCodeAt(i + 1);
      if (!(n >= 0xdc00 && n <= 0xdfff)) throw new LnbtcError('invalid_exact_lnbtc_request_binding', 'invalid Unicode');
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      throw new LnbtcError('invalid_exact_lnbtc_request_binding', 'invalid Unicode');
    }
  }
}

/**
 * RFC 8785 JSON Canonicalization. The ECMAScript JSON.stringify string and number forms are
 * exactly JCS's; object members sort by UTF-16 code unit, which is Array#sort's default.
 */
export function jcs(value: unknown): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean': return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new LnbtcError('invalid_exact_lnbtc_request_binding', 'non-finite number');
      return JSON.stringify(value);
    case 'string': assertWellFormed(value); return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return '[' + value.map(jcs).join(',') + ']';
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      return '{' + keys.map((k) => {
        if (obj[k] === undefined) throw new LnbtcError('invalid_exact_lnbtc_request_binding', 'undefined member');
        return jcs(k) + ':' + jcs(obj[k]);
      }).join(',') + '}';
    }
    default:
      throw new LnbtcError('invalid_exact_lnbtc_request_binding', `unsupported type ${typeof value}`);
  }
}

/** requestHash = SHA-256(UTF8(JCS(binding))), as 64 lowercase hex characters. */
export function requestHashHex(binding: unknown): string {
  return sha256(Buffer.from(jcs(binding), 'utf8')).toString('hex');
}

// ---------------------------------------------------------------- request binding

export interface HttpRequestInput {
  method: string;
  url: string;
  /** Headers the client actually sends (names case-insensitive). */
  headers?: Record<string, string>;
  /** Content bytes after transfer decoding; undefined or empty for no body. */
  body?: Uint8Array | string;
}

/** `@target-uri`: absolute http(s) URL, ASCII, no fragment, no user information. */
export function canonicalTargetUri(url: string): string {
  let u: URL;
  try { u = new URL(url); } catch { throw new LnbtcError('invalid_exact_lnbtc_request_binding', 'invalid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new LnbtcError('invalid_exact_lnbtc_request_binding', 'URL must be http or https');
  }
  if (u.username || u.password) {
    throw new LnbtcError('invalid_exact_lnbtc_request_binding', 'URL must not carry user information');
  }
  u.hash = '';
  return u.href;
}

function headerValueHash(value: string | undefined): string {
  if (value === undefined) return sha256(Buffer.from([0x00])).toString('hex');
  const v = value.trim();
  // RFC 9421 2.1: obs-fold and non-ASCII field values are unsupported.
  if (/[\r\n]/.test(v) || /[^\x09\x20-\x7e]/.test(v)) {
    throw new LnbtcError('invalid_exact_lnbtc_request_binding', 'unsupported header value');
  }
  return sha256(Buffer.concat([Buffer.from([0x01]), Buffer.from(v, 'ascii')])).toString('hex');
}

/** Validate `extra.requestBindingParams` for http:1 and return the header name list. */
export function parseHttpBindingParams(params: unknown): string[] {
  const bad = (d: string) => new LnbtcError('invalid_exact_lnbtc_request_binding', d);
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw bad('requestBindingParams must be an object');
  const keys = Object.keys(params);
  if (keys.length !== 1 || keys[0] !== 'headers') throw bad('http:1 params must contain exactly "headers"');
  const headers = (params as { headers: unknown }).headers;
  if (!Array.isArray(headers)) throw bad('headers must be an array');
  let prev = '';
  for (const h of headers) {
    if (typeof h !== 'string' || !HEADER_TOKEN.test(h)) throw bad('invalid bound header name');
    if (h === 'payment-signature') throw bad('payment-signature must not be bound');
    if (prev !== '' && !(prev < h)) throw bad('bound headers must be unique and in ascending order');
    prev = h;
  }
  return headers as string[];
}

/** The `http:1` binding object for the request the client will actually send. */
export function httpBinding(req: HttpRequestInput, boundHeaders: string[]): Record<string, unknown> {
  const sent: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) sent[k.toLowerCase()] = v;
  const body = typeof req.body === 'string' ? Buffer.from(req.body, 'utf8') : Buffer.from(req.body ?? new Uint8Array());
  return {
    domain: 'x402:exact:lnbtc:bolt11:http:1',
    method: req.method,
    url: canonicalTargetUri(req.url),
    bodyHash: sha256(body).toString('hex'),
    headers: boundHeaders.map((name) => {
      if (UNCONTROLLED_HEADERS.has(name)) {
        throw new LnbtcError('invalid_exact_lnbtc_request_binding', `cannot vouch for bound header ${name}`);
      }
      return { name, valueHash: headerValueHash(sent[name]) };
    }),
  };
}

export function httpRequestHash(req: HttpRequestInput, boundHeaders: string[]): string {
  return requestHashHex(httpBinding(req, boundHeaders));
}

export interface McpCallInput {
  server: string;
  name: string;
  arguments?: Record<string, unknown>;
  /** `params._meta`, if any. */
  meta?: Record<string, unknown>;
  /** Bound metadata member names, sorted, no duplicates. */
  metadataNames: string[];
}

export function mcpBinding(call: McpCallInput): Record<string, unknown> {
  const bad = (d: string) => new LnbtcError('invalid_exact_lnbtc_request_binding', d);
  if (typeof call.name !== 'string' || call.name === '') throw bad('tool name must be a non-empty string');
  const args = call.arguments ?? {};
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw bad('arguments must be an object');
  const meta = call.meta ?? {};
  if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) throw bad('_meta must be an object');
  let serverUrl: URL | null = null;
  try { serverUrl = new URL(call.server); } catch { /* handled below */ }
  if (!serverUrl || !/^[\x21-\x7e]+$/.test(call.server) || call.server.includes('#') || serverUrl.username || serverUrl.password) {
    throw bad('server must be an ASCII URI without user information or fragment');
  }
  const sorted = [...call.metadataNames].sort();
  if (sorted.some((n, i) => n === '' || n !== call.metadataNames[i] || (i > 0 && n === sorted[i - 1]))) {
    throw bad('metadata names must be non-empty, sorted and unique');
  }
  if (call.metadataNames.some((n) => n === 'x402/payment' || n === 'progressToken')) {
    throw bad('metadata must not include x402/payment or progressToken');
  }
  return {
    domain: 'x402:exact:lnbtc:bolt11:mcp:1',
    server: call.server,
    method: 'tools/call',
    name: call.name,
    arguments: args,
    metadata: call.metadataNames.map((name) => ({
      name,
      valueHash: Object.prototype.hasOwnProperty.call(meta, name)
        ? sha256(Buffer.concat([Buffer.from([0x01]), Buffer.from(jcs((meta as Record<string, unknown>)[name]), 'utf8')])).toString('hex')
        : sha256(Buffer.from([0x00])).toString('hex'),
    })),
  };
}

export function mcpRequestHash(call: McpCallInput): string {
  return requestHashHex(mcpBinding(call));
}

// ---------------------------------------------------------------- BOLT11

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function bech32Polymod(values: number[]): number {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}

function bech32Decode(s: string): { hrp: string; words: number[] } {
  if (s !== s.toLowerCase() && s !== s.toUpperCase()) throw new Error('mixed case');
  const str = s.toLowerCase();
  const sep = str.lastIndexOf('1');
  if (sep < 1 || sep + 7 > str.length) throw new Error('bad separator');
  const hrp = str.slice(0, sep);
  for (const ch of hrp) { const c = ch.charCodeAt(0); if (c < 33 || c > 126) throw new Error('bad hrp'); }
  const words: number[] = [];
  for (const ch of str.slice(sep + 1)) {
    const v = BECH32_CHARSET.indexOf(ch);
    if (v < 0) throw new Error('bad character');
    words.push(v);
  }
  const hrpExp: number[] = [];
  for (const ch of hrp) hrpExp.push(ch.charCodeAt(0) >> 5);
  hrpExp.push(0);
  for (const ch of hrp) hrpExp.push(ch.charCodeAt(0) & 31);
  if (bech32Polymod([...hrpExp, ...words]) !== 1) throw new Error('bad checksum');
  return { hrp, words: words.slice(0, -6) };
}

function wordsToBytes(words: number[], pad: boolean): Buffer {
  let acc = 0, bits = 0;
  const out: number[] = [];
  for (const w of words) {
    acc = ((acc << 5) | w) & 0xfff;
    bits += 5;
    while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  if (pad && bits > 0) out.push((acc << (8 - bits)) & 0xff);
  return Buffer.from(out);
}

function wordsToInt(words: number[]): number {
  let n = 0;
  for (const w of words) n = n * 32 + w;
  return n;
}

export interface DecodedInvoice {
  /** BOLT11 currency code, e.g. `bc`. */
  currency: string;
  /** Integral millisatoshis, or null for an amountless invoice. */
  amountMsat: bigint | null;
  createdAt: number;
  expirySeconds: number;
  paymentHash: string;
  descriptionHash: string | null;
  hasInlineDescription: boolean;
  descriptionHashCount: number;
  /** Key that signed the invoice: the `n` field if present, else the recovered key. */
  signingKey: string;
}

/** Strictly decode a BOLT11 invoice and verify its signature. Throws LnbtcError on any defect. */
export function decodeInvoice(invoice: string): DecodedInvoice {
  const fail = (d: string) => new LnbtcError('invalid_exact_lnbtc_invoice_decode_failed', d);
  let hrp: string, words: number[];
  try { ({ hrp, words } = bech32Decode(invoice.trim())); } catch (e) { throw fail((e as Error).message); }
  const m = /^ln([a-z]+?)(\d+)?([munp])?$/.exec(hrp);
  if (!m || !['bc', 'tb', 'tbs', 'bcrt', 'sb'].includes(m[1])) throw fail('bad human-readable part');
  const [, currency, digits, mult] = m;
  let amountMsat: bigint | null = null;
  if (digits !== undefined) {
    if (digits.length > 1 && digits.startsWith('0')) throw fail('leading zero in amount');
    const n = BigInt(digits);
    // 1 BTC = 1e11 msat. Pico-BTC is 0.1 msat, so it must be a multiple of 10.
    if (mult === 'p') {
      if (n % 10n !== 0n) throw fail('amount is not an integral number of millisatoshis');
      amountMsat = n / 10n;
    } else {
      const unit = { m: 100_000_000n, u: 100_000n, n: 100n }[mult as 'm' | 'u' | 'n'] ?? 100_000_000_000n;
      amountMsat = n * unit;
    }
    if (amountMsat === 0n) throw fail('zero amount');
  } else if (mult !== undefined) {
    throw fail('multiplier without amount');
  }
  if (words.length < 7 + 104) throw fail('too short');
  const sigStart = words.length - 104;
  const createdAt = wordsToInt(words.slice(0, 7));
  let i = 7;
  let paymentHash: string | null = null;
  let descHashes: string[] = [];
  let hasD = false;
  let expiry = 3600;
  let nKey: string | null = null;
  let seenExpiry = false;
  let seenPayee = false;
  let seenPaymentHash = false;
  while (i < sigStart) {
    if (i + 3 > sigStart) throw fail('truncated field');
    const type = words[i];
    const len = words[i + 1] * 32 + words[i + 2];
    const data = words.slice(i + 3, i + 3 + len);
    if (data.length !== len || i + 3 + len > sigStart) throw fail('field overruns invoice');
    i += 3 + len;
    switch (type) {
      case 1: // p
        if (seenPaymentHash) throw fail('duplicate payment hash');
        seenPaymentHash = true;
        if (len !== 52) throw fail('bad payment hash length');
        paymentHash = wordsToBytes(data, false).subarray(0, 32).toString('hex');
        break;
      case 23: // h
        if (len !== 52) throw fail('bad description hash length');
        descHashes.push(wordsToBytes(data, false).subarray(0, 32).toString('hex'));
        break;
      case 13: hasD = true; break; // d
      case 6: // x
        if (seenExpiry) throw fail('duplicate expiry');
        seenExpiry = true;
        expiry = wordsToInt(data);
        break;
      case 19: // n
        if (seenPayee) throw fail('duplicate payee');
        seenPayee = true;
        if (len !== 53) throw fail('bad payee length');
        nKey = wordsToBytes(data, false).subarray(0, 33).toString('hex');
        break;
      default: break; // unknown or irrelevant tags are skipped, per BOLT11
    }
  }
  if (!paymentHash) throw fail('missing payment hash');
  // Signature: sha256(hrp bytes || data bytes, zero padded), recoverable 65 bytes.
  const sigBytes = wordsToBytes(words.slice(sigStart), false);
  if (sigBytes.length < 65) throw fail('bad signature length');
  const compact = sigBytes.subarray(0, 64);
  const recid = sigBytes[64];
  if (recid > 3) throw fail('bad recovery id');
  const msg = sha256(Buffer.concat([Buffer.from(hrp, 'utf8'), wordsToBytes(words.slice(0, sigStart), true)]));
  let recovered: string;
  try {
    const sig = secp256k1.Signature.fromCompact(compact.toString('hex')).addRecoveryBit(recid);
    recovered = sig.recoverPublicKey(msg).toHex(true);
    if (!secp256k1.verify(compact, msg, Buffer.from(recovered, 'hex'), { lowS: false })) throw new Error('signature does not verify');
    if (nKey && !secp256k1.verify(compact, msg, Buffer.from(nKey, 'hex'), { lowS: false })) throw new Error('signature does not match payee');
  } catch (e) {
    throw fail(`signature: ${(e as Error).message}`);
  }
  return {
    currency,
    amountMsat,
    createdAt,
    expirySeconds: expiry,
    paymentHash,
    descriptionHash: descHashes.length === 1 ? descHashes[0] : null,
    descriptionHashCount: descHashes.length,
    hasInlineDescription: hasD,
    signingKey: nKey ?? recovered,
  };
}

// ---------------------------------------------------------------- requirement validation

export interface LnbtcRequirement {
  scheme?: unknown;
  network?: unknown;
  amount?: unknown;
  asset?: unknown;
  payTo?: unknown;
  maxTimeoutSeconds?: unknown;
  extra?: Record<string, unknown> | null;
}

export interface ValidatedLnbtcPayment {
  invoice: string;
  network: string;
  amountMsat: bigint;
  /** Whole sats; only set when the amount is a multiple of 1000 msat. */
  amountSats: number | null;
  paymentHash: string;
  payTo: string;
  requestHash: string;
}

export interface ValidateOptions {
  /** The HTTP request the client will send (and resend on the paid retry). */
  request: HttpRequestInput;
  /** `PaymentRequired.resource.url` from the challenge; must equal the request URL. */
  resourceUrl: unknown;
  /** Unix seconds. Defaults to now. */
  nowSec?: number;
  skewSec?: number;
  /** Networks the caller can pay on. Defaults to mainnet only. */
  supportedNetworks?: readonly string[];
}

/** True when this requirement is an `exact` lnbtc offer on a network we can pay on. */
export function isSelectableLnbtc(req: LnbtcRequirement, supported: readonly string[] = [LNBTC_MAINNET]): boolean {
  return !!req && req.scheme === 'exact' && typeof req.network === 'string' && supported.includes(req.network);
}

/**
 * Client Payment Construction steps 1 to 9. Throws LnbtcError (spec reason strings) on any
 * defect. A returned value means the invoice is safe to hand to the payer.
 */
export function validateLnbtcRequirement(req: LnbtcRequirement, opts: ValidateOptions): ValidatedLnbtcPayment {
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const skew = opts.skewSec ?? DEFAULT_CLOCK_SKEW_SECONDS;
  const supported = opts.supportedNetworks ?? [LNBTC_MAINNET];
  const E = LnbtcError;

  // 1
  if (req.scheme !== 'exact') throw new E('unsupported_scheme');
  if (typeof req.network !== 'string' || !(req.network in NETWORK_CURRENCY) || !supported.includes(req.network)) {
    throw new E('unsupported_network');
  }
  if (req.asset !== 'BTC') throw new E('invalid_exact_lnbtc_asset');
  if (typeof req.amount !== 'string' || !/^[1-9][0-9]*$/.test(req.amount)) throw new E('invalid_exact_lnbtc_amount');
  const amountMsat = BigInt(req.amount);
  const timeout = req.maxTimeoutSeconds;
  if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout < 1) throw new E('invalid_exact_lnbtc_max_timeout');
  if (typeof req.payTo !== 'string' || !PAYTO_RE.test(req.payTo)) throw new E('invalid_exact_lnbtc_pay_to_malformed');
  try { secp256k1.ProjectivePoint.fromHex(req.payTo); } catch { throw new E('invalid_exact_lnbtc_pay_to_malformed'); }
  // 2
  const extra = req.extra;
  if (!extra || typeof extra !== 'object') throw new E('invalid_exact_lnbtc_payment_flow');
  if (extra.paymentFlow !== 'upfront') throw new E('invalid_exact_lnbtc_payment_flow');
  if (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== 'bolt11') {
    throw new E('invalid_exact_lnbtc_asset_transfer_method');
  }
  if (typeof extra.invoice !== 'string' || extra.invoice === '') throw new E('invalid_exact_lnbtc_invoice_missing');
  // 4 (computed before the invoice checks so a bad binding never reaches the payer)
  if (typeof extra.requestHash !== 'string' || !HEX64.test(extra.requestHash)) throw new E('invalid_exact_lnbtc_request_binding', 'requestHash');
  if (extra.requestBindingProfile !== 'http:1') {
    // pay_l402_api is an HTTP operation: an mcp:1 or unknown profile is never acceptable.
    throw new E('invalid_exact_lnbtc_request_binding', 'profile must be http:1 for an HTTP request');
  }
  const boundHeaders = parseHttpBindingParams(extra.requestBindingParams);
  const target = canonicalTargetUri(opts.request.url);
  if (opts.resourceUrl !== target) throw new E('invalid_exact_lnbtc_request_binding', 'resource.url does not match the request URL');
  const expected = httpRequestHash(opts.request, boundHeaders);
  if (extra.requestHash !== expected) throw new E('invalid_exact_lnbtc_request_mismatch');
  // 3
  const inv = decodeInvoice(extra.invoice);
  if (inv.hasInlineDescription || inv.descriptionHashCount !== 1 || inv.descriptionHash === null) {
    throw new E('invalid_exact_lnbtc_invoice_description');
  }
  if (inv.descriptionHash !== expected) throw new E('invalid_exact_lnbtc_invoice_request_mismatch');
  // 5, 6, 7
  if (inv.signingKey !== req.payTo) throw new E('invalid_exact_lnbtc_invoice_payee_mismatch');
  if (inv.currency !== NETWORK_CURRENCY[req.network]) throw new E('invalid_exact_lnbtc_invoice_currency_mismatch');
  if (inv.amountMsat === null || inv.amountMsat !== amountMsat) throw new E('invalid_exact_lnbtc_invoice_amount_mismatch');
  // 8, 9
  if (inv.expirySeconds !== timeout) throw new E('invalid_exact_lnbtc_invoice_expiry_mismatch');
  if (inv.createdAt > now + skew) throw new E('invalid_exact_lnbtc_invoice_created_in_future');
  if (now > inv.createdAt + inv.expirySeconds) throw new E('invalid_exact_lnbtc_invoice_expired');
  return {
    invoice: extra.invoice,
    network: req.network,
    amountMsat,
    amountSats: amountMsat % 1000n === 0n ? Number(amountMsat / 1000n) : null,
    paymentHash: inv.paymentHash,
    payTo: req.payTo,
    requestHash: expected,
  };
}

// ---------------------------------------------------------------- proof helpers

/** Preimage must be 64 lowercase hex characters and hash to the payment hash. */
export function checkPreimage(preimage: unknown, paymentHash: string): string {
  if (typeof preimage !== 'string' || preimage === '') throw new LnbtcError('invalid_exact_lnbtc_preimage_missing');
  if (!/^[0-9a-f]+$/.test(preimage)) throw new LnbtcError('invalid_exact_lnbtc_preimage_malformed');
  if (preimage.length !== 64) throw new LnbtcError('invalid_exact_lnbtc_preimage_length');
  if (sha256(Buffer.from(preimage, 'hex')).toString('hex') !== paymentHash) {
    throw new LnbtcError('invalid_exact_lnbtc_preimage_hash_mismatch');
  }
  return preimage;
}

/**
 * Facilitator-style proof check (no receiver access needed): the invoice signature is valid,
 * its signing key equals payTo, and SHA-256(preimage) equals its payment hash. Returns the
 * payment hash, which is the x402 `transaction` value. Replay protection is the caller's job.
 */
export function verifyLnbtcProof(invoice: string, preimage: unknown, payTo: string): { paymentHash: string } {
  const inv = decodeInvoice(invoice);
  if (inv.signingKey !== payTo) throw new LnbtcError('invalid_exact_lnbtc_invoice_payee_mismatch');
  checkPreimage(preimage, inv.paymentHash);
  return { paymentHash: inv.paymentHash };
}

/** PAYMENT-SIGNATURE header value: base64 of the PaymentPayload JSON. */
export function encodePaymentPayload(
  resource: unknown,
  accepted: LnbtcRequirement,
  preimage: string,
): string {
  const payload: Record<string, unknown> = { x402Version: 2, accepted, payload: { preimage } };
  if (resource !== undefined) payload.resource = resource;
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}
