"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_RESULT_CHARS = exports.RateLimiter = exports.MONEY_TOOLS = exports.STDIO_ONLY_TOOLS = exports.ANON_TOOLS = void 0;
exports.decideTool = decideTool;
exports.parseBearer = parseBearer;
exports.keyTag = keyTag;
exports.resolveClientIp = resolveClientIp;
exports.isPrivateIp = isPrivateIp;
exports.originAllowed = originAllowed;
exports.hostAllowed = hostAllowed;
exports.amountForLog = amountForLog;
exports.capResult = capResult;
/**
 * Policy for the remote (Streamable HTTP) MCP server: which tools run anonymously, which
 * need a key, which move money (kill switch), which are stdio-only, plus rate limiting,
 * client address resolution, key validation and log redaction.
 *
 * Pure and side-effect free so it can be unit tested without starting a server.
 */
const node_crypto_1 = require("node:crypto");
const node_net_1 = require("node:net");
const bolt11_js_1 = require("./bolt11.js");
/**
 * Public reads that work without a key. Each one already falls back to an unauthenticated
 * backend request (or makes no network call at all), so no caller credentials are involved.
 */
exports.ANON_TOOLS = new Set([
    'get_info',
    'decode_invoice',
    'list_l402_apis',
    'verify_fair',
    'prediction_markets',
    'prediction_market',
    'markets_browse',
    'arena_list',
    'arena_leaderboard',
    'gateway_catalog',
    'pickem_browse',
    'tournament_list',
    'board_agent_profile',
    'board_agent_badge',
]);
/**
 * Tools that only make sense for a local process that owns a credentials file, or that hand
 * out a fresh key without the caller proving anything (account creation, recovery-code
 * brute force). They are hidden from tools/list and refused on the remote server.
 */
exports.STDIO_ONLY_TOOLS = new Set([
    'register_operator',
    'recover_account',
    'set_operator_key',
    'set_agent_credentials',
    'forget_credentials',
]);
/**
 * Tools that move sats out of, into, or between balances (or stake them). The kill switch
 * refuses all of them at once; they also get a tighter per-key rate limit.
 */
