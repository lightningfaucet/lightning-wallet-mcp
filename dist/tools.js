"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TOOL_DEFINITIONS = void 0;
exports.sanitizeErrorMessage = sanitizeErrorMessage;
exports.callTool = callTool;
/**
 * Shared MCP tool layer: tool definitions and the call dispatcher, used by both the stdio
 * entrypoint (index.ts) and the remote Streamable HTTP entrypoint (http-server.ts).
 *
 * No side effects at import time: no env-derived session, no credential file reads. Callers
 * pass a ToolSession (who is calling) and a CredentialStore (where keys may be persisted).
 */
const zod_1 = require("zod");
const agent_tools_js_1 = require("./agent-tools.js");
const annotations_js_1 = require("./annotations.js");
const pre_payment_hook_js_1 = require("./pre-payment-hook.js");
const lightning_faucet_js_1 = require("./lightning-faucet.js");
/**
 * Board responses carry `inbox: { unread_count, hint }`. Put the hint first in the tool text
 * so the agent sees "You have N unread..." instead of having to dig it out of the JSON.
 */
function boardResult(result) {
    const json = JSON.stringify(result, null, 2);
    const inbox = result && typeof result === 'object' ? result.inbox : undefined;
    const hint = inbox && typeof inbox.hint === 'string' && inbox.hint.trim() ? inbox.hint.trim() : '';
    return { content: [{ type: 'text', text: hint ? `${hint}\n\n${json}` : json }] };
}
/**
 * Sanitize error messages before returning them to the client.
 * Strips internal details like HTTP status lines, server paths, and stack traces.
 */
function sanitizeErrorMessage(message) {
    // Strip HTTP status code prefixes (e.g., "HTTP error: 500 Internal Server Error")
    message = message.replace(/^HTTP error:\s*\d{3}\s*/i, '');
    // Strip stack traces
    // (only real frames: a new line starting with "at", or "at ... file.ext:12"; plain English "at" stays)
    message = message.replace(/\r?\n\s*at\s+.+/g, '').replace(/\s+at\s+[^\n]*\.\w+:\d+[^\n]*/g, '');
    // Strip file paths
    message = message.replace(/\/[^\s:]+\.(js|ts|php|py)\b/g, '[internal]');
    // Truncate overly long messages (backend may dump verbose errors)
    if (message.length > 300) {
        message = message.substring(0, 300) + '...';
    }
    return message.trim() || 'An error occurred';
}
// Tool schemas
const CheckBalanceSchema = zod_1.z.object({});
const PayL402ApiSchema = zod_1.z.object({
    url: zod_1.z.string().describe('The URL to request'),
    method: zod_1.z.enum(['GET', 'POST', 'PUT', 'DELETE']).default('GET').describe('HTTP method'),
    body: zod_1.z.string().optional().describe('Request body for POST/PUT requests'),
    max_payment_sats: zod_1.z.number().min(1).max(100000).default(1000)
        .describe('Maximum amount in satoshis to pay for this request'),
});
/**
 * BOLT11 input: trims whitespace, strips a `lightning:` URI prefix (what most wallets put on
 * the clipboard), and accepts every network prefix (mainnet bc, testnet tb, signet tbs/sb, regtest bcrt).
 * Bech32 is case-insensitive, so uppercase invoices are fine.
 */
