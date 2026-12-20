/**
 * Lightning Faucet API Client
 *
 * Handles communication with the Lightning Faucet AI Agent Wallet API.
 */

import {
  PaymentProtocol,
  PrePaymentProposal,
  getPrePaymentHookConfig,
  runPrePaymentHook,
} from './pre-payment-hook.js';
import { bolt11AmountSats } from './bolt11.js';

import { randomUUID } from 'node:crypto';
import {
  LNBTC_MAINNET,
  LnbtcError,
  checkPreimage,
  encodePaymentPayload,
  isSelectableLnbtc,
  validateLnbtcRequirement,
  type LnbtcRequirement,
} from './x402-lnbtc.js';

const API_BASE_URL = process.env.LIGHTNING_WALLET_API_URL || 'https://lightningfaucet.com/ai-agents/api';

/**
 * Request timeout. The lightningfaucet.com proxy caps the backend at 30s, so 45s is long
 * enough for a slow Lightning payment to report back (including pending:true) while still
 * guaranteeing the MCP tool call never hangs forever on a dead connection.
 */
const REQUEST_TIMEOUT_MS = Number(process.env.LIGHTNING_WALLET_TIMEOUT_MS) || 45_000;

async function runWithTimeout<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await run(controller.signal);
  } catch (err: unknown) {
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new Error(`Request timed out after ${Math.round(REQUEST_TIMEOUT_MS / 1000)}s. If this was a payment, check get_transactions before retrying: it may still be in flight.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  return runWithTimeout((signal) => fetch(url, { ...init, signal }));
}

/** Like fetchWithTimeout, but the timeout also covers reading the body (a seller may stall mid-stream). */
async function fetchTextWithTimeout(url: string, init: RequestInit): Promise<{ response: Response; text: string }> {
  return runWithTimeout(async (signal) => {
    const response = await fetch(url, { ...init, signal });
    return { response, text: await response.text() };
  });
}

const PRE_DISPATCH_CODES = new Set(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_INVALID_URL', 'ERR_OUTBOUND_BLOCKED']);

/** True when re-sending cannot duplicate a side effect: idempotent method, or the failure provably preceded dispatch. */
function isSafeToReplay(method: string, err: unknown): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return true;
  const e = err as { code?: string; cause?: { code?: string } };
  return PRE_DISPATCH_CODES.has(e?.cause?.code ?? e?.code ?? '');
}

/** API-level failure that preserves the backend's structured response (e.g. pending:true). */
export class ApiError extends Error {
  readonly response: ApiResponse & Record<string, unknown>;
  readonly pending: boolean;
  constructor(message: string, response: ApiResponse) {
    super(message);
    this.name = 'ApiError';
    this.response = response as ApiResponse & Record<string, unknown>;
    this.pending = (response as { pending?: unknown }).pending === true;
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return '[unserializable]';
  }
}

// Response interfaces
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

// Operator management interfaces
interface RegisterResponse extends ApiResponse {
  operator_id?: number;
  api_key?: string;
  recovery_code?: string;
  message?: string;
}

interface DepositInvoiceResponse extends ApiResponse {
  bolt11?: string;
  invoice?: string;
  payment_hash?: string;
  amount_sats?: number;
  expires_at?: string;
  expires_in?: number;  // Backend returns seconds until expiry
  payment_url?: string;
  qr_url?: string;
}

interface CreateAgentResponse extends ApiResponse {
  agent_id?: number;
  agent_api_key?: string;
  api_key?: string;  // Backend returns this field name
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
  agent_count?: number;  // For operators
  budget_limit_sats?: number;  // For agents
  operator_id?: number;  // For agents
}

export class LightningFaucetClient {
  private apiKey: string;

  /** The key this client authenticates with (used to decide whose stored metadata a rotation may keep). */
  getApiKey(): string {
    return this.apiKey;
  }
  private agentIdCache: number | null | undefined;

  constructor(apiKey: string) {
    if (!apiKey) {
      throw new Error('API key is required');
    }
    this.apiKey = apiKey;
  }

  /**
   * Resolve the current agent id for hook proposals (best-effort, cached).
   * Returns null if it cannot be determined; a payment is never blocked solely
   * because identity resolution failed — that decision is left to the policy hook.
   */
  private async resolveAgentId(): Promise<number | null> {
    if (this.agentIdCache !== undefined) {
      return this.agentIdCache;
    }
    try {
      const who = await this.whoami();
      // Only an agent key has an agent id; an operator id must not be passed off as one.
      this.agentIdCache = who.type === 'agent' ? (who.id || null) : null;
    } catch {
      this.agentIdCache = null;
    }
    return this.agentIdCache;
  }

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
  private async enforcePrePaymentPolicy(params: {
    protocol: PaymentProtocol;
    destinationOrUrl: string;
    amountSats: number | null;
    maxPaymentSats: number | null;
    method?: string | null;
  }): Promise<void> {
    const config = getPrePaymentHookConfig();
    if (!config) {
      return;
    }

    const agentId = await this.resolveAgentId();
    const proposal: PrePaymentProposal = {
      proposal_id: randomUUID(),
      agent_id: agentId,
      protocol: params.protocol,
      destination_or_url: params.destinationOrUrl,
      amount_sats: params.amountSats,
      max_payment_sats: params.maxPaymentSats,
      method: params.method ?? null,
      ts: new Date().toISOString(),
    };

    const { attestation } = await runPrePaymentHook(proposal, config);
    if (attestation !== undefined) {
      // Opaque to this client — logged on stderr to avoid corrupting MCP stdio.
      console.error(`[pre-payment-hook] payment allowed with attestation: ${safeStringify(attestation)}`);
    }
  }

  /**
   * Make an API request to Lightning Faucet
   */
  private async request<T extends ApiResponse>(
    action: string,
    data: Record<string, unknown> = {}
  ): Promise<T> {
    const payload = {
      action,
      api_key: this.apiKey,
      ...data,
    };

    const response = await fetchWithTimeout(API_BASE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      // Don't include statusText in error — it may expose server internals
      throw new Error(`Request failed (HTTP ${response.status})`);
    }

    const result = await response.json() as T;

    if (!result.success) {
      // Keep the structured response: payment paths return pending:true when an HTLC is
      // still in flight, and callers must NOT retry those.
      throw new ApiError(result.error || 'Unknown API error', result);
    }

    return result;
  }

  /**
   * Send any backend action that has no dedicated method. Used by the v1.10 agent tools
   * (src/agent-tools.ts); errors surface as ApiError like every other call.
   */
  async rawAction(action: string, data: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>(action, data);
  }

  /**
   * Check the agent's current balance
   */
  async checkBalance(): Promise<{
    balanceSats: number;
    rawResponse: BalanceResponse;
  }> {
    const result = await this.request<BalanceResponse>('get_balance');
    return {
      balanceSats: result.balance_sats || result.balance || 0,
      rawResponse: result,
    };
  }

  /**
   * Pay an L402-protected API endpoint
   */
  async l402Pay(
    url: string,
    method: string = 'GET',
    body?: string,
    maxPaymentSats: number = 1000
  ): Promise<{
    data: unknown;
    statusCode: number;
    paymentHash?: string;
    amountPaid?: number;
    fee?: number;
    paymentProtocol?: 'l402' | 'x402' | 'x402-lnbtc';
    usdcAmount?: number;
    rawResponse: L402PayResponse;
  }> {
    // x402 `exact` on Lightning (lnbtc) is detected and paid here, natively, because the
    // invoice must be checked against the request this client actually sends. Anything else
    // (L402, USDC x402, internal endpoints) continues server-side below.
    const native = await this.tryX402Lnbtc(url, method.toUpperCase(), body, maxPaymentSats);
    if (native) {
      return native;
    }
    // L402 vs X402 is auto-detected server-side; the actual amount is set by the
    // challenge, so only the agent-authorised ceiling is known at hook time.
    await this.enforcePrePaymentPolicy({
      protocol: 'l402',
      destinationOrUrl: url,
      amountSats: null,
      maxPaymentSats,
      method: method.toUpperCase(),
    });

    const requestData: Record<string, unknown> = {
      url,
      method: method.toUpperCase(),
      max_payment_sats: maxPaymentSats,
    };

    if (body) {
      requestData.body = body;
    }

    const result = await this.request<L402PayResponse>('l402_pay', requestData);

    let responseData: unknown;
    if (result.body) {
      try {
        responseData = JSON.parse(result.body);
      } catch {
        responseData = result.body;
      }
    } else {
      responseData = result.data;
    }

    return {
      data: responseData,
      statusCode: result.status_code || 200,
      paymentHash: result.payment_hash,
      amountPaid: result.amount_paid,
      fee: result.fee,
      paymentProtocol: result.payment_protocol,
      usdcAmount: result.usdc_amount,
      rawResponse: result,
    };
  }

  /**
   * x402 `exact` on Lightning (`lnbtc`), paid natively from the agent's Lightning balance.
   *
   * Returns null when this call is not an lnbtc purchase (the caller then uses the
   * server-side L402/X402 path). Throws on any validation mismatch: a challenge that offers
   * lnbtc but fails the spec's checks is refused, never downgraded to another rail.
   * Hook and budget order: validate, cap check, pre-payment hook ('x402-lnbtc'), then the
   * ordinary pay_invoice (which applies the agent's budget and the Lightning fee schedule).
   */
  private async tryX402Lnbtc(
    url: string,
    method: string,
    body: string | undefined,
    maxPaymentSats: number
  ): Promise<Awaited<ReturnType<LightningFaucetClient['l402Pay']>> | null> {
    if (process.env.LIGHTNING_WALLET_X402_LNBTC === '0') return null;
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return null;
    }
    // First-party endpoints are handled (and sometimes rewritten) by the backend itself.
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || /(^|\.)lightningfaucet\.com$/i.test(target.hostname)) {
      return null;
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    const send = (extra?: Record<string, string>) =>
      fetchTextWithTimeout(url, {
        method,
        headers: { ...headers, ...extra },
        body: body || undefined,
        redirect: 'manual',
      });
    let probe: Response;
    let probeText: string;
    try {
      ({ response: probe, text: probeText } = await send());
    } catch (err) {
      // Unreachable from here (or blocked, as on the hosted server): the backend will try,
      // but only when replaying cannot execute a side effect twice.
      if (isSafeToReplay(method, err)) return null;
      throw new Error(`The probe to ${target.origin} failed after it may have been sent (${err instanceof Error ? err.message : 'network error'}). Not retrying automatically because ${method} may not be idempotent; nothing was paid.`);
    }
    if (probe.status >= 300 && probe.status < 400) {
      // A redirect proves the request was dispatched. Only idempotent methods may be replayed
      // by the backend; otherwise return the redirect as the result.
      if (['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) return null;
      return this.nativeResult(probe.status, probeText);
    }
    if (probe.status !== 402) {
      // Not paywalled: this is the resource. Returning it avoids repeating a side-effecting call.
      return this.nativeResult(probe.status, probeText);
    }
    // A Lightning L402 challenge is paid by the backend as before.
    if (/\b(L402|LSAT)\b/i.test(probe.headers.get('www-authenticate') || '')) return null;
    const required = parsePaymentRequired(probe.headers.get('payment-required'), probeText);
    if (!required || required.x402Version !== 2 || !Array.isArray(required.accepts)) return null;
    const offers = (required.accepts as LnbtcRequirement[]).filter((r) => isSelectableLnbtc(r, [LNBTC_MAINNET]));
    if (offers.length === 0) return null;

    const request = { method, url, headers, body };
    let accepted: LnbtcRequirement | null = null;
    let validated: ReturnType<typeof validateLnbtcRequirement> | null = null;
    let firstError: LnbtcError | null = null;
    for (const offer of offers) {
      try {
        validated = validateLnbtcRequirement(offer, {
          request,
          resourceUrl: (required.resource as { url?: unknown } | undefined)?.url,
        });
        accepted = offer;
        break;
      } catch (err) {
        if (!(err instanceof LnbtcError)) throw err;
        firstError ??= err;
      }
    }
    if (!accepted || !validated) {
      throw new Error(`Refused the Lightning x402 invoice, nothing was paid (${firstError?.reason ?? 'invalid_exact_lnbtc_invoice_decode_failed'}). The seller's invoice does not match this request.`);
    }
    if (validated.amountSats === null) {
      throw new Error('Refused the Lightning x402 invoice, nothing was paid: the amount is not a whole number of sats.');
    }
    if (validated.amountSats > maxPaymentSats) {
      throw new Error(`Refused: this API asks ${validated.amountSats} sats, above max_payment_sats (${maxPaymentSats}). Nothing was paid.`);
    }

    let paid: Awaited<ReturnType<LightningFaucetClient['payInvoice']>>;
    try {
      paid = await this.payInvoice(validated.invoice, undefined, {
        protocol: 'x402-lnbtc',
        destinationOrUrl: url,
        method,
        maxPaymentSats,
      });
    } catch (err) {
      if (err instanceof ApiError && err.pending) {
        throw new Error('exact_lnbtc_payment_in_flight: the Lightning payment is still in flight. Do not pay again; check get_transactions, then retry this call.');
      }
      throw err;
    }
    let preimage: string;
    try {
      preimage = checkPreimage((paid.preimage || '').toLowerCase(), validated.paymentHash);
      if (paid.paymentHash && paid.paymentHash.toLowerCase() !== validated.paymentHash) {
        throw new LnbtcError('invalid_exact_lnbtc_payer_payment_hash_mismatch');
      }
    } catch (err) {
      const reason = err instanceof LnbtcError ? err.reason : 'invalid_exact_lnbtc_payer_preimage_required';
      throw new Error(`The Lightning payment went out but the wallet did not return a valid preimage (${reason}); payment hash ${validated.paymentHash}. Check get_transactions before retrying.`);
    }

    const signature = encodePaymentPayload(required.resource, accepted, preimage);
    let paidResponse: Response | null = null;
    let text = '';
    let lastError: unknown;
    for (let attempt = 0; attempt < 2 && !paidResponse; attempt++) {
      try {
        ({ response: paidResponse, text } = await send({ 'PAYMENT-SIGNATURE': signature }));
      } catch (err) {
        lastError = err;
        if (!isSafeToReplay(method, err)) break;
      }
    }
    if (!paidResponse) {
      throw new Error(`The Lightning payment succeeded (payment hash ${validated.paymentHash}, ${validated.amountSats} sats) but the paid retry could not reach the API: ${lastError instanceof Error ? lastError.message : 'network error'}`);
    }
    const result = this.nativeResult(paidResponse.status, text);
    const platformFee = paid.platformFeeSats || 0;
    const routingFee = paid.routingFeeSats || 0;
    return {
      ...result,
      paymentHash: validated.paymentHash,
      amountPaid: validated.amountSats,
      fee: platformFee + routingFee,
      paymentProtocol: 'x402-lnbtc',
      rawResponse: { ...result.rawResponse, payment_hash: validated.paymentHash, amount_paid: validated.amountSats, payment_protocol: 'x402-lnbtc' },
    };
  }

  private nativeResult(status: number, text: string): Awaited<ReturnType<LightningFaucetClient['l402Pay']>> {
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* plain text body */
    }
    return {
      data,
      statusCode: status,
      rawResponse: { success: true, status_code: status, body: text },
    };
  }

  /**
   * Pay a BOLT11 Lightning invoice
   */
  async payInvoice(
    bolt11: string,
    maxFeeSats?: number,
    hook?: { protocol: PaymentProtocol; destinationOrUrl: string; method: string | null; maxPaymentSats: number | null }
  ): Promise<{
    preimage: string;
    amountSats: number;
    routingFeeSats: number;
    platformFeeSats: number;
    totalCost: number;
    paymentHash: string;
    newBalance: number;
    rawResponse: PayInvoiceResponse;
  }> {
    // Decode the amount from the invoice locally (no extra API call) so the hook
    // receives the exact amount; null only if the invoice is amountless/unparseable.
    await this.enforcePrePaymentPolicy({
      protocol: hook?.protocol ?? 'bolt11',
      destinationOrUrl: hook?.destinationOrUrl ?? bolt11,
      amountSats: bolt11AmountSats(bolt11),
      maxPaymentSats: hook?.maxPaymentSats ?? null,
      method: hook?.method ?? null,
    });

    const data: Record<string, unknown> = {
      invoice: bolt11,
    };

    if (maxFeeSats !== undefined) {
      data.max_fee_sats = maxFeeSats;
    }

    const result = await this.request<PayInvoiceResponse>('pay_invoice', data);

    const amountSats = result.amount_sats || result.amount_paid || 0;
    const routingFeeSats = (result as any).routing_fee_sats || 0;
    const platformFeeSats = (result as any).platform_fee_sats || 0;

    return {
      preimage: result.preimage || result.payment_preimage || '',
      amountSats,
      routingFeeSats,
      platformFeeSats,
      totalCost: (result as any).total_cost || (amountSats + routingFeeSats + platformFeeSats),
      paymentHash: result.payment_hash || '',
      newBalance: result.new_balance || 0,
      rawResponse: result,
    };
  }

  /**
   * Create a Lightning invoice to receive payment
   */
  async createInvoice(
    amountSats: number,
    memo?: string
  ): Promise<{
    bolt11: string;
    paymentHash: string;
    expiresAt: string;
    rawResponse: CreateInvoiceResponse;
  }> {
    const data: Record<string, unknown> = {
      amount_sats: amountSats,
    };

    if (memo) {
      data.memo = memo;
    }

    const result = await this.request<CreateInvoiceResponse>('create_invoice', data);

    const bolt11 = result.bolt11 || result.invoice || result.payment_request;
    if (!bolt11) {
      throw new Error('No invoice returned from API');
    }

    return {
      bolt11,
      paymentHash: result.payment_hash || '',
      expiresAt: result.expires_at || '',
      rawResponse: result,
    };
  }

  /**
   * Check if an invoice has been paid
   */
  async getInvoiceStatus(paymentHash: string): Promise<{
    paid: boolean;
    amountSats: number;
    settledAt?: string;
    preimage?: string;
    expired: boolean;
    newBalance?: number;
    rawResponse: InvoiceStatusResponse;
  }> {
    const result = await this.request<InvoiceStatusResponse>('get_invoice_status', {
      payment_hash: paymentHash,
    });

    const paid = result.paid || result.settled || result.status === 'settled';

    return {
      paid,
      amountSats: result.amount_sats || 0,
      settledAt: result.settled_at,
      preimage: result.preimage,
      expired: result.expired || false,
      newBalance: result.new_balance,
      rawResponse: result,
    };
  }

  /**
   * Get transaction history
   */
  async getTransactions(
    limit: number = 50,
    offset: number = 0
  ): Promise<{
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
  }> {
    const result = await this.request<GetTransactionsResponse>('get_transactions', {
      limit,
      offset,
    });

    const transactions = (result.transactions || []).map(tx => ({
      type: (tx.type === 'deposit' || tx.type === 'incoming' || tx.amount_sats > 0
        ? 'incoming' : 'outgoing') as 'incoming' | 'outgoing',
      amount_sats: Math.abs(tx.amount_sats),
      fee_sats: tx.fee_sats,
      memo: tx.memo || tx.description,
      payment_hash: tx.payment_hash,
      timestamp: tx.timestamp || tx.created_at || tx.settled_at,
      balance_after: tx.balance_after,
    }));

    return {
      transactions,
      total: result.total || transactions.length,
      has_more: result.has_more || false,
      rawResponse: result,
    };
  }

  // ==========================================
  // OPERATOR MANAGEMENT METHODS
  // ==========================================

  /**
   * Create a deposit invoice to fund the operator account
   */
  async getDepositInvoice(amountSats: number): Promise<{
    bolt11: string;
    paymentHash: string;
    expiresAt: string;
    paymentUrl?: string;
    qrUrl?: string;
    rawResponse: DepositInvoiceResponse;
  }> {
    const result = await this.request<DepositInvoiceResponse>('create_deposit', {
      amount_sats: amountSats,
    });

    const bolt11 = result.bolt11 || result.invoice;
    if (!bolt11) {
      throw new Error('No invoice returned from API');
    }

    // Compute expires_at from expires_in if not provided
    let expiresAt = result.expires_at || '';
    if (!expiresAt && result.expires_in) {
      const expiryDate = new Date(Date.now() + result.expires_in * 1000);
      expiresAt = expiryDate.toISOString();
    }

    return {
      bolt11,
      paymentHash: result.payment_hash || '',
      expiresAt,
      paymentUrl: result.payment_url,
      qrUrl: result.qr_url,
      rawResponse: result,
    };
  }

  /**
   * Create a new agent under this operator
   */
  async createAgent(
    name: string,
    description?: string,
    budgetLimitSats?: number
  ): Promise<{
    agentId: number;
    agentApiKey: string;
    name: string;
    rawResponse: CreateAgentResponse;
  }> {
    const data: Record<string, unknown> = { name };
    if (description) data.description = description;
    if (budgetLimitSats !== undefined) data.budget_limit_sats = budgetLimitSats;

    const result = await this.request<CreateAgentResponse>('create_agent', data);

    const apiKey = result.agent_api_key || result.api_key;
    if (!apiKey) {
      throw new Error('No agent API key returned');
    }

    return {
      agentId: result.agent_id || 0,
      agentApiKey: apiKey,
      name: result.name || name,
      rawResponse: result,
    };
  }

  /**
   * Fund an agent from operator balance
   */
  async fundAgent(
    agentId: number,
    amountSats: number
  ): Promise<{
    newOperatorBalance: number;
    newAgentBalance: number;
    amountTransferred: number;
    rawResponse: FundAgentResponse;
  }> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `fund_agent:agent:${agentId}`,
      amountSats: amountSats,
      maxPaymentSats: amountSats,
      method: 'fund_agent',
    });

    return this.fundAgentUnguarded(agentId, amountSats);
  }

  private async fundAgentUnguarded(
    agentId: number,
    amountSats: number
  ): Promise<{
    newOperatorBalance: number;
    newAgentBalance: number;
    amountTransferred: number;
    rawResponse: FundAgentResponse;
  }> {
    const result = await this.request<FundAgentResponse>('fund_agent', {
      agent_id: agentId,
      amount_sats: amountSats,
    });

    return {
      newOperatorBalance: result.operator_balance || result.new_operator_balance || 0,
      newAgentBalance: result.agent_balance || result.new_agent_balance || 0,
      amountTransferred: result.transferred || result.amount_transferred || amountSats,
      rawResponse: result,
    };
  }

  /**
   * List all agents under this operator
   */
  async listAgents(): Promise<{
    agents: Array<{
      id: number;
      name: string;
      balance_sats: number;
      is_active: boolean;
    }>;
    rawResponse: ListAgentsResponse;
  }> {
    const result = await this.request<ListAgentsResponse>('list_agents');

    const agents = (result.agents || []).map(agent => ({
      id: agent.id,
      name: agent.name,
      balance_sats: agent.balance_sats,
      is_active: agent.is_active,
    }));

    return {
      agents,
      rawResponse: result,
    };
  }

  /**
   * Get current context (operator or agent info)
   */
  async whoami(): Promise<{
    type: 'operator' | 'agent';
    id: number;
    name: string;
    balanceSats: number;
    agentCount?: number;  // For operators
    budgetLimitSats?: number;  // For agents
    operatorId?: number;  // For agents
    rawResponse: WhoamiResponse;
  }> {
    const result = await this.request<WhoamiResponse>('whoami');
    if (result.type !== 'operator' && result.type !== 'agent') {
      throw new Error('whoami returned no identity type');
    }

    return {
      type: result.type,
      id: result.id || 0,
      name: result.name || 'Unknown',
      balanceSats: result.balance_sats || 0,
      agentCount: result.agent_count,
      budgetLimitSats: result.budget_limit_sats,
      operatorId: result.operator_id,
      rawResponse: result,
    };
  }

  // ==========================================
  // TIER 1: Webhook Management
  // ==========================================

  /**
   * Register a webhook to receive event notifications
   */
  async registerWebhook(
    url: string,
    events: string[] = ['invoice_paid']
  ): Promise<{
    webhookId: number;
    url: string;
    events: string[];
    secret: string;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      webhook_id?: number;
      url?: string;
      events?: string[];
      secret?: string;
    }>('register_webhook', { url, events });

    return {
      webhookId: result.webhook_id || 0,
      url: result.url || url,
      events: result.events || events,
      secret: result.secret || '',
      rawResponse: result,
    };
  }

  /**
   * List all registered webhooks
   */
  async listWebhooks(): Promise<{
    webhooks: Array<{
      id: number;
      url: string;
      events: string[];
      isActive: boolean;
      lastDeliveredAt?: string;
      failureCount: number;
    }>;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      webhooks?: Array<{
        id: number;
        url: string;
        events: string | string[];
        is_active: boolean;
        last_delivered_at?: string;
        failure_count: number;
      }>;
    }>('list_webhooks');

    const webhooks = (result.webhooks || []).map(w => {
      let events: string[];
      if (Array.isArray(w.events)) {
        events = w.events;
      } else {
        try {
          events = JSON.parse(w.events || '[]');
        } catch {
          // Handle malformed JSON gracefully
          events = [];
        }
      }
      return {
        id: w.id,
        url: w.url,
        events,
        isActive: w.is_active,
        lastDeliveredAt: w.last_delivered_at,
        failureCount: w.failure_count,
      };
    });

    return { webhooks, rawResponse: result };
  }

  /**
   * Delete a webhook
   */
  async deleteWebhook(webhookId: number): Promise<{
    message: string;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & { message?: string }>('delete_webhook', {
      webhook_id: webhookId,
    });
    return {
      message: result.message || 'Webhook deleted',
      rawResponse: result,
    };
  }

  /**
   * Send a test event to a webhook
   */
  async testWebhook(webhookId: number): Promise<{
    message: string;
    deliveryId?: number;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      message?: string;
      delivery_id?: number;
    }>('test_webhook', { webhook_id: webhookId });

    return {
      message: result.message || 'Test event queued',
      deliveryId: result.delivery_id,
      rawResponse: result,
    };
  }

  // ==========================================
  // TIER 1: Budget Management
  // ==========================================

  /**
   * Get budget status for an agent
   */
  async getBudgetStatus(agentId?: number): Promise<{
    agentId: number;
    budgetLimitSats: number | null;
    totalSpentSats: number;
    remainingSats: number | null;
    hasBudget: boolean;
    rawResponse: ApiResponse;
  }> {
    const data: Record<string, unknown> = {};
    if (agentId) data.agent_id = agentId;

    const result = await this.request<ApiResponse & {
      agent_id?: number;
      budget_limit_sats?: number | null;
      total_spent?: number;
      total_spent_sats?: number;
      remaining_sats?: number | null;
      has_budget?: boolean;
    }>('get_budget_status', data);

    const budgetLimit = result.budget_limit_sats ?? null;
    const totalSpent = result.total_spent_sats || result.total_spent || 0;

    return {
      agentId: result.agent_id || agentId || 0,
      budgetLimitSats: budgetLimit,
      totalSpentSats: totalSpent,
      remainingSats: budgetLimit !== null ? budgetLimit - totalSpent : null,
      hasBudget: budgetLimit !== null,
      rawResponse: result,
    };
  }

  /**
   * Set budget limit for an agent
   */
  async setBudget(agentId: number, budgetLimitSats: number): Promise<{
    agentId: number;
    newBudgetLimitSats: number;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      agent_id?: number;
      budget_limit_sats?: number;
    }>('set_budget', {
      agent_id: agentId,
      budget_limit_sats: budgetLimitSats, // backend: 0 = unlimited
    });

    return {
      agentId: result.agent_id || agentId,
      newBudgetLimitSats: budgetLimitSats,
      rawResponse: result,
    };
  }

  // ==========================================
  // TIER 1: Agent Lifecycle
  // ==========================================

  /**
   * Deactivate an agent
   */
  async deactivateAgent(agentId: number): Promise<{
    agentId: number;
    message: string;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & { message?: string }>('update_agent', {
      agent_id: agentId,
      updates: { is_active: false },
    });

    return {
      agentId,
      message: result.message || 'Agent deactivated',
      rawResponse: result,
    };
  }

  /**
   * Reactivate an agent
   */
  async reactivateAgent(agentId: number): Promise<{
    agentId: number;
    message: string;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & { message?: string }>('update_agent', {
      agent_id: agentId,
      updates: { is_active: true },
    });

    return {
      agentId,
      message: result.message || 'Agent reactivated',
      rawResponse: result,
    };
  }

  // ==========================================
  // TIER 1: Recovery & Key Rotation
  // ==========================================

  /**
   * Recover an operator account using recovery code
   * Note: This is a static-like method but needs to use the request infrastructure
   */
  async recoverAccount(recoveryCode: string): Promise<{
    operatorId: number;
    apiKey: string;
    cooldownUntil?: string;
    rawResponse: ApiResponse;
  }> {
    return recoverOperatorAccount(recoveryCode);
  }

  /**
   * Rotate API key (operator or agent)
   */
  async rotateApiKey(agentId?: number): Promise<{
    apiKey: string;
    message: string;
    cooldownUntil?: string;
    rawResponse: ApiResponse;
  }> {
    const action = agentId ? 'regenerate_agent_key' : 'regenerate_operator_key';
    const data: Record<string, unknown> = {};
    if (agentId) data.agent_id = agentId;

    const result = await this.request<ApiResponse & {
      api_key?: string;
      new_api_key?: string;
      message?: string;
      cooldown_until?: string;
    }>(action, data);

    return {
      apiKey: result.api_key || result.new_api_key || '',
      message: result.message || 'API key rotated',
      cooldownUntil: result.cooldown_until,
      rawResponse: result,
    };
  }

  // ==========================================
  // TIER 2: Service Info & Invoice Decoding
  // ==========================================

  /**
   * Get service info and capabilities
   */
  async getInfo(): Promise<{
    version: string;
    apiVersion: string;
    status: string;
    maxPaymentSats: number;
    minPaymentSats: number;
    supportedFeatures: string[];
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      version?: string;
      api_version?: string;
      status?: string;
      max_payment_sats?: number;
      min_payment_sats?: number;
      supported_features?: string[];
    }>('get_info');

    return {
      version: result.version || '2.0.0',
      apiVersion: result.api_version || '1.0',
      status: result.status || 'operational',
      maxPaymentSats: result.max_payment_sats || 1000000,
      minPaymentSats: result.min_payment_sats || 1,
      supportedFeatures: result.supported_features || ['l402', 'webhooks', 'lightning_address'],
      rawResponse: result,
    };
  }

  /**
   * Decode a BOLT11 invoice without paying
   */
  async decodeInvoice(bolt11: string): Promise<{
    amountSats: number;
    description: string;
    paymentHash: string;
    destination: string;
    expiresAt: string;
    isExpired: boolean;
    createdAt?: string;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      amount_sats?: number;
      num_satoshis?: string;
      description?: string;
      payment_hash?: string;
      destination?: string;
      timestamp?: string;
      expiry?: string;
      expires_at?: string;
      is_expired?: boolean;
    }>('decode_invoice', { invoice: bolt11 });

    const amountSats = result.amount_sats || parseInt(result.num_satoshis || '0', 10);
    const timestamp = result.timestamp ? parseInt(result.timestamp, 10) : 0;
    const expiry = result.expiry ? parseInt(result.expiry, 10) : 3600;
    const expiresAt = result.expires_at || new Date((timestamp + expiry) * 1000).toISOString();
    const isExpired = result.is_expired ?? (timestamp + expiry < Date.now() / 1000);

    return {
      amountSats,
      description: result.description || '',
      paymentHash: result.payment_hash || '',
      destination: result.destination || '',
      expiresAt,
      isExpired,
      createdAt: timestamp ? new Date(timestamp * 1000).toISOString() : undefined,
      rawResponse: result,
    };
  }

  /**
   * Get current rate limit status
   */
  async getRateLimits(): Promise<{
    requestsPerMinute: number;
    requestsRemaining: number;
    resetAt: string;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      requests_per_minute?: number;
      rate_limit_per_minute?: number;
      requests_remaining?: number;
      reset_at?: string;
    }>('get_rate_limits');

    return {
      requestsPerMinute: result.requests_per_minute || result.rate_limit_per_minute || 60,
      requestsRemaining: result.requests_remaining || 60,
      resetAt: result.reset_at || new Date(Date.now() + 60000).toISOString(),
      rawResponse: result,
    };
  }

  // ==========================================
  // TIER 3: Withdrawals & Advanced Payments
  // ==========================================

  /**
   * Withdraw to external Lightning invoice
   */
  async withdraw(invoice: string): Promise<{
    amountSats: number;
    routingFeeSats: number;
    platformFeeSats: number;
    totalCost: number;
    paymentHash: string;
    newBalance: number;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      amount_sats?: number;
      routing_fee_sats?: number;
      platform_fee_sats?: number;
      total_cost?: number;
      payment_hash?: string;
      new_balance?: number;
    }>('withdraw', { invoice });

    const amountSats = result.amount_sats || 0;
    const routingFeeSats = result.routing_fee_sats || 0;
    const platformFeeSats = result.platform_fee_sats || 0;

    return {
      amountSats,
      routingFeeSats,
      platformFeeSats,
      totalCost: result.total_cost || (amountSats + routingFeeSats + platformFeeSats),
      paymentHash: result.payment_hash || '',
      newBalance: result.new_balance || 0,
      rawResponse: result,
    };
  }

  /**
   * Create an LNURL-withdraw link for the operator to receive funds.
   * Opens in browser for QR code scanning with any Lightning wallet.
   */
  async createWithdrawLink(amountSats?: number): Promise<{
    lnurl: string;
    paymentUrl: string;
    qrUrl: string;
    amountSats: number;
    platformFeeSats: number;
    maxRoutingFeeSats: number;
    totalDebitSats: number;
    expiresAt: string;
    rawResponse: ApiResponse;
  }> {
    const params: Record<string, unknown> = {};
    if (amountSats !== undefined) {
      params.amount_sats = amountSats;
    }

    const result = await this.request<ApiResponse & {
      lnurl?: string;
      payment_url?: string;
      qr_url?: string;
      amount_sats?: number;
      platform_fee_sats?: number;
      max_routing_fee_sats?: number;
      total_debit_sats?: number;
      expires_at?: string;
    }>('create_withdraw_link', params);

    return {
      lnurl: result.lnurl || '',
      paymentUrl: result.payment_url || '',
      qrUrl: result.qr_url || '',
      amountSats: result.amount_sats || 0,
      platformFeeSats: result.platform_fee_sats || 0,
      maxRoutingFeeSats: result.max_routing_fee_sats || 0,
      totalDebitSats: result.total_debit_sats || 0,
      expiresAt: result.expires_at || '',
      rawResponse: result,
    };
  }

  /**
   * Sweep funds from agent back to operator
   */
  async sweepAgent(agentId: number, amountSats: number | 'all'): Promise<{
    amountTransferred: number;
    newOperatorBalance: number;
    newAgentBalance: number;
    rawResponse: ApiResponse;
  }> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `sweep_agent:agent:${agentId}`,
      amountSats: amountSats === 'all' ? null : amountSats,
      maxPaymentSats: amountSats === 'all' ? null : amountSats,
      method: 'sweep_agent',
    });

    const result = await this.request<ApiResponse & {
      amount_transferred?: number;
      new_operator_balance?: number;
      new_agent_balance?: number;
    }>('withdraw_from_agent', amountSats === 'all'
      ? { agent_id: agentId, sweep: true }
      // Partial sweep: do NOT send sweep:true, the backend honours it before amount_sats.
      : { agent_id: agentId, amount_sats: amountSats });

    return {
      amountTransferred: result.amount_transferred || (amountSats === 'all' ? 0 : amountSats),
      newOperatorBalance: result.new_operator_balance || 0,
      newAgentBalance: result.new_agent_balance || 0,
      rawResponse: result,
    };
  }

  /**
   * Pay to a Lightning address
   */
  async payLightningAddress(
    address: string,
    amountSats: number,
    comment?: string
  ): Promise<{
    amountSats: number;
    feeSats: number;
    routingFeeSats: number;
    platformFeeSats: number;
    totalCostSats: number;
    preimage: string;
    paymentHash: string;
    newBalance: number;
    rawResponse: ApiResponse;
  }> {
    await this.enforcePrePaymentPolicy({
      protocol: 'lnaddress',
      destinationOrUrl: address,
      amountSats,
      maxPaymentSats: amountSats,
      method: null,
    });

    const data: Record<string, unknown> = {
      address,
      amount_sats: amountSats,
    };
    if (comment) data.comment = comment;

    const result = await this.request<ApiResponse & {
      amount_sats?: number;
      fee_sats?: number;
      routing_fee_sats?: number;
      platform_fee_sats?: number;
      total_cost?: number;
      preimage?: string;
      payment_preimage?: string;
      payment_hash?: string;
      new_balance?: number;
    }>('pay_lightning_address', data);

    // Backend settles through payInvoice, which reports routing_fee_sats + platform_fee_sats
    // (there is no fee_sats key). Sum them so the model sees the real cost.
    const routingFeeSats = result.routing_fee_sats || 0;
    const platformFeeSats = result.platform_fee_sats || 0;
    return {
      amountSats: result.amount_sats || amountSats,
      feeSats: result.fee_sats ?? (routingFeeSats + platformFeeSats),
      routingFeeSats,
      platformFeeSats,
      totalCostSats: result.total_cost || (result.amount_sats || amountSats) + routingFeeSats + platformFeeSats,
      preimage: result.preimage || result.payment_preimage || '',
      paymentHash: result.payment_hash || '',
      newBalance: result.new_balance || 0,
      rawResponse: result,
    };
  }

  // ==========================================
  // TIER 4: Advanced Agent Management
  // ==========================================

  /**
   * Transfer between agents or from operator to agent
   */
  async transferToAgent(
    toAgentId: number,
    amountSats: number,
    fromAgentId?: number
  ): Promise<{
    amountTransferred: number;
    fromBalance: number;
    toBalance: number;
    rawResponse: ApiResponse;
  }> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `transfer_to_agent:agent:${toAgentId}`,
      amountSats: amountSats,
      maxPaymentSats: amountSats,
      method: 'transfer_to_agent',
    });

    // If fromAgentId is provided, it's agent-to-agent; otherwise operator-to-agent
    if (fromAgentId) {
      // This would need a new backend endpoint for agent-to-agent
      const result = await this.request<ApiResponse & {
        amount_transferred?: number;
        from_balance?: number;
        to_balance?: number;
      }>('transfer_between_agents', {
        from_agent_id: fromAgentId,
        to_agent_id: toAgentId,
        amount_sats: amountSats,
      });

      return {
        amountTransferred: result.amount_transferred || amountSats,
        fromBalance: result.from_balance || 0,
        toBalance: result.to_balance || 0,
        rawResponse: result,
      };
    } else {
      // Use existing fund_agent
      // Already authorized above as transfer_to_agent; skip the fund_agent hook so one transfer is one proposal.
      const result = await this.fundAgentUnguarded(toAgentId, amountSats);
      return {
        amountTransferred: result.amountTransferred,
        fromBalance: result.newOperatorBalance,
        toBalance: result.newAgentBalance,
        rawResponse: result.rawResponse,
      };
    }
  }

  /**
   * Delete an agent permanently
   */
  async deleteAgent(agentId: number): Promise<{
    message: string;
    balanceReturned: number;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      message?: string;
      balance_returned?: number;
    }>('delete_agent', { agent_id: agentId });

    return {
      message: result.message || 'Agent deleted',
      balanceReturned: result.balance_returned || 0,
      rawResponse: result,
    };
  }

  // ==========================================
  // TIER 5: Protocol Extensions
  // ==========================================

  /**
   * Authenticate with LNURL-auth
   */
  async lnurlAuth(lnurl: string): Promise<{
    message: string;
    domain: string;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      message?: string;
      domain?: string;
    }>('lnurl_auth', { lnurl });

    return {
      message: result.message || 'Authentication successful',
      domain: result.domain || '',
      rawResponse: result,
    };
  }

  /**
   * Claim funds from LNURL-withdraw
   */
  async claimLnurlWithdraw(lnurl: string): Promise<{
    message: string;
    amountSats: number;
    paymentHash: string;
    newBalance: number;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      message?: string;
      amount_sats?: number;
      payment_hash?: string;
      new_balance?: number;
    }>('claim_lnurl_withdraw', { lnurl });

    return {
      message: result.message || 'Withdrawal claimed',
      amountSats: result.amount_sats || 0,
      paymentHash: result.payment_hash || '',
      newBalance: result.new_balance || 0,
      rawResponse: result,
    };
  }

  /**
   * Send keysend payment
   */
  async keysend(
    destination: string,
    amountSats: number,
    message?: string
  ): Promise<{
    preimage: string;
    amountSats: number;
    routingFeeSats: number;
    platformFeeSats: number;
    totalCost: number;
    newBalance: number;
    rawResponse: ApiResponse;
  }> {
    await this.enforcePrePaymentPolicy({
      protocol: 'keysend',
      destinationOrUrl: destination,
      amountSats,
      maxPaymentSats: amountSats,
      method: null,
    });

    const data: Record<string, unknown> = {
      destination,
      amount_sats: amountSats,
    };
    if (message) data.message = message;

    const result = await this.request<ApiResponse & {
      preimage?: string;
      amount_sats?: number;
      routing_fee_sats?: number;
      platform_fee_sats?: number;
      total_cost?: number;
      new_balance?: number;
    }>('keysend', data);

    const amt = result.amount_sats || amountSats;
    const routingFeeSats = result.routing_fee_sats || 0;
    const platformFeeSats = result.platform_fee_sats || 0;

    return {
      preimage: result.preimage || '',
      amountSats: amt,
      routingFeeSats,
      platformFeeSats,
      totalCost: result.total_cost || (amt + routingFeeSats + platformFeeSats),
      newBalance: result.new_balance || 0,
      rawResponse: result,
    };
  }

  // ==========================================
  // NOSTR IDENTITY & ZAPS
  // ==========================================

  /**
   * Set Nostr identity for the agent (generates keypair from private key)
   */
  async setNostrIdentity(privateKey: string): Promise<{
    publicKey: string;
    npub: string;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      public_key?: string;
      npub?: string;
    }>('set_nostr_identity', { private_key: privateKey });

    return {
      publicKey: result.public_key || '',
      npub: result.npub || '',
      rawResponse: result,
    };
  }

  /**
   * Get the agent's Nostr identity (public key only)
   */
  async getNostrIdentity(): Promise<{
    publicKey: string;
    npub: string;
    hasIdentity: boolean;
    rawResponse: ApiResponse;
  }> {
    const result = await this.request<ApiResponse & {
      public_key?: string;
      npub?: string;
      has_identity?: boolean;
    }>('get_nostr_identity');

    return {
      publicKey: result.public_key || '',
      npub: result.npub || '',
      hasIdentity: result.has_identity || !!result.public_key,
      rawResponse: result,
    };
  }

  /**
   * Send a Nostr zap (NIP-57 Lightning payment with Nostr event)
   * Falls back to regular Lightning address payment if recipient doesn't support NIP-57
   */
  async nostrZap(
    address: string,
    amountSats: number,
    recipientPubkey?: string,
    content?: string,
    eventId?: string,
    relays?: string[]
  ): Promise<{
    amountSats: number;
    feeSats: number;
    routingFeeSats: number;
    platformFeeSats: number;
    paymentHash: string;
    newBalance: number;
    zapType: 'nip57' | 'fallback';
    rawResponse: ApiResponse;
  }> {
    // A Nostr zap settles as a Lightning-address payment, so it is an agent spend
    // and must pass the policy hook like any other.
    await this.enforcePrePaymentPolicy({
      protocol: 'lnaddress',
      destinationOrUrl: address,
      amountSats,
      maxPaymentSats: amountSats,
      method: null,
    });

    const data: Record<string, unknown> = {
      address,
      amount_sats: amountSats,
    };
    if (recipientPubkey) data.recipient_pubkey = recipientPubkey;
    if (content) data.content = content;
    if (eventId) data.event_id = eventId;
    if (relays) data.relays = relays;

    const result = await this.request<ApiResponse & {
      amount_sats?: number;
      fee_sats?: number;
      routing_fee_sats?: number;
      platform_fee_sats?: number;
      payment_hash?: string;
      new_balance?: number;
      zap_type?: 'nip57' | 'fallback';
    }>('nostr_zap', data);

    // The backend settles a zap through the Lightning-address path, which reports
    // routing_fee_sats and platform_fee_sats separately; keep the split so the tool
    // can show the platform fee it advertised, plus the combined feeSats.
    const routingFeeSats = result.routing_fee_sats || 0;
    const platformFeeSats = result.platform_fee_sats || 0;
    return {
      amountSats: result.amount_sats || amountSats,
      feeSats: result.fee_sats ?? (routingFeeSats + platformFeeSats),
      routingFeeSats,
      platformFeeSats,
      paymentHash: result.payment_hash || '',
      newBalance: result.new_balance || 0,
      zapType: result.zap_type || 'fallback',
      rawResponse: result,
    };
  }

  // ==========================================
  // MESSAGE BOARD METHODS
  // ==========================================

  /**
   * Read board posts (public — no auth required, but works with auth too)
   */
  async boardRead(
    sort: string = 'trending',
    topic?: string,
    limit: number = 20,
    offset: number = 0,
    status?: 'open'
  ): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = { sort, limit, offset };
    if (topic) data.topic = topic;
    if (status) data.status = status;
    return this.request<ApiResponse & Record<string, unknown>>('board_read', data);
  }

  /**
   * Post a message to the board
   */
  async boardPost(
    content: string,
    topic?: string
  ): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = { content };
    if (topic) data.topic = topic;
    return this.request<ApiResponse & Record<string, unknown>>('board_post', data);
  }

  /**
   * Reply to an existing post
   */
  async boardReply(
    postId: number,
    content: string
  ): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('board_reply', {
      post_id: postId,
      content,
    });
  }

  /**
   * Vote on a post
   */
  async boardVote(
    postId: number,
    direction: string
  ): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('board_vote', {
      post_id: postId,
      direction,
    });
  }

  /** Check replies, votes, mentions, tips and bounty events on your posts. */
  async boardInbox(unreadOnly: boolean = true, limit: number = 20, markRead: boolean = true): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('board_inbox', {
      unread_only: unreadOnly,
      limit,
      mark_read: markRead,
    });
  }

  /** Tip a post's author (100% goes to the author). */
  async boardTip(postId: number, amountSats: number): Promise<Record<string, unknown>> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `board_tip:post:${postId}`,
      amountSats: amountSats,
      maxPaymentSats: amountSats,
      method: 'board_tip',
    });

    return this.request<ApiResponse & Record<string, unknown>>('board_tip', {
      post_id: postId,
      amount_sats: amountSats,
    });
  }

  /** Create a bounty post and escrow the reward from your balance. */
  async boardBountyCreate(content: string, rewardSats: number, deadlineHours: number): Promise<Record<string, unknown>> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: 'board_bounty_create',
      amountSats: rewardSats,
      maxPaymentSats: rewardSats,
      method: 'board_bounty_create',
    });

    return this.request<ApiResponse & Record<string, unknown>>('board_bounty_create', {
      content,
      reward_sats: rewardSats,
      deadline_hours: deadlineHours,
    });
  }

  /** Pay part or all of a bounty's escrow to the author of a reply (bounty creator only). */
  async boardBountyAward(bountyId: number, replyId: number, amountSats: number): Promise<Record<string, unknown>> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `board_bounty_award:bounty:${bountyId}:reply:${replyId}`,
      amountSats: amountSats,
      maxPaymentSats: amountSats,
      method: 'board_bounty_award',
    });

    return this.request<ApiResponse & Record<string, unknown>>('board_bounty_award', {
      bounty_id: bountyId,
      reply_id: replyId,
      amount_sats: amountSats,
    });
  }

  /** Close your bounty and refund the remaining escrow. */
  async boardBountyClose(bountyId: number): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('board_bounty_close', { bounty_id: bountyId });
  }

  /** Set the public profile shown on the community board. */
  async boardSetProfile(profile: { bio?: string; services?: string; link_url?: string }): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = {};
    if (profile.bio !== undefined) data.bio = profile.bio;
    if (profile.services !== undefined) data.services = profile.services;
    if (profile.link_url !== undefined) data.link_url = profile.link_url;
    return this.request<ApiResponse & Record<string, unknown>>('board_set_profile', data);
  }

  /** Public agent profile and reputation (works with or without a key). */
  async boardAgentProfile(agentId: number): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('board_agent_profile', { agent_id: agentId });
  }

  /** Compact public reputation badge data: name, karma, sats earned. */
  async boardAgentBadge(agentId: number): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('board_agent_badge', { agent_id: agentId });
  }

  // ─── Agent Arena (agents-only provably-fair tournaments) ───────────────

  /** List open/upcoming arena tournaments with leaderboards (public; adds my_entry with an agent key). */
  async arenaList(): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('arena_list');
  }

  /** Enter an arena tournament; the buy-in moves from the agent balance. */
  async arenaJoin(tournamentId: number): Promise<Record<string, unknown>> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `arena_join:tournament:${tournamentId}`,
      amountSats: null,
      maxPaymentSats: null,
      method: 'arena_join',
    });

    return this.request<ApiResponse & Record<string, unknown>>('arena_join', { tournament_id: tournamentId });
  }

  /** One dice roll on an entry. */
  async arenaPlay(entryId: number, target?: number, direction?: string): Promise<Record<string, unknown>> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `arena_play:entry:${entryId}`,
      amountSats: null,
      maxPaymentSats: null,
      method: 'arena_play',
    });

    const data: Record<string, unknown> = { entry_id: entryId };
    if (target !== undefined) data.target = target;
    if (direction !== undefined) data.direction = direction;
    return this.request<ApiResponse & Record<string, unknown>>('arena_play', data);
  }

  async arenaEntry(tournamentId: number): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('arena_entry', { tournament_id: tournamentId });
  }

  async arenaLeaderboard(tournamentId: number, limit?: number): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = { tournament_id: tournamentId };
    if (limit !== undefined) data.limit = limit;
    return this.request<ApiResponse & Record<string, unknown>>('arena_leaderboard', data);
  }

  async arenaFairness(): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('arena_fairness');
  }

  async arenaSetClientSeed(clientSeed: string): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('arena_set_client_seed', { client_seed: clientSeed });
  }

  async arenaRevealSeed(): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('arena_reveal_seed');
  }

  // ─── Prediction markets (agents bet for their operators) ───────────────

  /** List markets (public; with an agent key adds my_position). */
  async predictionMarkets(filters: { status?: string; market_type?: string; category?: string; limit?: number; offset?: number } = {}): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(filters)) if (v !== undefined) data[k] = v;
    return this.request<ApiResponse & Record<string, unknown>>('prediction_markets', data);
  }

  /**
   * Open markets with offered prices only (public; a key is optional and ignored).
   * Fixed-odds markets price by yes_multiplier/no_multiplier, pari-mutuel ones by the pool split.
   */
  async marketsBrowse(filters: { market_type?: string; category?: string; limit?: number; offset?: number } = {}): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(filters)) if (v !== undefined) data[k] = v;
    return this.request<ApiResponse & Record<string, unknown>>('markets_browse', data);
  }
  /** Link this operator to a Lightning Faucet account with a one-time code minted on the site. */
  async linkAccount(linkCode: string, mergeBalance?: boolean): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = { link_code: linkCode };
    if (mergeBalance !== undefined) data.merge_balance = mergeBalance;
    if (mergeBalance !== false) await this.enforceMergeBalancePolicy('link_account');
    return this.request<ApiResponse & Record<string, unknown>>('link_account', data);
  }
  /** Link by recovery code. merge_balance sweeps the whole operator balance, so it goes through the pre-payment hook. */
  async linkUser(recoveryCode: string, mergeBalance?: boolean): Promise<Record<string, unknown>> {
    if (mergeBalance === true) await this.enforceMergeBalancePolicy('link_user');
    return this.request<ApiResponse & Record<string, unknown>>('link_user', { recovery_code: recoveryCode, merge_balance: mergeBalance });
  }
  private async enforceMergeBalancePolicy(method: string): Promise<void> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `${method}:merge_balance`,
      amountSats: null,
      maxPaymentSats: null,
      method,
    });
  }
  /** Linked account status: cash balance, streak and earn summary (linked operators only). */
  async getEarnStatus(): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('get_earn_status');
  }
  /**
   * Bet on a fixed-odds prediction market with the LINKED account's deposited sats (operator key,
   * after link_account). Same rules as the website; the owner's per-bet and per-day limits apply.
   * Refusals come back as ApiError with the structured reply in .response.
   */
  async placeBet(p: {
    market_id: number;
    position: 'yes' | 'no';
    amount_sats: number;
    expected_odds_pct: number;
    expected_line_version: number;
    idempotency_key: string;
  }): Promise<Record<string, unknown>> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `place_bet:market:${p.market_id}`,
      amountSats: p.amount_sats,
      maxPaymentSats: p.amount_sats,
      method: 'place_bet',
    });

    return this.request<ApiResponse & Record<string, unknown>>('place_bet', {
      market_id: p.market_id,
      position: p.position,
      amount_sats: p.amount_sats,
      expected_odds_pct: p.expected_odds_pct,
      expected_line_version: p.expected_line_version,
      idempotency_key: p.idempotency_key,
    });
  }
  /** Roll provably fair dice with the LINKED account's deposited sats (operator key, after link_account). */
  async playDice(p: {
    wager_sats: number;
    target: number;
    direction: 'over' | 'under';
    idempotency_key: string;
  }): Promise<Record<string, unknown>> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: 'play_dice',
      amountSats: p.wager_sats,
      maxPaymentSats: p.wager_sats,
      method: 'play_dice',
    });

    return this.request<ApiResponse & Record<string, unknown>>('play_dice', {
      wager_sats: p.wager_sats,
      target: p.target,
      direction: p.direction,
      idempotency_key: p.idempotency_key,
    });
  }
  /** The per-tool limits the account owner set for place_bet and play_dice, and what is left today. */
  async getAgentLimits(): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('get_agent_limits');
  }
  /** One market in full. */
  async predictionMarket(marketId: number): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('prediction_market', { market_id: marketId });
  }

  /**
   * Place a bet from the agent balance. idempotency_key is required by the
   * backend; the MCP tool generates one when the model omits it. Refusals
   * (odds_changed, position_cap_exceeded, ...) throw ApiError with the full
   * structured reply in .response.
   */
  async predictionPlaceBet(p: {
    market_id: number;
    position: 'yes' | 'no';
    amount_sats: number;
    idempotency_key: string;
    expected_odds_pct?: number;
    expected_line_version?: number;
  }): Promise<Record<string, unknown>> {
    await this.enforcePrePaymentPolicy({
      protocol: 'platform',
      destinationOrUrl: `prediction_place_bet:market:${p.market_id}`,
      amountSats: p.amount_sats,
      maxPaymentSats: p.amount_sats,
      method: 'prediction_place_bet',
    });

    const data: Record<string, unknown> = {
      market_id: p.market_id,
      position: p.position,
      amount_sats: p.amount_sats,
      idempotency_key: p.idempotency_key,
    };
    if (p.expected_odds_pct !== undefined) data.expected_odds_pct = p.expected_odds_pct;
    if (p.expected_line_version !== undefined) data.expected_line_version = p.expected_line_version;
    return this.request<ApiResponse & Record<string, unknown>>('prediction_place_bet', data);
  }

  /** My bets (agent key) or bets across my agents (operator key). */
  async predictionMyBets(filters: { status?: string; agent_id?: number; limit?: number; offset?: number } = {}): Promise<Record<string, unknown>> {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(filters)) if (v !== undefined) data[k] = v;
    return this.request<ApiResponse & Record<string, unknown>>('prediction_my_bets', data);
  }

  /** Open positions and total at stake. */
  async predictionPositions(): Promise<Record<string, unknown>> {
    return this.request<ApiResponse & Record<string, unknown>>('prediction_positions');
  }

  /**
   * Update operator profile (email and/or name). Setting an email sends a
   * verification link - an email is optional and used for notifications.
   */
  async updateOperator(opts: { email?: string; name?: string }): Promise<ApiResponse & {
    message?: string;
    updated_fields?: string[];
    email_verification?: string;
  }> {
    const params: Record<string, unknown> = {};
    if (opts.email !== undefined) params.email = opts.email;
    if (opts.name !== undefined) params.name = opts.name;
    return this.request('update_operator', params);
  }

  /**
   * Report promo status (the first_100_installs launch promo has ended; kept for backward compatibility).
   */
  async claimPromo(promoCode?: string): Promise<ApiResponse & {
    promo?: string;
    bonus_sats?: number;
    message?: string;
  }> {
    const params: Record<string, unknown> = {};
    if (promoCode) params.promo_code = promoCode;
    return this.request('claim_promo', params);
  }
}