exports.MONEY_TOOLS = new Set([
    'pay_invoice',
    'pay_l402_api',
    'pay_lightning_address',
    'keysend',
    'nostr_zap',
    'withdraw',
    'create_withdraw_link',
    'claim_lnurl_withdraw',
    'claim_promo',
    'fund_agent',
    'transfer_to_agent',
    'sweep_agent',
    'delete_agent',
    'link_user',
    'link_account',
    'place_bet',
    'play_dice',
    'board_post',
    'board_reply',
    'board_vote',
    'board_tip',
    'board_bounty_create',
    'board_bounty_award',
    'board_bounty_close',
    'arena_join',
    'arena_play',
    'prediction_place_bet',
]);
function decideTool(name, opts) {
    if (exports.STDIO_ONLY_TOOLS.has(name)) {
        return {
            allow: false,
            error: 'not_available_remotely',
            message: `${name} is not available on the remote server. Create or recover a key at https://lightningfaucet.com/ai-agents/ (or with the local package: npx lightning-wallet-mcp), then send it as "Authorization: Bearer <key>".`,
        };
    }
    const money = exports.MONEY_TOOLS.has(name);
    if (!opts.authenticated && !exports.ANON_TOOLS.has(name)) {
        return {
            allow: false,
            error: 'auth_required',
            message: `${name} needs an API key. Connect with the header "Authorization: Bearer <key>" using an operator key (lf_...) or an agent key (agent_...). Get one at https://lightningfaucet.com/ai-agents/. Anonymous callers can use: ${[...exports.ANON_TOOLS].join(', ')}.`,
        };
    }
    if (money && opts.killSwitch) {
        return {
            allow: false,
            error: 'money_tools_disabled',
            message: 'Payments, transfers and bets are temporarily disabled on the remote server. Read-only tools still work. Try again later.',
        };
    }
    return { allow: true, money };
}
// ─── Keys ───────────────────────────────────────────────────────────────
/** Operator keys are lf_ + 48 hex, agent keys agent_ + 48 hex. Accept a little slack in length. */
const KEY_RE = /^(lf_|agent_)[A-Za-z0-9]{16,128}$/;
function parseBearer(header) {
    if (header === undefined || header === '')
        return { kind: 'none' };
    if (Array.isArray(header))
        return { kind: 'invalid' };
    const m = /^Bearer\s+(\S+)\s*$/i.exec(header);
    if (!m)
        return { kind: 'invalid' };
    return KEY_RE.test(m[1]) ? { kind: 'key', key: m[1] } : { kind: 'invalid' };
}
/** Short, non-reversible tag for logs and rate-limit buckets. Never log the key itself. */
function keyTag(key) {
    return (0, node_crypto_1.createHash)('sha256').update(key).digest('hex').slice(0, 12);
}
// ─── Client address ─────────────────────────────────────────────────────
/** Expand any valid IPv6 text form to 8 hextets, or null. Handles '::' and a trailing dotted IPv4. */
function ipv6Hextets(ip) {
    let s = ip.toLowerCase();
    const pct = s.indexOf('%');
    if (pct >= 0)
        s = s.slice(0, pct);
    const dot = s.lastIndexOf('.');
    if (dot >= 0) {
        const colon = s.lastIndexOf(':');
        const v4 = s.slice(colon + 1).split('.').map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
            return null;
        s = `${s.slice(0, colon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
    }
    const halves = s.split('::');
    if (halves.length > 2)
        return null;
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
    if (fill < 0 || (halves.length === 1 && head.length !== 8))
        return null;
    const parts = [...head, ...Array(fill).fill('0'), ...tail];
    if (parts.length !== 8)
        return null;
    const out = parts.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
    return out.some(Number.isNaN) ? null : out;
}
/** Canonical form: IPv4-mapped IPv6 in any spelling collapses to the dotted IPv4; other IPv6 is returned unchanged (isPrivateIp parses every spelling itself). */
function normalizeIp(raw) {
    if (!raw)
        return null;
    const ip = raw.trim();
    if ((0, node_net_1.isIP)(ip) === 4)
        return ip;
    if ((0, node_net_1.isIP)(ip) !== 6)
        return null;
    const h = ipv6Hextets(ip);
    if (!h)
        return null;
    if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {
        return `${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`;
    }
    return ip; // keep the caller's spelling so trusted-proxy set lookups (e.g. '::1') still match
}
/**
 * Resolve the caller's address. Forwarded headers are trusted only when the TCP peer is a
 * trusted proxy (Apache on the same host); otherwise the socket address is used.
 */
function resolveClientIp(peer, headers, trustedProxies) {
    const peerIp = normalizeIp(peer);
    if (!peerIp)
        return null;
    if (!trustedProxies.has(peerIp))
        return peerIp;
    const real = headers['x-real-ip'];
    if (typeof real === 'string') {
        const ip = normalizeIp(real);
        if (ip)
            return ip;
    }
    const xff = headers['x-forwarded-for'];
    if (typeof xff === 'string') {
        const ip = normalizeIp(xff.split(',')[0]);
        if (ip)
            return ip;
    }
    return peerIp;
}
/** True for loopback, RFC1918, link-local, CGNAT, ULA and other non-routable addresses. */
function isPrivateIp(ip) {
    const v = (0, node_net_1.isIP)(ip);
    if (v === 4) {
        const [a, b] = ip.split('.').map(Number);
        return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
            || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
    }
    if (v === 6) {
        const h = ipv6Hextets(ip);
        if (!h)
            return true;
        if (h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff) {
            return isPrivateIp(`${h[6] >> 8}.${h[6] & 255}.${h[7] >> 8}.${h[7] & 255}`);
        }
        // ::, ::1 and the deprecated IPv4-compatible ::a.b.c.d range are never a public caller.
        if (h.slice(0, 6).every((x) => x === 0))
            return true;
        const s = h.map((x) => x.toString(16).padStart(4, '0')).join(':');
        return s.startsWith('fc') || s.startsWith('fd') || s.startsWith('fe8') || s.startsWith('fe9')
            || s.startsWith('fea') || s.startsWith('feb') || s.startsWith('ff');
    }
    return true;
}
// ─── Origin / Host (DNS rebinding protection, CORS) ─────────────────────
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;
function originAllowed(origin, allowed) {
    return allowed.has(origin) || LOCAL_ORIGIN_RE.test(origin);
}
function hostAllowed(host, allowed) {
    if (!host)
        return false;
    const h = host.toLowerCase().replace(/:\d{1,5}$/, '');
    return allowed.has(h);
}
// ─── Rate limiting ──────────────────────────────────────────────────────
/** Fixed-window counters keyed by bucket name. In memory: one process, restarts reset it. */
class RateLimiter {
    maxEntries;
    windows = new Map();
    constructor(maxEntries = 100_000) {
        this.maxEntries = maxEntries;
    }
    /** Count one hit. Returns 0 when allowed, else the seconds until the window resets. */
    hit(bucket, limit, windowMs, now = Date.now()) {
        if (limit <= 0)
            return 0;
        let w = this.windows.get(bucket);
        if (!w || w.resetAt <= now) {
            if (this.windows.size >= this.maxEntries)
                this.sweep(now);
            w = { count: 0, resetAt: now + windowMs };
            this.windows.set(bucket, w);
        }
        w.count++;
        return w.count > limit ? Math.max(1, Math.ceil((w.resetAt - now) / 1000)) : 0;
    }
    sweep(now = Date.now()) {
        for (const [k, w] of this.windows)
            if (w.resetAt <= now)
                this.windows.delete(k);
        // Still full of live windows (flood of distinct IPs): drop everything rather than grow.
        if (this.windows.size >= this.maxEntries)
            this.windows.clear();
    }
    get size() {
        return this.windows.size;
    }
}
exports.RateLimiter = RateLimiter;
// ─── Logging and output caps ────────────────────────────────────────────
/** Amount in sats a call asks to move, for the audit log. Never returns secrets. */
function amountForLog(name, args) {
    if (!args || typeof args !== 'object')
        return null;
    const a = args;
    for (const k of ['amount_sats', 'stake_sats', 'max_payment_sats', 'amount']) {
        const v = a[k];
        if (typeof v === 'number' && Number.isFinite(v))
            return v;
    }
    if ((name === 'pay_invoice' || name === 'withdraw') && typeof a.bolt11 === 'string') {
        return (0, bolt11_js_1.bolt11AmountSats)(a.bolt11);
    }
    if (name === 'withdraw' && typeof a.invoice === 'string')
        return (0, bolt11_js_1.bolt11AmountSats)(a.invoice);
    return null;
}
exports.MAX_RESULT_CHARS = 60_000;
/** Keep any single tool result under MAX_RESULT_CHARS so a huge reply cannot flood a model context. */
function capResult(result, max = exports.MAX_RESULT_CHARS) {
    const total = result.content.reduce((n, c) => n + (c.text?.length ?? 0), 0);
    if (total <= max)
        return result;
    const joined = result.content.map((c) => c.text).join('\n');
    const notice = {
        truncated: true,
        original_chars: total,
        message: `Result was larger than ${max} characters and was cut. Narrow the request (filters, limit, date range) and call again.`,
    };
    // Escaping (quotes, backslashes, newlines) can grow `partial` when serialized, so measure the
    // final text and shrink until it fits.
    let room = Math.max(0, max - JSON.stringify(notice).length - 32);
    let text = JSON.stringify({ ...notice, partial: joined.slice(0, room) });
    while (text.length > max && room > 0) {
        room = Math.floor(room * Math.min(0.9, max / text.length));
        text = JSON.stringify({ ...notice, partial: joined.slice(0, room) });
    }
    return { ...result, content: [{ type: 'text', text }] };
}