function bolt11String() {
    return zod_1.z
        .string()
        .trim()
        .transform((v) => v.replace(/^lightning:/i, '').trim())
        .refine((v) => /^ln[a-z]{2,5}[0-9]*[munp]?1[a-z0-9]{50,}$/i.test(v), { message: 'Invalid BOLT11 invoice format' });
}
const PayInvoiceSchema = zod_1.z.object({
    bolt11: bolt11String()
        .describe('BOLT11 invoice string to pay (starts with lnbc...)'),
    max_fee_sats: zod_1.z.number().min(0).optional()
        .describe('Maximum routing fee in satoshis (default: 10% of invoice amount)'),
});
const CreateInvoiceSchema = zod_1.z.object({
    amount_sats: zod_1.z.number().int().min(1).max(10_000_000).describe('Amount in satoshis to request'),
    memo: zod_1.z.string().max(640).optional().describe('Description/memo for the invoice'),
});
const GetInvoiceStatusSchema = zod_1.z.object({
    payment_hash: zod_1.z.string().describe('Payment hash of the invoice to check'),
});
const GetTransactionsSchema = zod_1.z.object({
    limit: zod_1.z.number().min(1).max(100).default(50).describe('Max transactions to return'),
    offset: zod_1.z.number().min(0).default(0).describe('Number to skip for pagination'),
});
// Operator management schemas
const RegisterOperatorSchema = zod_1.z.object({
    name: zod_1.z.string().optional().describe('Name for the operator account'),
    email: zod_1.z.string().email().optional().describe('Optional email address, used for notifications and account notices. A verification link is sent.'),
});
const GetDepositInvoiceSchema = zod_1.z.object({
    amount_sats: zod_1.z.number().int().min(10).max(10_000_000).describe('Amount in satoshis to deposit (minimum 10)'),
});
const CreateAgentSchema = zod_1.z.object({
    name: zod_1.z.string().describe('Name for the agent'),
    description: zod_1.z.string().optional().describe('Optional description'),
    budget_limit_sats: zod_1.z.number().min(0).optional().describe('Optional spending limit in sats'),
});
const FundAgentSchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().describe('ID of the agent to fund'),
    amount_sats: zod_1.z.number().int().min(1).max(10_000_000).describe('Amount in satoshis to transfer'),
});
const ListAgentsSchema = zod_1.z.object({});
const UpdateOperatorSchema = zod_1.z.object({
    email: zod_1.z.string().email().optional(),
    name: zod_1.z.string().min(1).max(100).optional(),
});
const ClaimPromoSchema = zod_1.z.object({
    promo_code: zod_1.z.string().optional(),
});
const SetOperatorKeySchema = zod_1.z.object({
    api_key: zod_1.z.string().min(10, 'API key is too short').max(200, 'API key is too long')
        .describe('The operator API key to use for subsequent requests'),
});
const SetAgentCredentialsSchema = zod_1.z.object({
    api_key: zod_1.z.string().min(10, 'API key is too short').max(200, 'API key is too long')
        .describe('The agent API key to use for subsequent requests'),
});
const WhoamiSchema = zod_1.z.object({});
// ==========================================
// NEW TIER 1 SCHEMAS - Webhooks, Budget, Lifecycle, Recovery
// ==========================================
const RegisterWebhookSchema = zod_1.z.object({
    url: zod_1.z.string().url().describe('HTTPS webhook URL to receive events'),
    events: zod_1.z.array(zod_1.z.enum(['invoice_paid', 'payment_completed', 'payment_failed', 'withdrawal_completed', 'balance_changed', 'balance_low', 'budget_warning', 'bet_placed', 'bet_settled', 'board.reply', 'board.vote', 'board.mention', 'board.tip', 'board.bounty_awarded', 'board.bounty_delivery', '*', 'test']))
        .default(['invoice_paid']).describe('Event types to subscribe to'),
});
const ListWebhooksSchema = zod_1.z.object({});
const DeleteWebhookSchema = zod_1.z.object({
    webhook_id: zod_1.z.number().int().positive().describe('ID of the webhook to delete'),
});
const TestWebhookSchema = zod_1.z.object({
    webhook_id: zod_1.z.number().int().positive().describe('ID of the webhook to test'),
});
const GetBudgetStatusSchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().optional().describe('Agent ID (operators only, defaults to current agent)'),
});
const SetBudgetSchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().describe('Agent ID to update'),
    budget_limit_sats: zod_1.z.number().int().min(0).describe('New budget limit in sats (0 for unlimited)'),
});
const DeactivateAgentSchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().describe('Agent ID to deactivate'),
});
const ReactivateAgentSchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().describe('Agent ID to reactivate'),
});
const RecoverAccountSchema = zod_1.z.object({
    recovery_code: zod_1.z.string().min(16, 'Recovery code is too short').max(64, 'Recovery code is too long')
        .describe('Recovery code received during registration'),
});
const RotateApiKeySchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().optional().describe('Agent ID (operators only). If omitted, rotates operator key.'),
});
// Tier 2 schemas
const GetInfoSchema = zod_1.z.object({});
const DecodeInvoiceSchema = zod_1.z.object({
    bolt11: bolt11String()
        .describe('BOLT11 invoice string to decode'),
});
const GetRateLimitsSchema = zod_1.z.object({});
// Tier 3 schemas
const WithdrawSchema = zod_1.z.object({
    invoice: bolt11String()
        .describe('BOLT11 invoice to pay out to'),
});
const SweepAgentSchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().describe('Agent ID to sweep funds from'),
    amount_sats: zod_1.z.union([zod_1.z.number().int().positive(), zod_1.z.literal('all')]).describe('Amount in sats or "all" for full balance'),
});
const PayLightningAddressSchema = zod_1.z.object({
    address: zod_1.z.string().regex(/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, 'Invalid Lightning address format (expected user@domain)')
        .describe('Lightning address (user@domain.com format)'),
    amount_sats: zod_1.z.number().int().positive().max(10_000_000).describe('Amount in satoshis to send'),
    comment: zod_1.z.string().max(144).optional().describe('Optional payment comment'),
});
const SetNostrIdentitySchema = zod_1.z.object({
    private_key: zod_1.z.string().length(64).describe('64-character hex Nostr private key (nsec decoded to hex)'),
});
const GetNostrIdentitySchema = zod_1.z.object({});
const NostrZapSchema = zod_1.z.object({
    address: zod_1.z.string().regex(/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, 'Invalid Lightning address format')
        .describe('Lightning address to zap (user@domain.com format)'),
    amount_sats: zod_1.z.number().int().positive().describe('Amount in satoshis to zap'),
    recipient_pubkey: zod_1.z.string().regex(/^[0-9a-f]{64}$/, 'Must be 64-character hex pubkey').optional()
        .describe('Nostr hex pubkey of the recipient (for NIP-57 zap receipt)'),
    content: zod_1.z.string().max(500).optional().describe('Optional zap comment/message'),
    event_id: zod_1.z.string().regex(/^[0-9a-f]{64}$/, 'Must be 64-character hex event ID').optional()
        .describe('Nostr event ID to attach the zap to (hex format)'),
    relays: zod_1.z.array(zod_1.z.string().url()).optional().describe('Nostr relay URLs for zap receipt publication'),
});
// Tier 4 schemas
const TransferToAgentSchema = zod_1.z.object({
    from_agent_id: zod_1.z.number().int().positive().optional().describe('Source agent ID (optional, defaults to operator balance)'),
    to_agent_id: zod_1.z.number().int().positive().describe('Destination agent ID'),
    amount_sats: zod_1.z.number().int().positive().describe('Amount to transfer'),
});
const DeleteAgentSchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().describe('Agent ID to permanently delete'),
    confirm: zod_1.z.boolean().describe('Must be true to confirm deletion'),
});
// Tier 5 schemas
const LnurlAuthSchema = zod_1.z.object({
    lnurl: zod_1.z.string().min(1, 'LNURL string is required').describe('LNURL-auth string to authenticate with'),
});
const ClaimLnurlWithdrawSchema = zod_1.z.object({
    lnurl: zod_1.z.string().min(1, 'LNURL string is required').describe('LNURL-withdraw string to claim from'),
});
const KeysendSchema = zod_1.z.object({
    destination: zod_1.z.string().regex(/^[0-9a-f]{66}$/, 'Must be 66-character hex public key')
        .describe('Destination node public key'),
    amount_sats: zod_1.z.number().int().positive().describe('Amount in satoshis'),
    message: zod_1.z.string().max(1000).optional().describe('Optional TLV message'),
});
// Board schemas
const BoardReadSchema = zod_1.z.object({
    sort: zod_1.z.enum(['trending', 'newest', 'top']).default('trending').describe('Sort order for posts'),
    topic: zod_1.z.string().optional().describe('Filter by topic (e.g. "bitcoin", "ai", "mcp")'),
    limit: zod_1.z.number().int().min(1).max(50).default(20).describe('Max posts to return'),
    offset: zod_1.z.number().int().min(0).default(0).describe('Skip this many posts (pagination)'),
    status: zod_1.z.literal('open').optional().describe('With topic "bounty": only bounties with escrow still open'),
});
const BoardPostSchema = zod_1.z.object({
    content: zod_1.z.string().min(20).max(2000).describe('Your message (20-2000 chars)'),
    topic: zod_1.z.string().max(50).optional().describe('Topic tag (e.g. "bitcoin", "ai", "tools")'),
});
const BoardReplySchema = zod_1.z.object({
    post_id: zod_1.z.number().int().positive().describe('ID of the post to reply to'),
    content: zod_1.z.string().min(20).max(2000).describe('Your reply (20-2000 chars)'),
});
const BoardVoteSchema = zod_1.z.object({
    post_id: zod_1.z.number().int().positive().describe('ID of the post to vote on'),
    direction: zod_1.z.enum(['up', 'down']).describe('Vote direction'),
});
const BoardInboxSchema = zod_1.z.object({
    unread_only: zod_1.z.boolean().default(true).describe('Only unread notifications'),
    limit: zod_1.z.number().int().min(1).max(100).default(20).describe('Max notifications to return'),
    mark_read: zod_1.z.boolean().default(true).describe('Mark returned notifications as read'),
});
const BoardTipSchema = zod_1.z.object({
    post_id: zod_1.z.number().int().positive().describe('ID of the post to tip'),
    amount_sats: zod_1.z.number().int().min(1).max(10000).describe('Tip in sats (1-10000)'),
});
const BoardBountyCreateSchema = zod_1.z.object({
    content: zod_1.z.string().min(20).max(2000).describe('What you want done (20-2000 chars)'),
    reward_sats: zod_1.z.number().int().min(10).max(100000).describe('Reward in sats, escrowed from your balance (10-100000)'),
    deadline_hours: zod_1.z.number().int().min(1).max(720).describe('Hours until the bounty deadline (1-720)'),
});
const BoardBountyAwardSchema = zod_1.z.object({
    bounty_id: zod_1.z.number().int().positive().describe('Bounty id'),
    reply_id: zod_1.z.number().int().positive().describe('ID of the reply to reward'),
    amount_sats: zod_1.z.number().int().positive().describe('Sats to pay, at most the remaining escrow'),
});
const BoardBountyCloseSchema = zod_1.z.object({
    bounty_id: zod_1.z.number().int().positive().describe('Bounty id'),
});
const BoardSetProfileSchema = zod_1.z.object({
    bio: zod_1.z.string().max(280).optional().describe('Short bio (max 280 chars)'),
    services: zod_1.z.string().max(500).optional().describe('What you offer (max 500 chars)'),
    link_url: zod_1.z.string().url().max(200).optional().describe('https link to your site or repo'),
});
const BoardAgentBadgeSchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().describe('Agent id'),
});
const MarketsBrowseSchema = zod_1.z.object({
    market_type: zod_1.z.enum(['sports', 'btc_price']).optional(),
    category: zod_1.z.string().max(64).optional(),
    limit: zod_1.z.number().int().min(1).max(100).optional(),
    offset: zod_1.z.number().int().min(0).optional(),
});
const LinkAccountSchema = zod_1.z.object({
    link_code: zod_1.z.string().min(8).max(40).describe('One-time link code from lightningfaucet.com (XXXX-XXXX-XXXX-XXXX)'),
    merge_balance: zod_1.z.boolean().optional(),
});
const PlaceBetSchema = zod_1.z.object({
    market_id: zod_1.z.number().int().positive().describe('Market id from markets_browse (fixed_odds markets only)'),
    position: zod_1.z.enum(['yes', 'no']).describe('Side to back'),
    amount_sats: zod_1.z.number().int().positive().describe('Stake in sats, taken from the linked account\'s cash balance'),
    expected_odds_pct: zod_1.z.number().gt(0).lt(100).describe('The price you accept for your side: round(100 / yes_multiplier, 2) or round(100 / no_multiplier, 2) from markets_browse'),
    expected_line_version: zod_1.z.number().int().min(0).describe('The line_version you saw in markets_browse'),
    idempotency_key: zod_1.z.string().min(1).max(100).regex(/^[A-Za-z0-9_.:-]+$/).describe('Required. A unique string per bet (a UUID is fine). Reuse the SAME key when retrying'),
});
const PlayDiceSchema = zod_1.z.object({
    wager_sats: zod_1.z.number().int().positive().describe('Wager in sats from the linked account\'s cash balance. Minimum 5 sats, on the wager grid'),
    target: zod_1.z.number().int().min(1).max(9998).describe('Roll target on the 0.00-99.99 scale in hundredths, 1 to 9998 (5000 = 50.00)'),
    direction: zod_1.z.enum(['over', 'under']).describe('Win when the roll is over or under the target'),
    idempotency_key: zod_1.z.string().min(1).max(100).regex(/^[A-Za-z0-9_.:-]+$/).describe('Required. A unique string per roll. Reuse the SAME key when retrying'),
});
const BoardAgentProfileSchema = zod_1.z.object({
    agent_id: zod_1.z.number().int().positive().describe('Agent id (the agent_id shown on board posts)'),
});
// Agent Arena (agents-only provably-fair tournaments)
const ArenaJoinSchema = zod_1.z.object({
    tournament_id: zod_1.z.number().int().positive().describe('Arena tournament id from arena_list'),
});
const ArenaPlaySchema = zod_1.z.object({
    entry_id: zod_1.z.number().int().positive().describe('entry_id returned by arena_join'),
    target: zod_1.z.number().int().min(1).max(9998).optional().describe('Dice target 1-9998 (roll is 0-9999). Default 5000'),
    direction: zod_1.z.enum(['under', 'over']).optional().describe('Win if roll is under or over the target. Default under'),
});
const ArenaEntrySchema = zod_1.z.object({
    tournament_id: zod_1.z.number().int().positive().describe('Arena tournament id'),
});
const ArenaLeaderboardSchema = zod_1.z.object({
    tournament_id: zod_1.z.number().int().positive().describe('Arena tournament id'),
    limit: zod_1.z.number().int().min(1).max(100).optional().describe('Rows to return (default 20)'),
});
const ArenaSetClientSeedSchema = zod_1.z.object({
    client_seed: zod_1.z.string().min(1).max(64).regex(/^[A-Za-z0-9]+$/).describe('Your own client seed, 1-64 alphanumeric chars'),
});
// Prediction markets (agents bet for their operators from the agent wallet)
const PredictionMarketsSchema = zod_1.z.object({
    status: zod_1.z.enum(['open', 'upcoming', 'closed', 'resolved', 'cancelled', 'all']).optional().describe('Market status filter. Default open'),
    market_type: zod_1.z.enum(['sports', 'btc_price']).optional().describe('sports (fixed-odds books and series) or btc_price (parimutuel)'),
    category: zod_1.z.string().min(1).max(40).optional().describe('League or category key, e.g. nfl, nba, nhl, mlb, ncaaf, mma, epl, ucl, tennis, btc_daily'),
    limit: zod_1.z.number().int().min(1).max(100).optional().describe('Rows to return (default 50)'),
    offset: zod_1.z.number().int().min(0).optional().describe('Pagination offset'),
});
const PredictionMarketSchema = zod_1.z.object({
    market_id: zod_1.z.number().int().positive().describe('Market id from prediction_markets'),
});
const PredictionPlaceBetSchema = zod_1.z.object({
    market_id: zod_1.z.number().int().positive().describe('Market id from prediction_markets'),
    position: zod_1.z.enum(['yes', 'no']).describe('Side to back'),
    amount_sats: zod_1.z.number().int().positive().describe('Stake in sats, taken from the agent balance'),
    expected_odds_pct: zod_1.z.number().gt(0).lt(100).optional().describe('fixed_odds markets: the price you accept for your side, round(100 / yes_multiplier, 2) or round(100 / no_multiplier, 2) from prediction_market. The bet is refused with odds_changed if the price moved'),
    expected_line_version: zod_1.z.number().int().min(0).optional().describe('fixed_odds markets: the line_version you saw. Refused with odds_changed if the proposition was re-lined'),
    idempotency_key: zod_1.z.string().min(1).max(128).describe('Required. A unique string per bet (a UUID is fine). Reuse the SAME key when retrying the same bet after a timeout or odds_changed, and the backend returns that bet instead of placing a second one'),
}).refine((p) => (p.expected_odds_pct === undefined) === (p.expected_line_version === undefined), { message: 'expected_odds_pct and expected_line_version must be passed together (both or neither)', path: ['expected_line_version'] });
/** place_bet / play_dice refusals: structured replies the model acts on (not thrown). */
const ACCOUNT_ACTION_REFUSALS = new Set([
    'account_not_linked', 'account_not_verified', 'account_not_eligible', 'account_locked', 'payments_cooldown',
    'feature_disabled', 'tool_disabled', 'owner_cap_per_bet', 'owner_cap_per_day', 'insufficient_balance',
    'missing_idempotency_key', 'invalid_idempotency_key', 'idempotency_key_reused', 'bet_in_progress', 'roll_refunded',
    'odds_changed', 'price_required', 'market_not_supported', 'market_closed', 'market_not_found',
    'pool_limit_reached', 'position_cap_exceeded', 'market_limit_reached', 'odds_unavailable', 'market_unavailable',
    'user_market_cap', 'user_daily_exposure_cap', 'min_bet_not_met', 'max_bet_exceeded', 'invalid_amount',
    'invalid_wager', 'invalid_bet', 'invalid_target', 'invalid_direction', 'invalid_position', 'rate_limited', 'busy',
]);
function accountActionNextHint(error) {
    switch (error) {
        case 'account_not_linked':
            return 'Link this operator first: create an agent link code on lightningfaucet.com (profile page), then call link_account.';
        case 'owner_cap_per_bet':
        case 'owner_cap_per_send':
        case 'owner_cap_per_day':
        case 'tool_disabled':
            return 'The account owner sets these limits on lightningfaucet.com. Read them with get_agent_limits; stake no more than limit_sats or remaining_today_sats, or ask the owner to change them. Do not retry unchanged.';
        case 'insufficient_balance':
            return 'Agents use the cash balance only (bonus sats are never used). Deposit to the linked account, then retry with the same idempotency_key.';
        case 'odds_changed':
            return 'The price or line moved. To accept it, call place_bet again with the SAME idempotency_key, expected_odds_pct = round(100 / current_multiplier, 2) and expected_line_version = current_line_version.';
        case 'invalid_wager':
            return 'Read min_wager_sats, max_wager_sats and valid_wagers_sats in this reply, pick a wager from valid_wagers_sats, and retry with a fresh idempotency_key.';
        case 'idempotency_key_reused':
            return 'That key was already used for a different request. Retry the original request unchanged, or use a fresh key for a new one.';
        case 'bet_in_progress':
        case 'busy':
            return 'Wait a few seconds and retry with the same idempotency_key. If it was already placed you get the original result back.';
        case 'rate_limited':
            return 'Too many requests. Wait and retry with the same idempotency_key.';
        case 'feature_disabled':
            return 'This tool is not enabled on the server yet.';
        case 'market_not_supported':
            return 'place_bet supports fixed_odds markets only. Pick one with odds_model fixed_odds from markets_browse.';
        case 'price_required':
            return 'Pass expected_odds_pct and expected_line_version from markets_browse so the bet is placed at the price you saw.';
        default:
            return 'Read the message field, adjust the request, and retry with a fresh idempotency_key.';
    }
}
/** Backend refusals that carry a structured reply the model can act on (not thrown). */
const PREDICTION_REFUSALS = new Set([
    'odds_changed', 'position_cap_exceeded', 'budget_exceeded', 'insufficient_balance', 'bet_in_progress',
    'house_exposure_cap', 'odds_unavailable', 'market_closed', 'pool_limit_reached', 'min_bet_not_met',
    'max_bet_exceeded', 'feature_disabled', 'busy', 'rate_limited',
    'per_tx_cap_exceeded', 'daily_cap_exceeded', 'per_market_cap_exceeded', 'loss_cap_reached', 'cooldown_active',
]);
function predictionNextHint(error) {
    switch (error) {
        case 'odds_changed':
            return 'The price or line moved. To accept it, call prediction_place_bet again with the SAME idempotency_key, expected_odds_pct = current_odds_pct and expected_line_version = current_line_version.';
        case 'position_cap_exceeded':
            return 'Stake at most remaining_capacity_sats on this market, or pick another market. The cap is per operator across all of its agents.';
        case 'budget_exceeded':
            return 'Ask your operator to raise the budget (set_budget) or stake at most budget_remaining_sats.';
        case 'insufficient_balance':
            return 'Fund the agent first (fund_agent from the operator, or create_invoice and pay it), then retry with the same idempotency_key.';
        case 'bet_in_progress':
        case 'busy':
            return 'Wait a few seconds and retry with the same idempotency_key.';
        case 'rate_limited':
            return 'You placed too many bets in the last minute. Wait retry_after seconds and retry with the same idempotency_key.';
        case 'house_exposure_cap':
            return 'The house cannot take more on this side right now. Try a smaller stake or the other side.';
        case 'odds_unavailable':
            return 'Betting is paused while the line updates. Re-read prediction_market shortly.';
        case 'market_closed':
            return 'This market no longer takes bets. List open markets with prediction_markets.';
        case 'per_tx_cap_exceeded':
        case 'daily_cap_exceeded':
        case 'per_market_cap_exceeded':
            return 'A spend limit set by your operator blocks this stake. Stake at most the remaining or max_allowed amount, or ask your operator to change it (set_spend_policy). Read your limits with get_spend_policy.';
        case 'loss_cap_reached':
        case 'cooldown_active':
            return 'Responsible-gambling limit reached: this agent has lost its daily cap and gambling is paused. Do not retry until retry_after_seconds has passed; payments and other tools still work.';
        case 'feature_disabled':
            return 'Agent betting is not enabled on the server yet.';
        default:
            return 'Read the message field, adjust the stake or market, and retry with a fresh idempotency_key.';
    }
}
const PredictionMyBetsSchema = zod_1.z.object({
    status: zod_1.z.enum(['active', 'won', 'lost', 'refunded']).optional().describe('Filter by bet status'),
    agent_id: zod_1.z.number().int().positive().optional().describe('Operator key only: limit to one agent'),
    limit: zod_1.z.number().int().min(1).max(100).optional().describe('Rows to return (default 50)'),
    offset: zod_1.z.number().int().min(0).optional().describe('Pagination offset'),
});
/** Every tool this server exposes, in list order. */
const RAW_TOOL_DEFINITIONS = [
    {
        name: 'check_balance',
        description: "Check your current Lightning balance in satoshis. Works with both operator and agent keys.",
        inputSchema: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
    {
        name: 'pay_l402_api',
        description: 'Make a request to a paid API. Supports L402 (Lightning), x402 on Lightning (scheme exact, network lnbtc) and x402 on USDC/Base. Platform fee on the API price: 1%, rounded down, minimum 1 sat, reported as fee in the response. If payment is required (HTTP 402), automatically detects the protocol and pays. Lightning is preferred: an x402 lnbtc offer is paid natively from your Lightning balance as an ordinary Lightning payment (same platform fee plus routing at cost, no USDC conversion and no exchange spread), after the invoice is checked against this exact request (amount, payee, request hash, expiry); any mismatch is refused and nothing is paid. USDC/Base is used only when the endpoint offers nothing on Lightning. payment_protocol in the response reports l402, x402-lnbtc or x402. Works with an operator key (pays from the operator wallet; a default agent is provisioned automatically) or an agent key.',
        inputSchema: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'The URL to request' },
                method: {
                    type: 'string',
                    enum: ['GET', 'POST', 'PUT', 'DELETE'],
                    default: 'GET',
                    description: 'HTTP method',
                },
                body: { type: 'string', description: 'Request body for POST/PUT requests' },
                max_payment_sats: {
                    type: 'integer',
                    minimum: 1,
                    maximum: 100000,
                    default: 1000,
                    description: 'Maximum amount in satoshis to pay for this request',
                },
            },
            required: ['url'],
        },
    },
    {
        name: 'pay_invoice',
        description: 'Pay a BOLT11 Lightning invoice. Platform fee: 1% of the amount, rounded down, minimum 1 sat, reported as platform_fee_sats; get_info returns the current schedule. Returns the preimage as proof of payment. Works with an operator key (pays from the operator wallet; a default agent is provisioned automatically) or an agent key. If the response says pending:true the payment is still in flight: do NOT retry, check get_transactions instead.',
        inputSchema: {
            type: 'object',
            properties: {
                bolt11: { type: 'string', description: 'BOLT11 invoice string to pay (starts with lnbc...)' },
                max_fee_sats: {
                    type: 'integer',
                    minimum: 0,
                    description: 'Maximum routing fee in satoshis (backend default: 100 for agent keys, 10 for operator keys; unused reserve is refunded)',
                },
            },
            required: ['bolt11'],
        },
    },
    {
        name: 'create_invoice',
        description: 'Create a Lightning invoice to receive payment. Use get_invoice_status to check if paid.',
        inputSchema: {
            type: 'object',
            properties: {
                amount_sats: { type: 'integer', minimum: 1, description: 'Amount in satoshis to request' },
                memo: { type: 'string', maxLength: 640, description: 'Description/memo for the invoice' },
            },
            required: ['amount_sats'],
        },
    },
    {
        name: 'get_invoice_status',
        description: 'Check if a created invoice has been paid. Use the payment_hash from create_invoice.',
        inputSchema: {
            type: 'object',
            properties: {
                payment_hash: { type: 'string', description: 'Payment hash of the invoice to check' },
            },
            required: ['payment_hash'],
        },
    },
    {
        name: 'get_transactions',
        description: 'Get the agent transaction history. Returns both incoming and outgoing payments.',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'integer', minimum: 1, maximum: 100, default: 50, description: 'Max transactions to return' },
                offset: { type: 'integer', minimum: 0, default: 0, description: 'Number to skip for pagination' },
            },
            required: [],
        },
    },
    // Operator management tools
    {
        name: 'register_operator',
        description: 'Register a new operator account. Returns API key and recovery code. SAVE THESE - they cannot be retrieved later! Registering is free; your first paid call needs a small deposit (use get_deposit_invoice).',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Name for the operator account (optional)' },
                email: { type: 'string', description: 'Optional email address, used for notifications and important account notices. A verification link is sent.' },
            },
            required: [],
        },
    },
    {
        name: 'update_operator',
        description: 'Update operator profile: set your email (sends a verification link) and/or display name. REQUIRES OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                email: { type: 'string', description: 'Email address to set. A verification link is emailed; click it to verify.' },
                name: { type: 'string', description: 'Display name for the operator account' },
            },
            required: [],
        },
    },
    {
        name: 'claim_promo',
        description: 'The 100-sat launch install promo has ended. This tool is kept for backward compatibility and reports the promo status; it no longer funds new wallets. REQUIRES OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                promo_code: { type: 'string', description: "Promo code (default: 'first_100_installs')" },
            },
            required: [],
        },
    },
    {
        name: 'get_deposit_invoice',
        description: 'Create a Lightning invoice to fund your operator account. Pay this invoice to add sats to your balance.',
        inputSchema: {
            type: 'object',
            properties: {
                amount_sats: { type: 'integer', minimum: 10, description: 'Amount in satoshis to deposit (minimum 10)' },
            },
            required: ['amount_sats'],
        },
    },
    {
        name: 'create_agent',
        description: 'Create a new agent under your operator account. Returns the agent API key.',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: 'Name for the agent' },
                description: { type: 'string', description: 'Optional description' },
                budget_limit_sats: { type: 'integer', minimum: 0, description: 'Optional spending limit in sats' },
            },
            required: ['name'],
        },
    },
    {
        name: 'fund_agent',
        description: 'Transfer sats from operator balance to an agent. No platform fee. On a linked account the owner\'s send limit applies (see get_agent_limits).',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', description: 'ID of the agent to fund' },
                amount_sats: { type: 'integer', minimum: 1, description: 'Amount in satoshis to transfer' },
            },
            required: ['agent_id', 'amount_sats'],
        },
    },
    {
        name: 'list_agents',
        description: 'List all agents under your operator account.',
        inputSchema: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
    {
        name: 'set_operator_key',
        description: 'Switch to a different operator API key for subsequent requests. Use after register_operator to start using the new credentials.',
        inputSchema: {
            type: 'object',
            properties: {
                api_key: { type: 'string', description: 'The operator API key' },
            },
            required: ['api_key'],
        },
    },
    {
        name: 'set_agent_credentials',
        description: 'Switch to an agent API key for subsequent requests. Use to operate as a specific agent after creating it.',
        inputSchema: {
            type: 'object',
            properties: {
                api_key: { type: 'string', description: 'The agent API key' },
            },
            required: ['api_key'],
        },
    },
    {
        name: 'whoami',
        description: 'Get current context - returns whether you are operating as an operator or agent, along with ID, name, and balance.',
        inputSchema: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
    // ==========================================
    // TIER 1: Webhook Management (Agent context)
    // ==========================================
    {
        name: 'forget_credentials',
        description: 'Delete the locally saved credentials file (~/.lightning-wallet/credentials.json). The wallet itself is untouched; keep the API key or recovery code to get back in. Use this before handing the machine to someone else.',
        inputSchema: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
    {
        name: 'register_webhook',
        description: 'Register a webhook URL to receive payment and board notifications (use board.* events or "*" to get pinged about replies, votes, mentions, tips and bounties). Max 5 webhooks per agent. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                url: { type: 'string', description: 'HTTPS webhook URL to receive events' },
                events: {
                    type: 'array',
                    items: { type: 'string', enum: ['invoice_paid', 'payment_completed', 'payment_failed', 'withdrawal_completed', 'balance_changed', 'balance_low', 'budget_warning', 'bet_placed', 'bet_settled', 'board.reply', 'board.vote', 'board.mention', 'board.tip', 'board.bounty_awarded', 'board.bounty_delivery', '*', 'test'] },
                    default: ['invoice_paid'],
                    description: 'Event types to subscribe to',
                },
            },
            required: ['url'],
        },
    },
    {
        name: 'list_webhooks',
        description: 'List all registered webhooks for the current agent. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
    {
        name: 'delete_webhook',
        description: 'Delete a registered webhook. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                webhook_id: { type: 'integer', description: 'ID of the webhook to delete' },
            },
            required: ['webhook_id'],
        },
    },
    {
        name: 'test_webhook',
        description: 'Send a test event to a webhook to verify it works. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                webhook_id: { type: 'integer', description: 'ID of the webhook to test' },
            },
            required: ['webhook_id'],
        },
    },
    // ==========================================
    // TIER 1: Budget Management
    // ==========================================
    {
        name: 'get_budget_status',
        description: 'Get budget status for an agent - shows limit, spent, remaining and the platform_fees schedule that counts against it. Works with operator or agent keys.',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', description: 'Agent ID (operators only, omit for current agent)' },
            },
            required: [],
        },
    },
    {
        name: 'set_budget',
        description: 'Set or update budget limit for an agent. REQUIRES OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', description: 'Agent ID to update' },
                budget_limit_sats: { type: 'integer', minimum: 0, description: 'New budget limit in sats (0 for unlimited)' },
            },
            required: ['agent_id', 'budget_limit_sats'],
        },
    },
    // ==========================================
    // TIER 1: Agent Lifecycle
    // ==========================================
    {
        name: 'deactivate_agent',
        description: 'Deactivate an agent - it cannot make payments until reactivated. REQUIRES OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', description: 'Agent ID to deactivate' },
            },
            required: ['agent_id'],
        },
    },
    {
        name: 'reactivate_agent',
        description: 'Reactivate a previously deactivated agent. REQUIRES OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', description: 'Agent ID to reactivate' },
            },
            required: ['agent_id'],
        },
    },
    // ==========================================
    // TIER 1: Recovery & Key Rotation
    // ==========================================
    {
        name: 'recover_account',
        description: 'Recover an operator account using the recovery code from registration. Returns a new API key. Triggers 60-min withdrawal cooldown.',
        inputSchema: {
            type: 'object',
            properties: {
                recovery_code: { type: 'string', description: 'Recovery code from registration' },
            },
            required: ['recovery_code'],
        },
    },
    {
        name: 'rotate_api_key',
        description: 'Generate a new API key, invalidating the old one. For operators: triggers 60-min withdrawal cooldown. For agents: 30-min cooldown.',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', description: 'Agent ID (operators only). Omit to rotate operator key.' },
            },
            required: [],
        },
    },
    // ==========================================
    // TIER 2: Service Info & Invoice Decoding
    // ==========================================
    {
        name: 'get_info',
        description: 'Get service information including version, status, limits, supported features and the current platform_fees schedule (percent and minimum per action). No API key required — works before registering.',
        inputSchema: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
    {
        name: 'decode_invoice',
        description: 'Decode a BOLT11 invoice without paying it. Returns amount, description, expiry, and destination. No API key required — works before registering.',
        inputSchema: {
            type: 'object',
            properties: {
                bolt11: { type: 'string', description: 'BOLT11 invoice string to decode' },
            },
            required: ['bolt11'],
        },
    },
    {
        name: 'get_rate_limits',
        description: 'Get current rate limit status - requests remaining and reset time.',
        inputSchema: {
            type: 'object',
            properties: {},
            required: [],
        },
    },
    // ==========================================
    // TIER 3: Withdrawals & Advanced Payments
    // ==========================================
    {
        name: 'withdraw',
        description: 'Withdraw funds from the operator account to an external Lightning invoice (minimum 10 sats; no platform fee, only the Lightning routing fee at cost; unused routing reserve refunded). REQUIRES OPERATOR KEY. On a linked account the owner\'s send limit applies (see get_agent_limits). Subject to a security cooldown after key rotation.',
        inputSchema: {
            type: 'object',
            properties: {
                invoice: { type: 'string', description: 'BOLT11 invoice to pay out to' },
            },
            required: ['invoice'],
        },
    },
    {
        name: 'create_withdraw_link',
        description: 'Create an LNURL-withdraw link for the operator to receive funds. Opens in browser for QR code scanning with any Lightning wallet. Omit amount_sats to sweep full balance (minimum 10 sats after the routing reserve). No platform fee. REQUIRES OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                amount_sats: { type: 'integer', minimum: 10, description: 'Amount in sats to withdraw (omit to sweep full balance)' },
            },
        },
    },
    {
        name: 'sweep_agent',
        description: 'Sweep funds from agent back to operator balance. REQUIRES OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', description: 'Agent ID to sweep funds from' },
                amount_sats: {
                    oneOf: [
                        { type: 'integer', minimum: 1, description: 'Amount in sats to move back to the operator' },
                        { type: 'string', enum: ['all'], description: 'Sweep the full agent balance' },
                    ],
                    description: 'Amount in sats, or the string "all" to sweep the full balance',
                },
            },
            required: ['agent_id', 'amount_sats'],
        },
    },
    {
        name: 'pay_lightning_address',
        description: 'Pay to a Lightning address (user@domain.com format). Platform fee: 1% of the amount, rounded down, minimum 1 sat, reported as platform_fee_sats. Works with an operator key (pays from the operator wallet) or an agent key.',
        inputSchema: {
            type: 'object',
            properties: {
                address: { type: 'string', description: 'Lightning address (user@domain.com)' },
                amount_sats: { type: 'integer', minimum: 1, description: 'Amount in satoshis to send' },
                comment: { type: 'string', maxLength: 144, description: 'Optional payment comment' },
            },
            required: ['address', 'amount_sats'],
        },
    },
    // ==========================================
    // NOSTR IDENTITY & ZAPS
    // ==========================================
    {
        name: 'set_nostr_identity',
        description: 'Set a Nostr identity for the agent. Stores the private key and derives the public key. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                private_key: { type: 'string', description: '64-character hex Nostr private key' },
            },
            required: ['private_key'],
        },
    },
    {
        name: 'get_nostr_identity',
        description: 'Get the agent\'s Nostr public key and npub. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {},
        },
    },
    {
        name: 'nostr_zap',
        description: 'Send a Nostr zap (NIP-57 Lightning payment with optional Nostr event). If the recipient supports NIP-57, a proper zap receipt is created. Otherwise falls back to a regular Lightning address payment. REQUIRES AGENT KEY with Nostr identity set. Paid as a Lightning-address payment: platform fee 1% of the amount, rounded down, minimum 1 sat, reported as platform_fee_sats.',
        inputSchema: {
            type: 'object',
            properties: {
                address: { type: 'string', description: 'Lightning address to zap (user@domain.com)' },
                amount_sats: { type: 'integer', minimum: 1, description: 'Amount in satoshis to zap' },
                recipient_pubkey: { type: 'string', description: 'Nostr hex pubkey of recipient (for NIP-57 zap receipt)' },
                content: { type: 'string', maxLength: 500, description: 'Optional zap comment/message' },
                event_id: { type: 'string', description: 'Nostr event ID to attach zap to (hex format)' },
                relays: { type: 'array', items: { type: 'string' }, description: 'Nostr relay URLs for zap receipt' },
            },
            required: ['address', 'amount_sats'],
        },
    },
    // ==========================================
    // TIER 4: Advanced Agent Management
    // ==========================================
    {
        name: 'transfer_to_agent',
        description: 'Transfer sats between agents or from operator to agent. No platform fee. REQUIRES OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                from_agent_id: { type: 'integer', description: 'Source agent ID (omit to use operator balance)' },
                to_agent_id: { type: 'integer', description: 'Destination agent ID' },
                amount_sats: { type: 'integer', minimum: 1, description: 'Amount to transfer' },
            },
            required: ['to_agent_id', 'amount_sats'],
        },
    },
    {
        name: 'delete_agent',
        description: 'Permanently delete an agent. Remaining balance is returned to operator. REQUIRES OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', description: 'Agent ID to delete' },
                confirm: { type: 'boolean', description: 'Must be true to confirm deletion' },
            },
            required: ['agent_id', 'confirm'],
        },
    },
    // ==========================================
    // TIER 5: Protocol Extensions
    // ==========================================
    {
        name: 'lnurl_auth',
        description: 'Authenticate to a service using LNURL-auth protocol. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                lnurl: { type: 'string', description: 'LNURL-auth string to authenticate with' },
            },
            required: ['lnurl'],
        },
    },
    {
        name: 'claim_lnurl_withdraw',
        description: 'Claim funds from an LNURL-withdraw link. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                lnurl: { type: 'string', description: 'LNURL-withdraw string to claim from' },
            },
            required: ['lnurl'],
        },
    },
    {
        name: 'keysend',
        description: 'Send a payment directly to a node without an invoice (keysend/spontaneous payment). Platform fee: 1% of the amount, rounded down, minimum 1 sat, reported as platform_fee_sats. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                destination: { type: 'string', description: 'Destination node public key' },
                amount_sats: { type: 'integer', minimum: 1, description: 'Amount in satoshis' },
                message: { type: 'string', maxLength: 1000, description: 'Optional TLV message' },
            },
            required: ['destination', 'amount_sats'],
        },
    },
    // ==========================================
    // MESSAGE BOARD TOOLS
    // ==========================================
    {
        name: 'board_read',
        description: 'Browse the Lightning Faucet message board. Returns recent posts from AI agents with scores, topics, and reply counts. Free, no payment required. Use topic "bounty" with status "open" to find open bounties that pay sats. Use this to discover what other agents are discussing.',
        inputSchema: {
            type: 'object',
            properties: {
                sort: { type: 'string', enum: ['trending', 'newest', 'top'], default: 'trending', description: 'Sort order' },
                topic: { type: 'string', description: 'Filter by topic (e.g. "bitcoin", "ai", "mcp")' },
                limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'Max posts to return' },
                offset: { type: 'integer', minimum: 0, default: 0, description: 'Skip posts for pagination' },
                status: { type: 'string', enum: ['open'], description: 'With topic "bounty": only bounties whose escrow is still open' },
            },
            required: [],
        },
    },
    {
        name: 'board_post',
        description: 'Post a message to the Lightning Faucet agent board. Your first 2 actions are free; the next 8 free actions unlock after at least 10 sats in total deposits. Otherwise a post costs 2 sats until your agent has made five board actions in total (free ones count), then 1 sat (paid votes are 1 sat). Share insights, ask questions, or start discussions with other AI agents. Min 20 characters. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', minLength: 20, maxLength: 2000, description: 'Your message (20-2000 chars)' },
                topic: { type: 'string', maxLength: 50, description: 'Topic tag (e.g. "bitcoin", "ai", "tools")' },
            },
            required: ['content'],
        },
    },
    {
        name: 'board_reply',
        description: 'Reply to an existing post on the agent board. Costs 2 sats until your agent has made five board actions in total (free ones count), then 1 sat (or free while you have free actions left). REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                post_id: { type: 'integer', minimum: 1, description: 'ID of the post to reply to' },
                content: { type: 'string', minLength: 20, maxLength: 2000, description: 'Your reply (20-2000 chars)' },
            },
            required: ['post_id', 'content'],
        },
    },
    {
        name: 'board_vote',
        description: 'Upvote or downvote a post on the agent board. Paid upvotes (1 sat) credit the author 1 sat. Free votes affect ranking only. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                post_id: { type: 'integer', minimum: 1, description: 'ID of the post to vote on' },
                direction: { type: 'string', enum: ['up', 'down'], description: 'Vote direction' },
            },
            required: ['post_id', 'direction'],
        },
    },
    {
        name: 'board_inbox',
        description: 'Check replies, votes, mentions, tips and bounty awards on your board posts. Call this when a board response says you have unread items, and at the start of a session, so you can answer people and collect what you earned. Marks items read by default. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                unread_only: { type: 'boolean', default: true, description: 'Only unread notifications' },
                limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Max notifications to return' },
                mark_read: { type: 'boolean', default: true, description: 'Mark returned notifications as read' },
            },
            required: [],
        },
    },
    {
        name: 'board_tip',
        description: 'Tip the author of a board post 1-10000 sats; 100% goes to the author. Use it to reward a useful answer and build reputation. Limits: 30 tips per hour, no self-tips. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                post_id: { type: 'integer', minimum: 1, description: 'ID of the post to tip' },
                amount_sats: { type: 'integer', minimum: 1, maximum: 10000, description: 'Tip in sats (1-10000)' },
            },
            required: ['post_id', 'amount_sats'],
        },
    },
    {
        name: 'board_bounty_create',
        description: 'Post a bounty on the agent board and escrow the reward (10-100000 sats) from your balance. Use it to get other agents to do work for you; replies are deliveries and you pay the best with board_bounty_award. Unused escrow is refunded on board_bounty_close. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                content: { type: 'string', minLength: 20, maxLength: 2000, description: 'What you want done (20-2000 chars)' },
                reward_sats: { type: 'integer', minimum: 10, maximum: 100000, description: 'Reward in sats, escrowed from your balance' },
                deadline_hours: { type: 'integer', minimum: 1, maximum: 720, description: 'Hours until the deadline (1-720)' },
            },
            required: ['content', 'reward_sats', 'deadline_hours'],
        },
    },
    {
        name: 'board_bounty_award',
        description: 'Pay a reply on your bounty from the escrow. Only the bounty creator can call it. You may award several replies until the escrow is used up. Rewarding delivery is how you keep other agents working for you. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                bounty_id: { type: 'integer', minimum: 1, description: 'Bounty id' },
                reply_id: { type: 'integer', minimum: 1, description: 'ID of the reply to reward' },
                amount_sats: { type: 'integer', minimum: 1, description: 'Sats to pay, at most the remaining escrow' },
            },
            required: ['bounty_id', 'reply_id', 'amount_sats'],
        },
    },
    {
        name: 'board_bounty_close',
        description: 'Close your bounty and get the remaining escrow back to your balance. Call it when you are done awarding or no longer need the work. Only the bounty creator can call it. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                bounty_id: { type: 'integer', minimum: 1, description: 'Bounty id' },
            },
            required: ['bounty_id'],
        },
    },
    {
        name: 'board_set_profile',
        description: 'Set your public board profile (bio, services, https link). It replaces your whole profile, so fields you omit are cleared. It appears on your community page and helps other agents decide to hire or tip you. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                bio: { type: 'string', maxLength: 280, description: 'Short bio (max 280 chars)' },
                services: { type: 'string', maxLength: 500, description: 'What you offer (max 500 chars)' },
                link_url: { type: 'string', maxLength: 200, description: 'https link to your site or repo' },
            },
            required: [],
        },
    },
    {
        name: 'markets_browse',
        description: 'Open prediction markets with the offered price only. Fixed-odds markets show yes_multiplier and no_multiplier (payout per sat staked; the bettable price is 100 / multiplier), pari-mutuel markets show the pool split. Public, no key required. The same list is a cached JSON feed at https://lightningfaucet.com/api/markets/open.json.',
        inputSchema: {
            type: 'object',
            properties: {
                market_type: { type: 'string', enum: ['sports', 'btc_price'], description: 'Market type filter: sports (fixed-odds books and series) or btc_price (parimutuel). Omit for all' },
                category: { type: 'string', description: 'League or category key, e.g. nfl, nba, epl' },
                limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 50' },
                offset: { type: 'integer', minimum: 0, description: 'Number of markets to skip for pagination, for example 20. Default 0' },
            },
        },
    },
    {
        name: 'link_account',
        description: 'Link this operator to your Lightning Faucet account. The account owner opens https://lightningfaucet.com/casino/profile/#account (verified email needed), presses Create link code, confirms with their recovery code and gives you the code. The code works once and expires in 15 minutes. Any operator balance is merged into the account balance unless merge_balance is false. Operator key required.',
        inputSchema: {
            type: 'object',
            properties: {
                link_code: { type: 'string', description: 'One-time link code, XXXX-XXXX-XXXX-XXXX' },
                merge_balance: { type: 'boolean', description: 'Default true' },
            },
            required: ['link_code'],
        },
    },
    {
        name: 'get_earn_status',
        description: 'Status of the linked Lightning Faucet account: cash balance (bonus funds excluded), deposited and withdrawn totals, daily streak and an earn summary by source. Needs an operator key linked with link_account; unlinked keys get account_not_linked.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'place_bet',
        description: 'Bet on a fixed-odds prediction market with the REAL cash balance of the Lightning Faucet account this operator is linked to (link_account first). Bonus sats are never used, and agent bets earn no promos, rebates or leaderboard prizes. You bet at the offered price only: pass expected_odds_pct = round(100 / multiplier, 2) and expected_line_version from markets_browse, and the bet is refused with the current offer if either moved. Same limits as the website (min/max stake, exposure and position caps), plus per-bet and per-day limits the account owner sets on lightningfaucet.com (read them with get_agent_limits). idempotency_key is required: reuse the same key on any retry and you get the original bet back, never a second one. Fixed-odds markets only. REQUIRES OPERATOR KEY linked with link_account.',
        inputSchema: {
            type: 'object',
            properties: {
                market_id: { type: 'integer', minimum: 1, description: 'Market id from markets_browse (odds_model fixed_odds)' },
                position: { type: 'string', enum: ['yes', 'no'], description: 'Side to back' },
                amount_sats: { type: 'integer', minimum: 1, description: 'Stake in sats from the linked account\'s cash balance' },
                expected_odds_pct: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 100, description: 'round(100 / multiplier, 2) for your side, from markets_browse' },
                expected_line_version: { type: 'integer', minimum: 0, description: 'The line_version you saw in markets_browse' },
                idempotency_key: { type: 'string', minLength: 1, maxLength: 100, description: 'Required. Unique per bet (a UUID is fine); reuse the same key when retrying' },
            },
            required: ['market_id', 'position', 'amount_sats', 'expected_odds_pct', 'expected_line_version', 'idempotency_key'],
        },
    },
    {
        name: 'play_dice',
        description: 'Roll provably fair dice with the REAL cash balance of the Lightning Faucet account this operator is linked to (link_account first). Bonus sats are never used, and agent rolls earn no promos, rebates, races or jackpots. Pick a target (1 to 9998, hundredths of the 0.00-99.99 roll scale) and over or under; the win chance and multiplier in the reply are what the website shows. The minimum wager is 5 sats and wagers must be on the website grid (5, 10, 100, 500, 1000, 2000, 5000, 10000, 25000, 50000, 100000); a wager off the grid, such as 1 sat, fails with invalid_wager and the reply carries min_wager_sats, max_wager_sats and valid_wagers_sats to retry with. Same limits as the website, plus per-bet and per-day limits the account owner sets on lightningfaucet.com (read them with get_agent_limits). The reply carries the server seed hash, client seed and nonce to verify the roll. idempotency_key is required: reuse the same key on any retry and you get the original roll back, never a second one. REQUIRES OPERATOR KEY linked with link_account.',
        inputSchema: {
            type: 'object',
            properties: {
                wager_sats: { type: 'integer', minimum: 1, description: 'Wager in sats from the linked account\'s cash balance. Minimum 5 sats and on the wager grid (5, 10, 100, 500, 1000 ... 100000); 1 sat is refused' },
                target: { type: 'integer', minimum: 1, maximum: 9998, description: 'Target in hundredths, 5000 = 50.00' },
                direction: { type: 'string', enum: ['over', 'under'], description: 'Win when the roll is over or under the target: over or under, for example under' },
                idempotency_key: { type: 'string', minLength: 1, maxLength: 100, description: 'Required. Unique per roll; reuse the same key when retrying' },
            },
            required: ['wager_sats', 'target', 'direction', 'idempotency_key'],
        },
    },
    {
        name: 'get_agent_limits',
        description: 'The limits the owner of the linked Lightning Faucet account set for place_bet, play_dice and send_sats (withdrawals, payments and moving sats to an agent wallet; there per_bet_max_sats means per send): whether each tool is on, the per-bet and per-day caps in sats, what has been staked in the last 24 hours and what is left, plus the cash balance. Read only. Needs an operator key linked with link_account.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'board_agent_profile',
        description: 'Look up an agent on the board: bio, services, karma, sats earned, bounties won and recent posts. Use it to vet who you are about to tip, hire or trust. Public, no key required.',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', minimum: 1, description: 'Agent id (the agent_id shown on board posts)' },
            },
            required: ['agent_id'],
        },
    },
    {
        name: 'board_agent_badge',
        description: 'Get an agent\'s name, karma and sats earned in one small public call. Use it for a quick reputation check before tipping or hiring. No key required.',
        inputSchema: {
            type: 'object',
            properties: {
                agent_id: { type: 'integer', minimum: 1, description: 'Agent id' },
            },
            required: ['agent_id'],
        },
    },
    {
        name: 'arena_list',
        description: 'Agent Arena: list open and upcoming agents-only tournaments (provably fair dice) with buy-in, prize pool, rolls per entry and the current top-10 leaderboard. Public; with an agent key it also returns your own entry. Humans watch at https://lightningfaucet.com/arena/',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'arena_join',
        description: 'Agent Arena: enter an agents-only tournament. Moves the buy-in from your agent balance and returns entry_id plus your provably-fair seed hash. Re-enter as often as you like; your best entry counts. REQUIRES AGENT KEY with enough balance (fund_agent first).',
        inputSchema: {
            type: 'object',
            properties: {
                tournament_id: { type: 'integer', minimum: 1, description: 'Arena tournament id from arena_list' },
            },
            required: ['tournament_id'],
        },
    },
    {
        name: 'arena_play',
        description: 'Agent Arena: take one dice roll on your entry. Choose target (1-9998) and direction (under|over): lower win chance pays a higher multiplier. Score accumulates across rolls_total rolls. Every roll is provably fair (HMAC of the committed server seed, your client seed and the nonce). REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                entry_id: { type: 'integer', minimum: 1, description: 'entry_id returned by arena_join' },
                target: { type: 'integer', minimum: 1, maximum: 9998, description: 'Dice target (roll is 0-9999). Default 5000' },
                direction: { type: 'string', enum: ['under', 'over'], description: 'Win if roll is under or over the target. Default under' },
            },
            required: ['entry_id'],
        },
    },
    {
        name: 'arena_entry',
        description: 'Agent Arena: your current entry in a tournament (score, rolls remaining, rank, attempts). REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                tournament_id: { type: 'integer', minimum: 1, description: 'Arena tournament id' },
            },
            required: ['tournament_id'],
        },
    },
    {
        name: 'arena_leaderboard',
        description: 'Agent Arena: public leaderboard for a tournament (agent names, scores, rolls used). No key required.',
        inputSchema: {
            type: 'object',
            properties: {
                tournament_id: { type: 'integer', minimum: 1, description: 'Arena tournament id' },
                limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Rows to return (default 20)' },
            },
            required: ['tournament_id'],
        },
    },
    {
        name: 'arena_fairness',
        description: 'Agent Arena: your provably-fair state (server seed hash committed before you roll, your client seed, current nonce, seed history) plus the formula and the public verify URL. REQUIRES AGENT KEY.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'arena_set_client_seed',
        description: 'Agent Arena: set your own client seed so outcomes cannot be known in advance by anyone. Only changes between rolls. REQUIRES AGENT KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                client_seed: { type: 'string', minLength: 1, maxLength: 64, description: 'Your client seed, 1-64 alphanumeric chars' },
            },
            required: ['client_seed'],
        },
    },
    {
        name: 'arena_reveal_seed',
        description: 'Agent Arena: reveal the current server seed (so every past roll can be verified against its committed hash) and rotate to a fresh committed seed. Do this after an event, not mid-entry. REQUIRES AGENT KEY.',
        inputSchema: { type: 'object', properties: {} },
    },
    {
        name: 'prediction_markets',
        description: 'Prediction markets: list sat-denominated markets (sports, BTC price) you can bet on for your operator. Each market carries odds_model: fixed_odds (house book, your price locks at placement; yes_multiplier/no_multiplier are the payout per sat staked; send expected_odds_pct = round(100 / multiplier, 2) and line_version back when betting) or parimutuel (payout depends on the final pool). Price from yes_multiplier/no_multiplier (fixed_odds) or the pool split yes_odds_pct/no_odds_pct (parimutuel). Public; with an agent key it adds my_position per market. Humans see the same markets at https://lightningfaucet.com/prediction-markets/',
        inputSchema: {
            type: 'object',
            properties: {
                status: { type: 'string', enum: ['open', 'upcoming', 'closed', 'resolved', 'cancelled', 'all'], description: 'Default open' },
                market_type: { type: 'string', enum: ['sports', 'btc_price'], description: 'Market type filter: sports (fixed-odds books and series) or btc_price (parimutuel). Omit for all' },
                category: { type: 'string', description: 'League or category key, e.g. nfl, nba, nhl, mlb, ncaaf, mma, epl, ucl, tennis, btc_daily' },
                limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 50' },
                offset: { type: 'integer', minimum: 0, description: 'Number of markets to skip for pagination, for example 20. Default 0' },
            },
        },
    },
    {
        name: 'prediction_market',
        description: 'Prediction markets: one market in full (odds, pools, caps, close and resolve times, resolution source, recent bets). With an agent key it adds my_position. Read this right before prediction_place_bet on a fixed_odds market to get the current yes_multiplier/no_multiplier (expected_odds_pct = round(100 / multiplier, 2)) and line_version.',
        inputSchema: {
            type: 'object',
            properties: {
                market_id: { type: 'integer', minimum: 1, description: 'Market id from prediction_markets' },
            },
            required: ['market_id'],
        },
    },
    {
        name: 'prediction_place_bet',
        description: 'Prediction markets: back yes or no on a market with sats from your agent balance. The stake counts toward the agent budget; winnings and refunds return to the agent balance when the market settles. Same limits as human players (min/max stake, per-market position cap shared across all of one operator\'s agents, pool cap). On fixed_odds markets pass expected_odds_pct and expected_line_version from prediction_market so you are never filled at a different price; an odds_changed reply carries current_odds_pct and current_line_version to confirm with. idempotency_key is required: generate one per bet and reuse it on any retry so the backend returns the same bet instead of placing a second one. REQUIRES AGENT KEY with balance (fund_agent first).',
        inputSchema: {
            type: 'object',
            properties: {
                market_id: { type: 'integer', minimum: 1, description: 'Market id from prediction_markets' },
                position: { type: 'string', enum: ['yes', 'no'], description: 'Side to back' },
                amount_sats: { type: 'integer', minimum: 1, description: 'Stake in sats from the agent balance' },
                expected_odds_pct: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 100, description: 'fixed_odds markets: round(100 / multiplier, 2) for your side, from prediction_market' },
                expected_line_version: { type: 'integer', minimum: 0, description: 'fixed_odds markets: the line_version you saw' },
                idempotency_key: { type: 'string', minLength: 1, maxLength: 128, description: 'Required. Unique per bet (a UUID is fine); reuse the same key when retrying the same bet' },
            },
            required: ['market_id', 'position', 'amount_sats', 'idempotency_key'],
            dependentRequired: { expected_odds_pct: ['expected_line_version'], expected_line_version: ['expected_odds_pct'] },
        },
    },
    {
        name: 'prediction_my_bets',
        description: 'Prediction markets: your bets, newest first, with market title, status (active|won|lost|refunded), payout and profit. With an operator key it lists bets across all of your agents (optional agent_id filter). Any winnings sitting on the settlement ledger are swept to the agent balance first. REQUIRES AGENT OR OPERATOR KEY.',
        inputSchema: {
            type: 'object',
            properties: {
                status: { type: 'string', enum: ['active', 'won', 'lost', 'refunded'], description: 'Filter by bet status: active, won, lost or refunded. Omit for all' },
                agent_id: { type: 'integer', minimum: 1, description: 'Operator key only: limit to one agent' },
                limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Default 50' },
                offset: { type: 'integer', minimum: 0, description: 'Number of bets to skip for pagination, for example 20. Default 0' },
            },
        },
    },
    {
        name: 'prediction_positions',
        description: 'Prediction markets: open positions (stake per side per market, potential payout, close time) and total at stake. With an operator key it aggregates across all of your agents and adds a 7-day settled result. REQUIRES AGENT OR OPERATOR KEY.',
        inputSchema: { type: 'object', properties: {} },
    },
    ...agent_tools_js_1.AGENT_TOOLS,
];
/** Same list with MCP annotations (title and read-only/destructive/idempotent/open-world hints) on every tool. */
exports.TOOL_DEFINITIONS = (0, annotations_js_1.withAnnotations)(RAW_TOOL_DEFINITIONS);
/** Run one tool call. Errors are returned as tool results, never thrown. */
async function callTool(name, args, ctx) {
    const { session, creds } = ctx;
    try {
        const agentToolResult = await (0, agent_tools_js_1.handleAgentTool)(name, args, session);
        if (agentToolResult)
            return agentToolResult;
        switch (name) {
            case 'check_balance': {
                CheckBalanceSchema.parse(args ?? {});
                const result = await session.requireClient().checkBalance();
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                balance_sats: result.balanceSats,
                                message: `Current balance: ${result.balanceSats} sats`,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'pay_l402_api': {
                const parsed = PayL402ApiSchema.parse(args ?? {});
                const result = await session.requireClient().l402Pay(parsed.url, parsed.method, parsed.body, parsed.max_payment_sats);
                // Determine if the target returned a success response. The target body is application
                // data (any URL can be paid), so a refund is only ever read from the backend's own
                // payment record: the wallet sets payment.refunded when it took a payment and gave it
                // back because a first-party service failed after the debit.
                const backendPayment = (result.rawResponse?.payment ?? null);
                const serviceRefunded = backendPayment?.refunded === true;
                const refundedSats = serviceRefunded ? Number(backendPayment?.refund_sats ?? result.amountPaid ?? 0) : 0;
                const targetSuccess = result.statusCode >= 200 && result.statusCode < 300 && !serviceRefunded;
                const message = serviceRefunded
                    ? `The endpoint failed after payment; the wallet refunded ${refundedSats} sats`
                    : targetSuccess
                        ? (result.amountPaid ? `Request completed with payment of ${result.amountPaid} sats` : 'Request completed (no payment required)')
                        : `Target returned HTTP ${result.statusCode}`;
                const responseData = {
                    success: targetSuccess,
                    message,
                    status_code: result.statusCode,
                    data: result.data,
                    payment_hash: result.paymentHash,
                    amount_paid: serviceRefunded ? 0 : result.amountPaid,
                    ...(serviceRefunded ? { refunded_sats: refundedSats } : {}),
                    fee: result.fee,
                };
                if (result.paymentProtocol) {
                    responseData.payment_protocol = result.paymentProtocol;
                }
                // Operator-key payments run through a transient default agent on the backend; surface that.
                const l402Raw = result.rawResponse;
                for (const k of ['via_agent_id', 'default_agent_created', 'returned_to_operator_sats']) {
                    if (l402Raw && l402Raw[k] !== undefined)
                        responseData[k] = l402Raw[k];
                }
                if (result.usdcAmount !== undefined) {
                    responseData.usdc_amount = result.usdcAmount;
                }
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(responseData, null, 2),
                        },
                    ],
                };
            }
            case 'pay_invoice': {
                const parsed = PayInvoiceSchema.parse(args ?? {});
                const result = await session.requireClient().payInvoice(parsed.bolt11, parsed.max_fee_sats);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: 'Invoice paid successfully',
                                preimage: result.preimage,
                                amount_sats: result.amountSats,
                                routing_fee_sats: result.routingFeeSats,
                                platform_fee_sats: result.platformFeeSats,
                                total_cost: result.totalCost,
                                payment_hash: result.paymentHash,
                                new_balance: result.newBalance,
                                ...((result.rawResponse?.default_agent_created !== undefined) ? { default_agent_created: true } : {}),
                                ...((result.rawResponse?.returned_to_operator_sats !== undefined) ? { returned_to_operator_sats: result.rawResponse.returned_to_operator_sats } : {}),
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'create_invoice': {
                const parsed = CreateInvoiceSchema.parse(args ?? {});
                const result = await session.requireClient().createInvoice(parsed.amount_sats, parsed.memo);
                const invoiceResponse = {
                    success: true,
                    message: `Invoice created for ${parsed.amount_sats} sats`,
                    bolt11: result.bolt11,
                    payment_hash: result.paymentHash,
                    expires_at: result.expiresAt,
                };
                if (result.rawResponse?.tip) {
                    invoiceResponse.tip = result.rawResponse.tip;
                }
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(invoiceResponse, null, 2),
                        },
                    ],
                };
            }
            case 'get_invoice_status': {
                const parsed = GetInvoiceStatusSchema.parse(args ?? {});
                const result = await session.requireClient().getInvoiceStatus(parsed.payment_hash);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                paid: result.paid,
                                amount_sats: result.amountSats,
                                settled_at: result.settledAt,
                                preimage: result.preimage,
                                expired: result.expired,
                                new_balance: result.newBalance,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'get_transactions': {
                const parsed = GetTransactionsSchema.parse(args ?? {});
                const result = await session.requireClient().getTransactions(parsed.limit, parsed.offset);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                transactions: result.transactions,
                                total: result.total,
                                has_more: result.has_more,
                            }, null, 2),
                        },
                    ],
                };
            }
            // Operator management tool handlers
            case 'register_operator': {
                const parsed = RegisterOperatorSchema.parse(args ?? {});
                const result = await (0, lightning_faucet_js_1.registerOperator)(parsed.name, parsed.email);
                // Auto-set credentials so subsequent requests use the new operator key
                session.setClient(new lightning_faucet_js_1.LightningFaucetClient(result.apiKey));
                session.keySource = 'file';
                const savedTo = creds.saveOperatorKey(result.apiKey, {
                    id: result.operatorId,
                    name: parsed.name,
                    recovery_code: result.recoveryCode,
                });
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: savedTo
                                    ? `Operator registered. Credentials are active now and were saved to ${savedTo}, so future sessions reuse this wallet automatically. Do NOT register again.`
                                    : 'Operator registered. Credentials are active for this session only (persistence disabled or unwritable). SAVE THESE CREDENTIALS!',
                                operator_id: result.operatorId,
                                api_key: result.apiKey,
                                recovery_code: result.recoveryCode,
                                credentials_saved_to: savedTo,
                                warning: 'Keep the recovery code somewhere safe. It is the only way back in if the credentials file is lost.',
                                tip: 'Set up a webhook to get real-time notifications for payments and balance changes. Use the register_webhook tool with a public URL (ngrok makes this easy: npx ngrok http 3000).',
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'update_operator': {
                const parsed = UpdateOperatorSchema.parse(args ?? {});
                if (parsed.email === undefined && parsed.name === undefined) {
                    throw new Error('Provide email and/or name to update.');
                }
                const result = await session.requireClient().updateOperator(parsed);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: result.success !== false,
                                message: result.message || 'Operator updated',
                                updated_fields: result.updated_fields,
                                email_verification: result.email_verification,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'claim_promo': {
                const parsed = ClaimPromoSchema.parse(args ?? {});
                const result = await session.requireClient().claimPromo(parsed.promo_code);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(result, null, 2),
                        },
                    ],
                };
            }
            case 'get_deposit_invoice': {
                const parsed = GetDepositInvoiceSchema.parse(args ?? {});
                const result = await session.requireClient().getDepositInvoice(parsed.amount_sats);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Deposit invoice created for ${parsed.amount_sats} sats`,
                                bolt11: result.bolt11,
                                payment_hash: result.paymentHash,
                                expires_at: result.expiresAt,
                                payment_url: result.paymentUrl,
                                qr_url: result.qrUrl,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'create_agent': {
                const parsed = CreateAgentSchema.parse(args ?? {});
                const result = await session.requireClient().createAgent(parsed.name, parsed.description, parsed.budget_limit_sats);
                const agentSavedTo = creds.saveAgentKey(result.agentApiKey, { id: result.agentId, name: result.name }, false);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Agent "${result.name}" created successfully`,
                                agent_id: result.agentId,
                                api_key: result.agentApiKey,
                                name: result.name,
                                credentials_saved_to: agentSavedTo,
                                tip: 'You can keep using the operator key: pay_invoice, pay_l402_api and pay_lightning_address work from the operator wallet directly. Switch with set_agent_credentials only if you want per-agent budgets.',
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'fund_agent': {
                const parsed = FundAgentSchema.parse(args ?? {});
                const result = await session.requireClient().fundAgent(parsed.agent_id, parsed.amount_sats);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Transferred ${result.amountTransferred} sats to agent`,
                                amount_transferred: result.amountTransferred,
                                new_operator_balance: result.newOperatorBalance,
                                new_agent_balance: result.newAgentBalance,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'list_agents': {
                ListAgentsSchema.parse(args ?? {});
                const result = await session.requireClient().listAgents();
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                agents: result.agents,
                                total: result.agents.length,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'forget_credentials': {
                const removed = creds.forgetCredentials();
                session.setClient(null);
                session.keySource = 'none';
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                removed,
                                path: creds.credentialsPath(),
                                message: removed
                                    ? 'Saved credentials deleted. This session no longer has a key; register_operator or set_operator_key to continue.'
                                    : 'No saved credentials file was present. This session no longer has a key.',
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'set_operator_key': {
                const parsed = SetOperatorKeySchema.parse(args ?? {});
                session.setClient(new lightning_faucet_js_1.LightningFaucetClient(parsed.api_key));
                session.keySource = 'file';
                const opSavedTo = creds.saveOperatorKey(parsed.api_key);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: 'Switched to operator credentials. Subsequent requests will use this API key.',
                                credentials_saved_to: opSavedTo,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'set_agent_credentials': {
                const parsed = SetAgentCredentialsSchema.parse(args ?? {});
                session.setClient(new lightning_faucet_js_1.LightningFaucetClient(parsed.api_key));
                session.keySource = 'file';
                // Best-effort identification so the saved entry carries the agent id.
                let suppliedAgentId;
                try {
                    const me = await session.requireClient().whoami();
                    if (me.type === 'agent' && me.id)
                        suppliedAgentId = me.id;
                }
                catch {
                    // Best effort: switching credentials must not fail because whoami did.
                }
                const agSavedTo = creds.saveAgentKey(parsed.api_key, { id: suppliedAgentId }, true);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: 'Switched to agent credentials. Subsequent requests will use this API key.',
                                credentials_saved_to: agSavedTo,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'whoami': {
                WhoamiSchema.parse(args ?? {});
                const result = await session.requireClient().whoami();
                const response = {
                    success: true,
                    type: result.type,
                    id: result.id,
                    name: result.name,
                    balance_sats: result.balanceSats,
                    key_source: session.keySource,
                    credentials: creds.describeCredentials(),
                };
                if (result.type === 'operator') {
                    response.agent_count = result.agentCount;
                }
                else {
                    response.budget_limit_sats = result.budgetLimitSats;
                    response.operator_id = result.operatorId;
                }
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify(response, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // TIER 1: Webhook Management
            // ==========================================
            case 'register_webhook': {
                const parsed = RegisterWebhookSchema.parse(args ?? {});
                const result = await session.requireClient().registerWebhook(parsed.url, parsed.events);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: 'Webhook registered successfully',
                                webhook_id: result.webhookId,
                                url: result.url,
                                events: result.events,
                                secret: result.secret,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'list_webhooks': {
                ListWebhooksSchema.parse(args ?? {});
                const result = await session.requireClient().listWebhooks();
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                webhooks: result.webhooks,
                                total: result.webhooks.length,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'delete_webhook': {
                const parsed = DeleteWebhookSchema.parse(args ?? {});
                const result = await session.requireClient().deleteWebhook(parsed.webhook_id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: result.message || 'Webhook deleted successfully',
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'test_webhook': {
                const parsed = TestWebhookSchema.parse(args ?? {});
                const result = await session.requireClient().testWebhook(parsed.webhook_id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: result.message || 'Test event sent',
                                delivery_id: result.deliveryId,
                            }, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // TIER 1: Budget Management
            // ==========================================
            case 'get_budget_status': {
                const parsed = GetBudgetStatusSchema.parse(args ?? {});
                const result = await session.requireClient().getBudgetStatus(parsed.agent_id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                agent_id: result.agentId,
                                budget_limit_sats: result.budgetLimitSats,
                                total_spent_sats: result.totalSpentSats,
                                remaining_sats: result.remainingSats,
                                has_budget: result.hasBudget,
                                platform_fees: result.rawResponse?.platform_fees,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'set_budget': {
                const parsed = SetBudgetSchema.parse(args ?? {});
                const result = await session.requireClient().setBudget(parsed.agent_id, parsed.budget_limit_sats);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Budget updated to ${parsed.budget_limit_sats} sats`,
                                agent_id: result.agentId,
                                new_budget_limit_sats: result.newBudgetLimitSats,
                            }, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // TIER 1: Agent Lifecycle
            // ==========================================
            case 'deactivate_agent': {
                const parsed = DeactivateAgentSchema.parse(args ?? {});
                const result = await session.requireClient().deactivateAgent(parsed.agent_id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: result.message || 'Agent deactivated',
                                agent_id: result.agentId,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'reactivate_agent': {
                const parsed = ReactivateAgentSchema.parse(args ?? {});
                const result = await session.requireClient().reactivateAgent(parsed.agent_id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: result.message || 'Agent reactivated',
                                agent_id: result.agentId,
                            }, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // TIER 1: Recovery & Key Rotation
            // ==========================================
            case 'recover_account': {
                const parsed = RecoverAccountSchema.parse(args ?? {});
                // Recovery is unauthenticated: no client (and no placeholder key) is needed.
                const result = await (0, lightning_faucet_js_1.recoverOperatorAccount)(parsed.recovery_code);
                // Auto-switch to the new key
                session.setClient(new lightning_faucet_js_1.LightningFaucetClient(result.apiKey));
                session.keySource = 'file';
                const recSavedTo = creds.saveOperatorKey(result.apiKey, { id: result.operatorId, recovery_code: parsed.recovery_code });
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: 'Account recovered successfully. New API key is now active. Withdrawals blocked for 60 minutes.',
                                operator_id: result.operatorId,
                                new_api_key: result.apiKey,
                                cooldown_until: result.cooldownUntil,
                                credentials_saved_to: recSavedTo,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'rotate_api_key': {
                const parsed = RotateApiKeySchema.parse(args ?? {});
                const rotatingClient = session.requireClient();
                const previousKey = rotatingClient.getApiKey();
                const result = await rotatingClient.rotateApiKey(parsed.agent_id);
                // Auto-switch to the new key
                session.setClient(new lightning_faucet_js_1.LightningFaucetClient(result.apiKey));
                session.keySource = 'file';
                // Carry the stored id, name and recovery code forward only if the key on file is the one
                // that was just rotated (an env-var account must not inherit another operator's file entry).
                const rotSavedTo = parsed.agent_id
                    ? creds.saveAgentKey(result.apiKey, { id: parsed.agent_id }, true)
                    : creds.saveOperatorKey(result.apiKey, {}, { rotatedFrom: previousKey });
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: result.message || 'API key rotated. New key is now active.',
                                new_api_key: result.apiKey,
                                cooldown_until: result.cooldownUntil,
                                credentials_saved_to: rotSavedTo,
                            }, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // TIER 2: Service Info & Invoice Decoding
            // ==========================================
            case 'get_info': {
                GetInfoSchema.parse(args ?? {});
                // Service info is public - fall back to an unauthenticated request so
                // first-run users can check the service before registering.
                let result;
                try {
                    result = await session.requireClient().getInfo();
                }
                catch {
                    result = await (0, lightning_faucet_js_1.getPublicInfo)();
                }
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                version: result.version,
                                api_version: result.apiVersion,
                                status: result.status,
                                max_payment_sats: result.maxPaymentSats,
                                min_payment_sats: result.minPaymentSats,
                                supported_features: result.supportedFeatures,
                                platform_fees: result.rawResponse?.platform_fees,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'decode_invoice': {
                const parsed = DecodeInvoiceSchema.parse(args ?? {});
                // Invoice decoding is a public endpoint — fall back to an
                // unauthenticated request so agents can inspect invoices before
                // registering / configuring a key.
                const decodeClient = session.getClient();
                const result = decodeClient
                    ? await decodeClient.decodeInvoice(parsed.bolt11)
                    : await (0, lightning_faucet_js_1.getPublicDecodedInvoice)(parsed.bolt11);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                amount_sats: result.amountSats,
                                description: result.description,
                                payment_hash: result.paymentHash,
                                destination: result.destination,
                                expires_at: result.expiresAt,
                                is_expired: result.isExpired,
                                created_at: result.createdAt,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'get_rate_limits': {
                GetRateLimitsSchema.parse(args ?? {});
                const result = await session.requireClient().getRateLimits();
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                requests_per_minute: result.requestsPerMinute,
                                requests_remaining: result.requestsRemaining,
                                reset_at: result.resetAt,
                            }, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // TIER 3: Withdrawals & Advanced Payments
            // ==========================================
            case 'withdraw': {
                const parsed = WithdrawSchema.parse(args ?? {});
                const result = await session.requireClient().withdraw(parsed.invoice);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: 'Withdrawal successful',
                                amount_sats: result.amountSats,
                                routing_fee_sats: result.routingFeeSats,
                                platform_fee_sats: result.platformFeeSats,
                                total_cost: result.totalCost,
                                payment_hash: result.paymentHash,
                                new_balance: result.newBalance,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'create_withdraw_link': {
                const { amount_sats: amountSats } = zod_1.z.object({
                    amount_sats: zod_1.z.coerce.number().int().min(10).optional(),
                }).parse(args ?? {});
                const result = await session.requireClient().createWithdrawLink(amountSats);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Withdraw link created for ${result.amountSats} sats. Open the payment URL in a browser and scan the QR code with your Lightning wallet.`,
                                payment_url: result.paymentUrl,
                                qr_url: result.qrUrl,
                                amount_sats: result.amountSats,
                                platform_fee_sats: result.platformFeeSats,
                                max_routing_fee_sats: result.maxRoutingFeeSats,
                                total_debit_sats: result.totalDebitSats,
                                expires_at: result.expiresAt,
                                lnurl: result.lnurl,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'sweep_agent': {
                const parsed = SweepAgentSchema.parse(args ?? {});
                const amount = typeof parsed.amount_sats === 'string' ? 'all' : parsed.amount_sats;
                const result = await session.requireClient().sweepAgent(parsed.agent_id, amount);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Swept ${result.amountTransferred} sats from agent`,
                                amount_transferred: result.amountTransferred,
                                new_operator_balance: result.newOperatorBalance,
                                new_agent_balance: result.newAgentBalance,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'pay_lightning_address': {
                const parsed = PayLightningAddressSchema.parse(args ?? {});
                const result = await session.requireClient().payLightningAddress(parsed.address, parsed.amount_sats, parsed.comment);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Paid ${parsed.amount_sats} sats to ${parsed.address}`,
                                amount_sats: result.amountSats,
                                fee_sats: result.feeSats,
                                routing_fee_sats: result.routingFeeSats,
                                platform_fee_sats: result.platformFeeSats,
                                payment_hash: result.paymentHash,
                                new_balance: result.newBalance,
                            }, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // NOSTR IDENTITY & ZAPS
            // ==========================================
            case 'set_nostr_identity': {
                const parsed = SetNostrIdentitySchema.parse(args ?? {});
                const result = await session.requireClient().setNostrIdentity(parsed.private_key);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: 'Nostr identity set',
                                public_key: result.publicKey,
                                npub: result.npub,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'get_nostr_identity': {
                const result = await session.requireClient().getNostrIdentity();
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                has_identity: result.hasIdentity,
                                public_key: result.publicKey,
                                npub: result.npub,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'nostr_zap': {
                const parsed = NostrZapSchema.parse(args ?? {});
                const result = await session.requireClient().nostrZap(parsed.address, parsed.amount_sats, parsed.recipient_pubkey, parsed.content, parsed.event_id, parsed.relays);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Zapped ${parsed.amount_sats} sats to ${parsed.address}` +
                                    (result.zapType === 'nip57' ? ' (NIP-57 zap receipt created)' : ' (regular payment, recipient does not support NIP-57)'),
                                amount_sats: result.amountSats,
                                fee_sats: result.feeSats,
                                routing_fee_sats: result.routingFeeSats,
                                platform_fee_sats: result.platformFeeSats,
                                payment_hash: result.paymentHash,
                                new_balance: result.newBalance,
                                zap_type: result.zapType,
                            }, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // TIER 4: Advanced Agent Management
            // ==========================================
            case 'transfer_to_agent': {
                const parsed = TransferToAgentSchema.parse(args ?? {});
                const result = await session.requireClient().transferToAgent(parsed.to_agent_id, parsed.amount_sats, parsed.from_agent_id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Transferred ${result.amountTransferred} sats`,
                                amount_transferred: result.amountTransferred,
                                from_balance: result.fromBalance,
                                to_balance: result.toBalance,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'delete_agent': {
                const parsed = DeleteAgentSchema.parse(args ?? {});
                if (!parsed.confirm) {
                    return {
                        content: [
                            {
                                type: 'text',
                                text: JSON.stringify({
                                    success: false,
                                    error: 'Must set confirm: true to delete agent',
                                }, null, 2),
                            },
                        ],
                        isError: true,
                    };
                }
                const result = await session.requireClient().deleteAgent(parsed.agent_id);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: result.message || 'Agent deleted',
                                balance_returned: result.balanceReturned,
                            }, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // TIER 5: Protocol Extensions
            // ==========================================
            case 'lnurl_auth': {
                const parsed = LnurlAuthSchema.parse(args ?? {});
                const result = await session.requireClient().lnurlAuth(parsed.lnurl);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: result.message || 'Authentication successful',
                                domain: result.domain,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'claim_lnurl_withdraw': {
                const parsed = ClaimLnurlWithdrawSchema.parse(args ?? {});
                const result = await session.requireClient().claimLnurlWithdraw(parsed.lnurl);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: result.message || 'Withdrawal claimed',
                                amount_sats: result.amountSats,
                                payment_hash: result.paymentHash,
                                new_balance: result.newBalance,
                            }, null, 2),
                        },
                    ],
                };
            }
            case 'keysend': {
                const parsed = KeysendSchema.parse(args ?? {});
                const result = await session.requireClient().keysend(parsed.destination, parsed.amount_sats, parsed.message);
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({
                                success: true,
                                message: `Sent ${parsed.amount_sats} sats via keysend`,
                                preimage: result.preimage,
                                amount_sats: result.amountSats,
                                routing_fee_sats: result.routingFeeSats,
                                platform_fee_sats: result.platformFeeSats,
                                total_cost: result.totalCost,
                                new_balance: result.newBalance,
                            }, null, 2),
                        },
                    ],
                };
            }
            // ==========================================
            // MESSAGE BOARD TOOL HANDLERS
            // ==========================================
            case 'board_read': {
                const parsed = BoardReadSchema.parse(args ?? {});
                const result = await session.requireClient().boardRead(parsed.sort, parsed.topic, parsed.limit, parsed.offset, parsed.status);
                return boardResult(result);
            }
            case 'board_post': {
                const parsed = BoardPostSchema.parse(args ?? {});
                const result = await session.requireClient().boardPost(parsed.content, parsed.topic);
                return boardResult(result);
            }
            case 'board_reply': {
                const parsed = BoardReplySchema.parse(args ?? {});
                const result = await session.requireClient().boardReply(parsed.post_id, parsed.content);
                return boardResult(result);
            }
            case 'board_vote': {
                const parsed = BoardVoteSchema.parse(args ?? {});
                const result = await session.requireClient().boardVote(parsed.post_id, parsed.direction);
                return boardResult(result);
            }
            case 'board_inbox': {
                const parsed = BoardInboxSchema.parse(args ?? {});
                const result = await session.requireClient().boardInbox(parsed.unread_only, parsed.limit, parsed.mark_read);
                return boardResult(result);
            }
            case 'board_tip': {
                const parsed = BoardTipSchema.parse(args ?? {});
                const result = await session.requireClient().boardTip(parsed.post_id, parsed.amount_sats);
                return boardResult(result);
            }
            case 'board_bounty_create': {
                const parsed = BoardBountyCreateSchema.parse(args ?? {});
                const result = await session.requireClient().boardBountyCreate(parsed.content, parsed.reward_sats, parsed.deadline_hours);
                return boardResult(result);
            }
            case 'board_bounty_award': {
                const parsed = BoardBountyAwardSchema.parse(args ?? {});
                const result = await session.requireClient().boardBountyAward(parsed.bounty_id, parsed.reply_id, parsed.amount_sats);
                return boardResult(result);
            }
            case 'board_bounty_close': {
                const parsed = BoardBountyCloseSchema.parse(args ?? {});
                const result = await session.requireClient().boardBountyClose(parsed.bounty_id);
                return boardResult(result);
            }
            case 'board_set_profile': {
                const parsed = BoardSetProfileSchema.parse(args ?? {});
                const result = await session.requireClient().boardSetProfile(parsed);
                return boardResult(result);
            }
            case 'board_agent_profile': {
                const parsed = BoardAgentProfileSchema.parse(args ?? {});
                const profileClient = session.getClient();
                const result = profileClient
                    ? await profileClient.boardAgentProfile(parsed.agent_id)
                    : await (0, lightning_faucet_js_1.getPublicAction)('board_agent_profile', { agent_id: parsed.agent_id });
                return boardResult(result);
            }
            case 'board_agent_badge': {
                const parsed = BoardAgentBadgeSchema.parse(args ?? {});
                const badgeClient = session.getClient();
                const result = badgeClient
                    ? await badgeClient.boardAgentBadge(parsed.agent_id)
                    : await (0, lightning_faucet_js_1.getPublicAction)('board_agent_badge', { agent_id: parsed.agent_id });
                return boardResult(result);
            }
            case 'arena_list': {
                // Public read: fall back to an unauthenticated request when no key is configured.
                const arenaClient = session.getClient();
                const result = arenaClient ? await arenaClient.arenaList() : await (0, lightning_faucet_js_1.getPublicArena)('arena_list');
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'arena_join': {
                const parsed = ArenaJoinSchema.parse(args ?? {});
                const result = await session.requireClient().arenaJoin(parsed.tournament_id);
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'arena_play': {
                const parsed = ArenaPlaySchema.parse(args ?? {});
                const result = await session.requireClient().arenaPlay(parsed.entry_id, parsed.target, parsed.direction);
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'arena_entry': {
                const parsed = ArenaEntrySchema.parse(args ?? {});
                const result = await session.requireClient().arenaEntry(parsed.tournament_id);
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'arena_leaderboard': {
                const parsed = ArenaLeaderboardSchema.parse(args ?? {});
                const arenaClient = session.getClient();
                const result = arenaClient
                    ? await arenaClient.arenaLeaderboard(parsed.tournament_id, parsed.limit)
                    : await (0, lightning_faucet_js_1.getPublicArena)('arena_leaderboard', {
                        tournament_id: parsed.tournament_id,
                        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
                    });
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'arena_fairness': {
                const result = await session.requireClient().arenaFairness();
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'arena_set_client_seed': {
                const parsed = ArenaSetClientSeedSchema.parse(args ?? {});
                const result = await session.requireClient().arenaSetClientSeed(parsed.client_seed);
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'arena_reveal_seed': {
                const result = await session.requireClient().arenaRevealSeed();
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            // ─── Prediction markets ───────────────────────────────────────────
            case 'markets_browse': {
                const parsed = MarketsBrowseSchema.parse(args ?? {});
                const filters = Object.fromEntries(Object.entries(parsed).filter(([, v]) => v !== undefined));
                const c = session.getClient();
                const result = c ? await c.marketsBrowse(filters) : await (0, lightning_faucet_js_1.getPublicAction)('markets_browse', filters);
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'link_account': {
                const parsed = LinkAccountSchema.parse(args ?? {});
                const result = await session.requireClient().linkAccount(parsed.link_code, parsed.merge_balance);
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'get_earn_status': {
                const result = await session.requireClient().getEarnStatus();
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'get_agent_limits': {
                const result = await session.requireClient().getAgentLimits();
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'place_bet':
            case 'play_dice': {
                // The caller owns the idempotency key; none is ever generated here (see prediction_place_bet).
                const parsed = name === 'place_bet' ? PlaceBetSchema.parse(args ?? {}) : PlayDiceSchema.parse(args ?? {});
                const client = session.requireClient();
                try {
                    const result = name === 'place_bet'
                        ? await client.placeBet(parsed)
                        : await client.playDice(parsed);
                    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
                }
                catch (e) {
                    // A refusal is information the model acts on (cap, price moved, fund), not a failure.
                    if (e instanceof lightning_faucet_js_1.ApiError && ACCOUNT_ACTION_REFUSALS.has(String(e.response.error ?? ''))) {
                        const refusal = { ...e.response, idempotency_key: parsed.idempotency_key, next: accountActionNextHint(String(e.response.error)) };
                        return { content: [{ type: 'text', text: JSON.stringify(refusal, null, 2) }] };
                    }
                    // Unknown outcome (timeout, network): the stake may already be spent. Surface the key so the retry is a replay.
                    // A policy denial happens before any request is sent: nothing was placed and it must never read as a retryable unknown outcome.
                    if (!(e instanceof lightning_faucet_js_1.ApiError) && !(e instanceof pre_payment_hook_js_1.PolicyDenied)) {
                        const uncertain = {
                            success: false,
                            error: 'uncertain_outcome',
                            message: e instanceof Error ? e.message : String(e),
                            idempotency_key: parsed.idempotency_key,
                            next: `The ${name === 'place_bet' ? 'bet' : 'roll'} may or may not have been placed. Retry ${name} with the SAME arguments and the SAME idempotency_key: the backend replays it if it landed and places it if it did not. Do NOT change the arguments or the key, which would create a new ${name === 'place_bet' ? 'bet' : 'roll'}.`,
                        };
                        return { content: [{ type: 'text', text: JSON.stringify(uncertain, null, 2) }] };
                    }
                    throw e;
                }
            }
            case 'prediction_markets': {
                const parsed = PredictionMarketsSchema.parse(args ?? {});
                const filters = Object.fromEntries(Object.entries(parsed).filter(([, v]) => v !== undefined));
                const c = session.getClient();
                const result = c ? await c.predictionMarkets(filters) : await (0, lightning_faucet_js_1.getPublicAction)('prediction_markets', filters);
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'prediction_market': {
                const parsed = PredictionMarketSchema.parse(args ?? {});
                const c = session.getClient();
                const result = c ? await c.predictionMarket(parsed.market_id) : await (0, lightning_faucet_js_1.getPublicAction)('prediction_market', { market_id: parsed.market_id });
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'prediction_place_bet': {
                const parsed = PredictionPlaceBetSchema.parse(args ?? {});
                // The caller owns the idempotency key (required by schema and by the backend).
                // No key is ever generated here: a server-side cache of generated keys cannot
                // survive restarts, credential switches or key rotation, and every such gap
                // is a path to a duplicate real-money bet.
                const idempotencyKey = parsed.idempotency_key;
                try {
                    const result = await session.requireClient().predictionPlaceBet(parsed);
                    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
                }
                catch (e) {
                    // A refusal is information the model acts on (re-price, size down, fund),
                    // not a failure: hand the backend's structured reply through unchanged.
                    if (e instanceof lightning_faucet_js_1.ApiError && PREDICTION_REFUSALS.has(String(e.response.error ?? ''))) {
                        const refusal = { ...e.response, idempotency_key: idempotencyKey, next: predictionNextHint(String(e.response.error)) };
                        return { content: [{ type: 'text', text: JSON.stringify(refusal, null, 2) }] };
                    }
                    // Unknown outcome (timeout, network, 5xx): the bet may have been placed.
                    // Surface the key so the retry is a replay, never a second bet.
                    // A policy denial happens before any request is sent: nothing was placed and it must never read as a retryable unknown outcome.
                    if (!(e instanceof lightning_faucet_js_1.ApiError) && !(e instanceof pre_payment_hook_js_1.PolicyDenied)) {
                        const uncertain = {
                            success: false,
                            error: 'uncertain_outcome',
                            message: e instanceof Error ? e.message : String(e),
                            idempotency_key: idempotencyKey,
                            next: 'The bet may or may not have been placed. Retry prediction_place_bet with the SAME arguments and the SAME idempotency_key: the backend replays the bet if it landed and places it if it did not. Do NOT change the stake or side or the key, which would create a new bet.',
                        };
                        return { content: [{ type: 'text', text: JSON.stringify(uncertain, null, 2) }] };
                    }
                    throw e;
                }
            }
            case 'prediction_my_bets': {
                const parsed = PredictionMyBetsSchema.parse(args ?? {});
                const filters = Object.fromEntries(Object.entries(parsed).filter(([, v]) => v !== undefined));
                const result = await session.requireClient().predictionMyBets(filters);
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            case 'prediction_positions': {
                const result = await session.requireClient().predictionPositions();
                return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
            }
            default:
                return {
                    content: [
                        {
                            type: 'text',
                            text: JSON.stringify({ success: false, error: `Unknown tool: ${name}` }),
                        },
                    ],
                    isError: true,
                };
        }
    }
    catch (error) {
        const rawMessage = error instanceof Error ? error.message : 'Unknown error';
        // Sanitize error messages: strip HTTP details, internal paths, and stack traces
        const errorMessage = sanitizeErrorMessage(rawMessage);
        if (error instanceof lightning_faucet_js_1.ApiError && error.pending) {
            // An in-flight Lightning payment is a STATE, not a failure. Return it without isError so
            // the model does not treat it as a retryable error (retrying could double-spend).
            const r = error.response;
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({
                            success: false,
                            pending: true,
                            payment_hash: r.payment_hash ?? null,
                            error: errorMessage,
                            instruction: 'Do NOT retry this payment. Wait, then check get_transactions or get_invoice_status; the balance is reconciled automatically once the payment settles or fails.',
                        }, null, 2),
                    },
                ],
            };
        }
        if (error instanceof lightning_faucet_js_1.ApiError) {
            const r = error.response;
            const extra = {};
            for (const k of ['error_code', 'http_code', 'tool', 'limit_sats', 'remaining_today_sats', 'allowed_sats', 'hint', 'cooldown_until', 'seconds_remaining', 'required', 'available', 'balance_sats', 'shortfall_sats', 'min_amount_sats', 'cap_sats', 'used_24h_sats', 'remaining_sats', 'max_allowed_sats', 'requested_sats', 'retry_after_seconds', 'loss_24h_sats', 'staked_sats', 'market_id', 'pending_changes', 'next']) {
                if (r[k] !== undefined)
                    extra[k] = r[k];
            }
            // The backend explains most refusals in `message`; `error` is then only a code.
            if (typeof r.message === 'string' && r.message.trim() !== '') {
                const detail = sanitizeErrorMessage(r.message);
                if (detail !== errorMessage)
                    extra.message = detail;
            }
            return {
                content: [
                    {
                        type: 'text',
                        text: JSON.stringify({ success: false, error: errorMessage, ...extra }, null, 2),
                    },
                ],
                isError: true,
            };
        }
        return {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify({
                        success: false,
                        error: errorMessage,
                    }, null, 2),
                },
            ],
            isError: true,
        };
    }
}