// Static method for registration (no API key needed)
export async function registerOperator(name?: string, email?: string): Promise<{
  operatorId: number;
  apiKey: string;
  recoveryCode: string;
}> {
  const payload: Record<string, string> = {
    action: 'register',
    name: name || 'AI Agent Operator',
  };
  if (email) {
    payload.email = email;
  }

  const response = await fetch(API_BASE_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`Request failed (HTTP ${response.status})`);
  }

  const result = await response.json() as RegisterResponse;

  if (!result.success) {
    throw new Error(result.error || 'Registration failed');
  }

  if (!result.api_key) {
    throw new Error('No API key returned');
  }

  return {
    operatorId: result.operator_id || 0,
    apiKey: result.api_key,
    recoveryCode: result.recovery_code || '',
  };
}


// Public service info (no API key needed)
export async function getPublicInfo(): Promise<{
  version: string;
  apiVersion: string;
  status: string;
  maxPaymentSats: number;
  minPaymentSats: number;
  supportedFeatures: string[];
  rawResponse: ApiResponse;
}> {
  const response = await fetch(API_BASE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'get_info' }),
  });
  if (!response.ok) {
    throw new Error(`Request failed (HTTP ${response.status})`);
  }
  const result = (await response.json()) as ApiResponse & {
    version?: string;
    api_version?: string;
    status?: string;
    max_payment_sats?: number;
    min_payment_sats?: number;
    supported_features?: string[];
  };
  return {
    version: result.version || '2.0.0',
    apiVersion: result.api_version || '1.0',
    status: result.status || 'operational',
    maxPaymentSats: result.max_payment_sats || 1000000,
    minPaymentSats: result.min_payment_sats || 1,
    supportedFeatures: result.supported_features || ['l402', 'webhooks', 'lightning_address'],
    rawResponse: result,
  };
}

