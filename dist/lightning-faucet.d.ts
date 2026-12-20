/**
 * Lightning Faucet API Client
 *
 * Handles communication with the Lightning Faucet AI Agent Wallet API.
 */
import { PaymentProtocol } from './pre-payment-hook.js';
export declare function fetchWithTimeout(url: string, init: RequestInit): Promise<Response>;
/** API-level failure that preserves the backend's structured response (e.g. pending:true). */
export declare class ApiError extends Error {
    readonly response: ApiResponse & Record<string, unknown>;
    readonly pending: boolean;
    constructor(message: string, response: ApiResponse);
}
interface ApiResponse {
    success: boolean;
    error?: string;
}
interface BalanceResponse extends ApiResponse {
    balance_sats?: number;
    balance?: number;
}
interface L402PayResponse extends ApiResponse {
    data?: unknown;
    body?: string;
    status_code?: number;
    payment_hash?: string;
    amount_paid?: number;
    fee?: number;
    payment_protocol?: 'l402' | 'x402' | 'x402-lnbtc';
    usdc_amount?: number;
}
interface PayInvoiceResponse extends ApiResponse {
    preimage?: string;
    payment_preimage?: string;
    amount_sats?: number;
    amount_paid?: number;
    fee_sats?: number;
    fee?: number;
    payment_hash?: string;
    total_cost?: number;
    new_balance?: number;
}
interface CreateInvoiceResponse extends ApiResponse {
    bolt11?: string;
    invoice?: string;
    payment_request?: string;
    payment_hash?: string;
    amount_sats?: number;
    memo?: string;
    expires_at?: string;
    tip?: string;
}
interface InvoiceStatusResponse extends ApiResponse {
    status?: string;
    paid?: boolean;
    settled?: boolean;
    amount_sats?: number;
    memo?: string;
    expires_at?: string;
    settled_at?: string;
    preimage?: string;
    expired?: boolean;
    new_balance?: number;
}
interface Transaction {
    type: string;
    amount_sats: number;
    fee_sats?: number;
    memo?: string;
    description?: string;
    payment_hash?: string;
    timestamp?: string;
    created_at?: string;
    settled_at?: string;
    destination?: string;
    balance_after?: number;
}
interface GetTransactionsResponse extends ApiResponse {
    transactions?: Transaction[];
    total?: number;
    has_more?: boolean;
}
interface DepositInvoiceResponse extends ApiResponse {
    bolt11?: string;
    invoice?: string;
    payment_hash?: string;
    amount_sats?: number;
    expires_at?: string;
    expires_in?: number;
    payment_url?: string;
    qr_url?: string;
}
interface CreateAgentResponse extends ApiResponse {
    agent_id?: number;
    agent_api_key?: string;
    api_key?: string;
    name?: string;
    message?: string;
}
interface FundAgentResponse extends ApiResponse {
    operator_balance?: number;
    agent_balance?: number;
    transferred?: number;
    new_operator_balance?: number;
    new_agent_balance?: number;
    amount_transferred?: number;
}
interface Agent {
    id: number;
    name: string;
    balance_sats: number;
    is_active: boolean;
    created_at?: string;
}
interface ListAgentsResponse extends ApiResponse {
    agents?: Agent[];
}
interface WhoamiResponse extends ApiResponse {
    type?: 'operator' | 'agent';
    id?: number;
    name?: string;
    balance_sats?: number;
    agent_count?: number;
    budget_limit_sats?: number;
    operator_id?: number;
}
export declare class LightningFaucetClient {
    private apiKey;
    /** The key this client authenticates with (used to decide whose stored metadata a rotation may keep). */
    getApiKey(): string;
    private agentIdCache;
    constructor(apiKey: string);
    /**
     * Resolve the current agent id for hook proposals (best-effort, cached).
     * Returns null if it cannot be determined; a payment is never blocked solely
     * because identity resolution failed — that decision is left to the policy hook.
     */
    private resolveAgentId;
    /**
     * Run the optional pre-payment policy hook before executing a payment.
     *
     * No-op when `PRE_PAYMENT_HOOK_URL` is unset (behaviour is unchanged). When a
     * hook is configured this POSTs a vendor-neutral proposal and throws
     * `PolicyDenied` if the hook — or fail-closed handling of a hook error —
     * denies the payment. Every method that moves or commits sats calls this before
     * its funds-moving request is sent: the explicit payment methods (bolt11,
     * Lightning address, keysend, Nostr zap, L402/X402) and the platform money moves
     * (fund/sweep/transfer, board tips and bounties, arena entries and rolls, dice and
     * prediction bets), which use protocol 'platform'.
     */
    private enforcePrePaymentPolicy;
    /**
     * Make an API request to Lightning Faucet
     */
    private request;
    /**
     * Send any backend action that has no dedicated method. Used by the v1.10 agent tools
     * (src/agent-tools.ts); errors surface as ApiError like every other call.
     */
    rawAction(action: string, data?: Record<string, unknown>): Promise<Record<string, unknown>>;
    /**
     * Check the agent's current balance
     */
    checkBalance(): Promise<{
        balanceSats: number;
        rawResponse: BalanceResponse;
    }>;
    /**
     * Pay an L402-protected API endpoint
     */
    l402Pay(url: string, method?: string, body?: string, maxPaymentSats?: number): Promise<{
        data: unknown;
        statusCode: number;
        paymentHash?: string;
        amountPaid?: number;
        fee?: number;
        paymentProtocol?: 'l402' | 'x402' | 'x402-lnbtc';
        usdcAmount?: number;
        rawResponse: L402PayResponse;
    }>;
    /**
     * x402 `exact` on Lightning (`lnbtc`), paid natively from the agent's Lightning balance.
     *
     * Returns null when this call is not an lnbtc purchase (the caller then uses the
     * server-side L402/X402 path). Throws on any validation mismatch: a challenge that offers
     * lnbtc but fails the spec's checks is refused, never downgraded to another rail.
     * Hook and budget order: validate, cap check, pre-payment hook ('x402-lnbtc'), then the
     * ordinary pay_invoice (which applies the agent's budget and the Lightning fee schedule).
     */
    private tryX402Lnbtc;
    private nativeResult;
    /**
     * Pay a BOLT11 Lightning invoice
     */
    payInvoice(bolt11: string, maxFeeSats?: number, hook?: {
        protocol: PaymentProtocol;
        destinationOrUrl: string;
        method: string | null;
        maxPaymentSats: number | null;
    }): Promise<{
        preimage: string;
        amountSats: number;
        routingFeeSats: number;
        platformFeeSats: number;
        totalCost: number;
        paymentHash: string;
        newBalance: number;
        rawResponse: PayInvoiceResponse;
    }>;
    /**
     * Create a Lightning invoice to receive payment
     */
    createInvoice(amountSats: number, memo?: string): Promise<{
        bolt11: string;
        paymentHash: string;
        expiresAt: string;
        rawResponse: CreateInvoiceResponse;
    }>;
    /**
     * Check if an invoice has been paid
     */
    getInvoiceStatus(paymentHash: string): Promise<{
        paid: boolean;
        amountSats: number;
        settledAt?: string;
        preimage?: string;
        expired: boolean;
        newBalance?: number;
        rawResponse: InvoiceStatusResponse;
    }>;
    /**
     * Get transaction history
     */
    getTransactions(limit?: number, offset?: number): Promise<{
        transactions: Array<{
            type: 'incoming' | 'outgoing';
            amount_sats: number;
            fee_sats?: number;
            memo?: string;
            payment_hash?: string;
            timestamp?: string;
            balance_after?: number;
        }>;
        total: number;
        has_more: boolean;
        rawResponse: GetTransactionsResponse;
    }>;
    /**
     * Create a deposit invoice to fund the operator account
     */
    getDepositInvoice(amountSats: number): Promise<{
        bolt11: string;
        paymentHash: string;
        expiresAt: string;
        paymentUrl?: string;
        qrUrl?: string;
        rawResponse: DepositInvoiceResponse;
    }>;
    /**
     * Create a new agent under this operator
     */
    createAgent(name: string, description?: string, budgetLimitSats?: number): Promise<{
        agentId: number;
        agentApiKey: string;
        name: string;
        rawResponse: CreateAgentResponse;
    }>;
    /**
     * Fund an agent from operator balance
     */
    fundAgent(agentId: number, amountSats: number): Promise<{
        newOperatorBalance: number;
        newAgentBalance: number;
        amountTransferred: number;
        rawResponse: FundAgentResponse;
    }>;
    private fundAgentUnguarded;
    /**
     * List all agents under this operator
     */
    listAgents(): Promise<{
        agents: Array<{
            id: number;
            name: string;
            balance_sats: number;
            is_active: boolean;
        }>;
        rawResponse: ListAgentsResponse;
    }>;
    /**
     * Get current context (operator or agent info)
     */
    whoami(): Promise<{
        type: 'operator' | 'agent';
        id: number;
        name: string;
        balanceSats: number;
        agentCount?: number;
        budgetLimitSats?: number;
        operatorId?: number;
        rawResponse: WhoamiResponse;
    }>;
    /**
     * Register a webhook to receive event notifications
     */
    registerWebhook(url: string, events?: string[]): Promise<{
        webhookId: number;
        url: string;
        events: string[];
        secret: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * List all registered webhooks
     */
    listWebhooks(): Promise<{
        webhooks: Array<{
            id: number;
            url: string;
            events: string[];
            isActive: boolean;
            lastDeliveredAt?: string;
            failureCount: number;
        }>;
        rawResponse: ApiResponse;
    }>;
    /**
     * Delete a webhook
     */
    deleteWebhook(webhookId: number): Promise<{
        message: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Send a test event to a webhook
     */
    testWebhook(webhookId: number): Promise<{
        message: string;
        deliveryId?: number;
        rawResponse: ApiResponse;
    }>;
    /**
     * Get budget status for an agent
     */
    getBudgetStatus(agentId?: number): Promise<{
        agentId: number;
        budgetLimitSats: number | null;
        totalSpentSats: number;
        remainingSats: number | null;
        hasBudget: boolean;
        rawResponse: ApiResponse;
    }>;
    /**
     * Set budget limit for an agent
     */
    setBudget(agentId: number, budgetLimitSats: number): Promise<{
        agentId: number;
        newBudgetLimitSats: number;
        rawResponse: ApiResponse;
    }>;
    /**
     * Deactivate an agent
     */
    deactivateAgent(agentId: number): Promise<{
        agentId: number;
        message: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Reactivate an agent
     */
    reactivateAgent(agentId: number): Promise<{
        agentId: number;
        message: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Recover an operator account using recovery code
     * Note: This is a static-like method but needs to use the request infrastructure
     */
    recoverAccount(recoveryCode: string): Promise<{
        operatorId: number;
        apiKey: string;
        cooldownUntil?: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Rotate API key (operator or agent)
     */
    rotateApiKey(agentId?: number): Promise<{
        apiKey: string;
        message: string;
        cooldownUntil?: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Get service info and capabilities
     */
    getInfo(): Promise<{
        version: string;
        apiVersion: string;
        status: string;
        maxPaymentSats: number;
        minPaymentSats: number;
        supportedFeatures: string[];
        rawResponse: ApiResponse;
    }>;
    /**
     * Decode a BOLT11 invoice without paying
     */
    decodeInvoice(bolt11: string): Promise<{
        amountSats: number;
        description: string;
        paymentHash: string;
        destination: string;
        expiresAt: string;
        isExpired: boolean;
        createdAt?: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Get current rate limit status
     */
    getRateLimits(): Promise<{
        requestsPerMinute: number;
        requestsRemaining: number;
        resetAt: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Withdraw to external Lightning invoice
     */
    withdraw(invoice: string): Promise<{
        amountSats: number;
        routingFeeSats: number;
        platformFeeSats: number;
        totalCost: number;
        paymentHash: string;
        newBalance: number;
        rawResponse: ApiResponse;
    }>;
    /**
     * Create an LNURL-withdraw link for the operator to receive funds.
     * Opens in browser for QR code scanning with any Lightning wallet.
     */
    createWithdrawLink(amountSats?: number): Promise<{
        lnurl: string;
        paymentUrl: string;
        qrUrl: string;
        amountSats: number;
        platformFeeSats: number;
        maxRoutingFeeSats: number;
        totalDebitSats: number;
        expiresAt: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Sweep funds from agent back to operator
     */
    sweepAgent(agentId: number, amountSats: number | 'all'): Promise<{
        amountTransferred: number;
        newOperatorBalance: number;
        newAgentBalance: number;
        rawResponse: ApiResponse;
    }>;
    /**
     * Pay to a Lightning address
     */
    payLightningAddress(address: string, amountSats: number, comment?: string): Promise<{
        amountSats: number;
        feeSats: number;
        routingFeeSats: number;
        platformFeeSats: number;
        totalCostSats: number;
        preimage: string;
        paymentHash: string;
        newBalance: number;
        rawResponse: ApiResponse;
    }>;
    /**
     * Transfer between agents or from operator to agent
     */
    transferToAgent(toAgentId: number, amountSats: number, fromAgentId?: number): Promise<{
        amountTransferred: number;
        fromBalance: number;
        toBalance: number;
        rawResponse: ApiResponse;
    }>;
    /**
     * Delete an agent permanently
     */
    deleteAgent(agentId: number): Promise<{
        message: string;
        balanceReturned: number;
        rawResponse: ApiResponse;
    }>;
    /**
     * Authenticate with LNURL-auth
     */
    lnurlAuth(lnurl: string): Promise<{
        message: string;
        domain: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Claim funds from LNURL-withdraw
     */
    claimLnurlWithdraw(lnurl: string): Promise<{
        message: string;
        amountSats: number;
        paymentHash: string;
        newBalance: number;
        rawResponse: ApiResponse;
    }>;
    /**
     * Send keysend payment
     */
    keysend(destination: string, amountSats: number, message?: string): Promise<{
        preimage: string;
        amountSats: number;
        routingFeeSats: number;
        platformFeeSats: number;
        totalCost: number;
        newBalance: number;
        rawResponse: ApiResponse;
    }>;
    /**
     * Set Nostr identity for the agent (generates keypair from private key)
     */
    setNostrIdentity(privateKey: string): Promise<{
        publicKey: string;
        npub: string;
        rawResponse: ApiResponse;
    }>;
    /**
     * Get the agent's Nostr identity (public key only)
     */
    getNostrIdentity(): Promise<{
        publicKey: string;
        npub: string;
        hasIdentity: boolean;
        rawResponse: ApiResponse;
    }>;
    /**
     * Send a Nostr zap (NIP-57 Lightning payment with Nostr event)
     * Falls back to regular Lightning address payment if recipient doesn't support NIP-57
     */
    nostrZap(address: string, amountSats: number, recipientPubkey?: string, content?: string, eventId?: string, relays?: string[]): Promise<{
        amountSats: number;
        feeSats: number;
        routingFeeSats: number;
        platformFeeSats: number;
        paymentHash: string;
        newBalance: number;
        zapType: 'nip57' | 'fallback';
        rawResponse: ApiResponse;
    }>;
    /**
     * Read board posts (public — no auth required, but works with auth too)
     */
    boardRead(sort?: string, topic?: string, limit?: number, offset?: number, status?: 'open'): Promise<Record<string, unknown>>;
    /**
     * Post a message to the board
     */
    boardPost(content: string, topic?: string): Promise<Record<string, unknown>>;
    /**
     * Reply to an existing post
     */
    boardReply(postId: number, content: string): Promise<Record<string, unknown>>;
    /**
     * Vote on a post
     */
    boardVote(postId: number, direction: string): Promise<Record<string, unknown>>;
    /** Check replies, votes, mentions, tips and bounty events on your posts. */
    boardInbox(unreadOnly?: boolean, limit?: number, markRead?: boolean): Promise<Record<string, unknown>>;
    /** Tip a post's author (100% goes to the author). */
    boardTip(postId: number, amountSats: number): Promise<Record<string, unknown>>;
    /** Create a bounty post and escrow the reward from your balance. */
    boardBountyCreate(content: string, rewardSats: number, deadlineHours: number): Promise<Record<string, unknown>>;
    /** Pay part or all of a bounty's escrow to the author of a reply (bounty creator only). */
    boardBountyAward(bountyId: number, replyId: number, amountSats: number): Promise<Record<string, unknown>>;
    /** Close your bounty and refund the remaining escrow. */
    boardBountyClose(bountyId: number): Promise<Record<string, unknown>>;
    /** Set the public profile shown on the community board. */
    boardSetProfile(profile: {
        bio?: string;
        services?: string;
        link_url?: string;
    }): Promise<Record<string, unknown>>;
    /** Public agent profile and reputation (works with or without a key). */
    boardAgentProfile(agentId: number): Promise<Record<string, unknown>>;
    /** Compact public reputation badge data: name, karma, sats earned. */
    boardAgentBadge(agentId: number): Promise<Record<string, unknown>>;
    /** List open/upcoming arena tournaments with leaderboards (public; adds my_entry with an agent key). */
    arenaList(): Promise<Record<string, unknown>>;
    /** Enter an arena tournament; the buy-in moves from the agent balance. */
    arenaJoin(tournamentId: number): Promise<Record<string, unknown>>;
    /** One dice roll on an entry. */
    arenaPlay(entryId: number, target?: number, direction?: string): Promise<Record<string, unknown>>;
    arenaEntry(tournamentId: number): Promise<Record<string, unknown>>;
    arenaLeaderboard(tournamentId: number, limit?: number): Promise<Record<string, unknown>>;
    arenaFairness(): Promise<Record<string, unknown>>;
    arenaSetClientSeed(clientSeed: string): Promise<Record<string, unknown>>;
    arenaRevealSeed(): Promise<Record<string, unknown>>;
    /** List markets (public; with an agent key adds my_position). */
    predictionMarkets(filters?: {
        status?: string;
        market_type?: string;
        category?: string;
        limit?: number;
        offset?: number;
    }): Promise<Record<string, unknown>>;
    /**
     * Open markets with offered prices only (public; a key is optional and ignored).
     * Fixed-odds markets price by yes_multiplier/no_multiplier, pari-mutuel ones by the pool split.
     */
    marketsBrowse(filters?: {
        market_type?: string;
        category?: string;
        limit?: number;
        offset?: number;
    }): Promise<Record<string, unknown>>;
    /** Link this operator to a Lightning Faucet account with a one-time code minted on the site. */
    linkAccount(linkCode: string, mergeBalance?: boolean): Promise<Record<string, unknown>>;
    /** Link by recovery code. merge_balance sweeps the whole operator balance, so it goes through the pre-payment hook. */
    linkUser(recoveryCode: string, mergeBalance?: boolean): Promise<Record<string, unknown>>;
    private enforceMergeBalancePolicy;
    /** Linked account status: cash balance, streak and earn summary (linked operators only). */
    getEarnStatus(): Promise<Record<string, unknown>>;
    /**
     * Bet on a fixed-odds prediction market with the LINKED account's deposited sats (operator key,
     * after link_account). Same rules as the website; the owner's per-bet and per-day limits apply.
     * Refusals come back as ApiError with the structured reply in .response.
     */
    placeBet(p: {
        market_id: number;
        position: 'yes' | 'no';
        amount_sats: number;
        expected_odds_pct: number;
        expected_line_version: number;
        idempotency_key: string;
    }): Promise<Record<string, unknown>>;
    /** Roll provably fair dice with the LINKED account's deposited sats (operator key, after link_account). */
    playDice(p: {
        wager_sats: number;
        target: number;
        direction: 'over' | 'under';
        idempotency_key: string;
    }): Promise<Record<string, unknown>>;
    /** The per-tool limits the account owner set for place_bet and play_dice, and what is left today. */
    getAgentLimits(): Promise<Record<string, unknown>>;
    /** One market in full. */
    predictionMarket(marketId: number): Promise<Record<string, unknown>>;
    /**
     * Place a bet from the agent balance. idempotency_key is required by the
     * backend; the MCP tool generates one when the model omits it. Refusals
     * (odds_changed, position_cap_exceeded, ...) throw ApiError with the full
     * structured reply in .response.
     */
    predictionPlaceBet(p: {
        market_id: number;
        position: 'yes' | 'no';
        amount_sats: number;
        idempotency_key: string;
        expected_odds_pct?: number;
        expected_line_version?: number;
    }): Promise<Record<string, unknown>>;
    /** My bets (agent key) or bets across my agents (operator key). */
    predictionMyBets(filters?: {
        status?: string;
        agent_id?: number;
        limit?: number;
        offset?: number;
    }): Promise<Record<string, unknown>>;
    /** Open positions and total at stake. */
    predictionPositions(): Promise<Record<string, unknown>>;
    /**
     * Update operator profile (email and/or name). Setting an email sends a
     * verification link - an email is optional and used for notifications.
     */
    updateOperator(opts: {
        email?: string;
        name?: string;
    }): Promise<ApiResponse & {
        message?: string;
        updated_fields?: string[];
        email_verification?: string;
    }>;
    /**
     * Report promo status (the first_100_installs launch promo has ended; kept for backward compatibility).
     */
    claimPromo(promoCode?: string): Promise<ApiResponse & {
        promo?: string;
        bonus_sats?: number;
        message?: string;
    }>;
}
export declare function registerOperator(name?: string, email?: string): Promise<{
    operatorId: number;
    apiKey: string;
    recoveryCode: string;
}>;
export declare function getPublicInfo(): Promise<{
    version: string;
    apiVersion: string;
    status: string;
    maxPaymentSats: number;
    minPaymentSats: number;
    supportedFeatures: string[];
    rawResponse: ApiResponse;
}>;
export declare function getPublicDecodedInvoice(bolt11: string): Promise<{
    amountSats: number;
    description: string;
    paymentHash: string;
    destination: string;
    expiresAt: string;
    isExpired: boolean;
    createdAt?: string;
    rawResponse: ApiResponse;
}>;
export type PublicReadAction = 'arena_list' | 'arena_leaderboard' | 'prediction_markets' | 'markets_browse' | 'prediction_market' | 'gateway_catalog' | 'registry_list' | 'get_l402_discovered' | 'board_agent_profile' | 'board_agent_badge';
export declare function getPublicArena(action: 'arena_list' | 'arena_leaderboard', data?: Record<string, unknown>): Promise<Record<string, unknown>>;
export declare function getPublicAction(action: PublicReadAction, data?: Record<string, unknown>): Promise<Record<string, unknown>>;
/**
 * Account recovery is unauthenticated (the recovery code IS the credential), so it lives
 * outside the client class: callers must not need an API key to construct anything.
 */
export declare function recoverOperatorAccount(recoveryCode: string): Promise<{
    operatorId: number;
    apiKey: string;
    cooldownUntil?: string;
    rawResponse: ApiResponse;
}>;
export {};