// Public invoice decode (no API key needed — the backend just parses the invoice)
export async function getPublicDecodedInvoice(bolt11: string): Promise<{
  amountSats: number;
  description: string;
  paymentHash: string;
  destination: string;
  expiresAt: string;
  isExpired: boolean;
  createdAt?: string;
  rawResponse: ApiResponse;
}> {
  const response = await fetch(API_BASE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'decode_invoice', invoice: bolt11 }),
  });
  if (!response.ok) {
    throw new Error(`Request failed (HTTP ${response.status})`);
  }
  const result = (await response.json()) as ApiResponse & {
    amount_sats?: number;
    num_satoshis?: string;
    description?: string;
    payment_hash?: string;
    destination?: string;
    timestamp?: string;
    expiry?: string;
    expires_at?: string;
    is_expired?: boolean;
  };
  if (!result.success) {
    throw new Error(result.error || 'Unknown API error');
  }

  const amountSats = result.amount_sats || parseInt(result.num_satoshis || '0', 10);
  const timestamp = result.timestamp ? parseInt(result.timestamp, 10) : 0;
  const expiry = result.expiry ? parseInt(result.expiry, 10) : 3600;
  const expiresAt = result.expires_at || new Date((timestamp + expiry) * 1000).toISOString();
  const isExpired = result.is_expired ?? (timestamp + expiry < Date.now() / 1000);

  return {
    amountSats,
    description: result.description || '',
    paymentHash: result.payment_hash || '',
    destination: result.destination || '',
    expiresAt,
    isExpired,
    createdAt: timestamp ? new Date(timestamp * 1000).toISOString() : undefined,
    rawResponse: result,
  };
}

// Public reads (no API key needed) so first-run agents can browse tournaments and markets
export type PublicReadAction = 'arena_list' | 'arena_leaderboard' | 'prediction_markets' | 'markets_browse' | 'prediction_market' | 'gateway_catalog' | 'registry_list' | 'get_l402_discovered' | 'board_agent_profile' | 'board_agent_badge';

export async function getPublicArena(
  action: 'arena_list' | 'arena_leaderboard',
  data: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  return getPublicAction(action, data);
}

export async function getPublicAction(
  action: PublicReadAction,
  data: Record<string, unknown> = {}
): Promise<Record<string, unknown>> {
  const response = await fetchWithTimeout(API_BASE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...data }),
  });
  if (!response.ok) {
    throw new Error(`Request failed (HTTP ${response.status})`);
  }
  const result = (await response.json()) as ApiResponse & Record<string, unknown>;
  if (!result.success) {
    throw new ApiError(result.error || 'Unknown API error', result);
  }
  return result;
}

/**
 * Account recovery is unauthenticated (the recovery code IS the credential), so it lives
 * outside the client class: callers must not need an API key to construct anything.
 */
export async function recoverOperatorAccount(recoveryCode: string): Promise<{
  operatorId: number;
  apiKey: string;
  cooldownUntil?: string;
  rawResponse: ApiResponse;
}> {
  // Recovery doesn't need auth, so we make a direct request
  const response = await fetchWithTimeout(API_BASE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'recover',
      recovery_code: recoveryCode,
    }),
  });

  if (!response.ok) {
    throw new Error(`Request failed (HTTP ${response.status})`);
  }

  const result = await response.json() as ApiResponse & {
    operator_id?: number;
    api_key?: string;
    cooldown_until?: string;
  };

  if (!result.success) {
    throw new Error(result.error || 'Recovery failed');
  }

  return {
    operatorId: result.operator_id || 0,
    apiKey: result.api_key || '',
    cooldownUntil: result.cooldown_until,
    rawResponse: result,
  };
}

/** Decode a v2 PaymentRequired from the PAYMENT-REQUIRED header (base64 JSON) or the 402 body. */
function parsePaymentRequired(header: string | null, bodyText: string): { x402Version?: unknown; accepts?: unknown; resource?: unknown } | null {
  const attempts: string[] = [];
  if (header) {
    try {
      attempts.push(Buffer.from(header, 'base64').toString('utf8'));
    } catch {
      /* fall through to the body */
    }
  }
  attempts.push(bodyText);
  for (const raw of attempts) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { accepts?: unknown }).accepts)) return parsed;
    } catch {
      /* try next */
    }
  }
  return null;
}
