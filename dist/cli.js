#!/usr/bin/env node
"use strict";
/**
 * Lightning Wallet CLI
 *
 * CLI interface for AI agents that extend themselves via Bash.
 * Same API, same backend as the MCP server — just a different interface.
 *
 * Usage: lw <command> [options]
 */
Object.defineProperty(exports, "__esModule", { value: true });
const lightning_faucet_js_1 = require("./lightning-faucet.js");
const credentials_js_1 = require("./credentials.js");
const validate_js_1 = require("./validate.js");
const VERSION = (() => {
    try {
        return require('../package.json').version;
    }
    catch {
        return '0.0.0';
    }
})();
// --- Helpers ---
function getApiKey() {
    // Precedence: env var > credentials file saved by `lw register` / `lw use-key`.
    const key = process.env.LIGHTNING_WALLET_API_KEY || (0, credentials_js_1.activeStoredKey)((0, credentials_js_1.loadCredentials)())?.api_key;
    if (!key) {
        error('No API key found. Run: lw register   (credentials are saved to ' + (0, credentials_js_1.credentialsPath)() + ')');
    }
    return key;
}
const MAX_SATS = 2_100_000_000_000_000; // 21M BTC in sats
function intArg(value, name, opts = {}) {
    const n = (0, validate_js_1.parseStrictInt)(value, opts);
    if (n === null) {
        error(`${name} must be ${(0, validate_js_1.describeIntRange)(opts)}`);
    }
    return n;
}
function getClient() {
    return new lightning_faucet_js_1.LightningFaucetClient(getApiKey());
}
function error(message) {
    const out = JSON.stringify({ error: message });
    process.stderr.write(message + '\n');
    process.stdout.write(out + '\n');
    process.exit(1);
}
function output(data, human) {
    if (human) {
        process.stdout.write(formatHuman(data) + '\n');
    }
    else {
        process.stdout.write(JSON.stringify(data, null, 2) + '\n');
    }
}
function formatHuman(data, indent = 0) {
    if (data === null || data === undefined)
        return 'null';
    if (typeof data !== 'object')
        return String(data);
    const prefix = '  '.repeat(indent);
    if (Array.isArray(data)) {
        if (data.length === 0)
            return '(none)';
        return data.map((item, i) => `${prefix}[${i}] ${formatHuman(item, indent + 1)}`).join('\n');
    }
    const obj = data;
    const lines = [];
    for (const [key, val] of Object.entries(obj)) {
        if (typeof val === 'object' && val !== null) {
            lines.push(`${prefix}${key}:`);
            lines.push(formatHuman(val, indent + 1));
        }
        else {
            lines.push(`${prefix}${key}: ${val}`);
        }
    }
    return lines.join('\n');
}
function parseArgs(argv) {
    const command = argv[0] || 'help';
    const positional = [];
    const flags = {};
    for (let i = 1; i < argv.length; i++) {
        const arg = argv[i];
        if (arg.startsWith('--')) {
            const key = arg.slice(2);
            const next = argv[i + 1];
            if (next && !next.startsWith('--')) {
                flags[key] = next;
                i++;
            }
            else {
                flags[key] = true;
            }
        }
        else {
            positional.push(arg);
        }
    }
    return { command, positional, flags };
}
// --- Commands ---
const RATE_LIMIT_RE = /rate limit/i;
async function cmdRegister(positional, flags) {
    const name = flags.name || positional[0] || undefined;
    const email = flags.email || undefined;
    const force = flags.force !== undefined && flags.force !== 'false';
    const saved = (0, credentials_js_1.activeStoredKey)((0, credentials_js_1.loadCredentials)());
    if (saved && !force) {
        // Never call the API when a wallet is already saved: registration is rate limited
        // per IP and a second account would orphan the funded one.
        return {
            already_registered: true,
            using: `saved ${saved.type} credentials`,
            credentials_file: (0, credentials_js_1.credentialsPath)(),
            message: `Already registered. Using the saved ${saved.type} credentials in ${(0, credentials_js_1.credentialsPath)()}. Nothing was changed.`,
            next_step: 'Run: lw whoami   (or lw balance). To fund the wallet run: lw deposit <sats>',
            force_hint: 'To create a brand new wallet anyway (this replaces the saved credentials), run: lw register --force',
        };
    }
    let result;
    try {
        result = await (0, lightning_faucet_js_1.registerOperator)(name, email);
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (RATE_LIMIT_RE.test(message)) {
            throw new Error(`${message} You may already have a wallet: reuse your saved credentials (${(0, credentials_js_1.credentialsPath)()}) instead of registering again. Run: lw credentials   or   lw whoami`);
        }
        throw err;
    }
    const savedTo = (0, credentials_js_1.saveOperatorKey)(result.apiKey, { id: result.operatorId, name, recovery_code: result.recoveryCode });
    return {
        operator_id: result.operatorId,
        api_key: result.apiKey,
        recovery_code: result.recoveryCode,
        credentials_saved_to: savedTo,
        hint: savedTo
            ? `Credentials saved to ${savedTo}. lw commands will use them automatically; no export needed.`
            : `export LIGHTNING_WALLET_API_KEY=${result.apiKey}`,
        next_step: 'Registering is free. Your first paid call needs a small deposit: run   lw deposit <sats>   and pay the invoice from any Lightning wallet.' +
            (email ? ' Click the verification link we emailed you.' : ' An email is optional; add one for notifications with: lw set-email you@example.com'),
        webhook_tip: 'Set up a webhook to get real-time notifications for payments and balance changes. Run: lw help webhooks',
    };
}
async function cmdWhoami() {
    const client = getClient();
    const result = await client.whoami();
    const out = {
        type: result.type,
        id: result.id,
        name: result.name,
        balance_sats: result.balanceSats,
    };
    if (result.agentCount !== undefined)
        out.agent_count = result.agentCount;
    if (result.budgetLimitSats !== undefined)
        out.budget_limit_sats = result.budgetLimitSats;
    if (result.operatorId !== undefined)
        out.operator_id = result.operatorId;
    return out;
}
async function cmdBalance() {
    const client = getClient();
    const result = await client.checkBalance();
    return { balance_sats: result.balanceSats };
}
async function cmdPay(positional, flags) {
    const invoice = positional[0];
    if (!invoice)
        error('Usage: lw pay <bolt11_invoice>');
    const client = getClient();
    const maxFee = flags['max-fee'] !== undefined ? intArg(flags['max-fee'], '--max-fee', { min: 0, max: MAX_SATS }) : undefined;
    const result = await client.payInvoice(invoice, maxFee);
    return {
        preimage: result.preimage,
        amount_sats: result.amountSats,
        routing_fee_sats: result.routingFeeSats,
        platform_fee_sats: result.platformFeeSats,
        total_cost: result.totalCost,
        payment_hash: result.paymentHash,
        new_balance: result.newBalance,
    };
}
async function cmdPayApi(positional, flags) {
    const url = positional[0];
    if (!url)
        error('Usage: lw pay-api <url> [--method GET] [--body "{}"] [--max-sats 1000]');
    const client = getClient();
    const method = flags.method || 'GET';
    const body = flags.body;
    const maxSats = flags['max-sats'] !== undefined ? intArg(flags['max-sats'], '--max-sats', { min: 1, max: MAX_SATS }) : 1000;
    const result = await client.l402Pay(url, method, body === undefined ? undefined : body, maxSats);
    const out = {
        data: result.data,
        status_code: result.statusCode,
        amount_paid: result.amountPaid,
        fee: result.fee,
        payment_hash: result.paymentHash,
    };
    if (result.paymentProtocol)
        out.payment_protocol = result.paymentProtocol;
    if (result.usdcAmount)
        out.usdc_amount = result.usdcAmount;
    return out;
}
async function cmdCreateAgent(positional, flags) {
    const name = positional[0] || flags.name;
    if (!name)
        error('Usage: lw create-agent <name> [--budget <sats>]');
    const client = getClient();
    const budget = flags.budget !== undefined ? intArg(flags.budget, '--budget', { min: 0, max: MAX_SATS }) : undefined;
    const result = await client.createAgent(name, undefined, budget);
    return {
        agent_id: result.agentId,
        agent_api_key: result.agentApiKey,
        name: result.name,
    };
}
async function cmdFundAgent(positional) {
    const agentId = positional[0];
    const amount = positional[1];
    if (!agentId || !amount)
        error('Usage: lw fund-agent <agent_id> <amount_sats>');
    const client = getClient();
    const result = await client.fundAgent(intArg(agentId, 'agent_id', { min: 1 }), intArg(amount, 'amount_sats', { min: 1, max: MAX_SATS }));
    return {
        amount_transferred: result.amountTransferred,
        new_operator_balance: result.newOperatorBalance,
        new_agent_balance: result.newAgentBalance,
    };
}
async function cmdListAgents() {
    const client = getClient();
    const result = await client.listAgents();
    return result.agents.map(a => ({
        id: a.id,
        name: a.name,
        balance_sats: a.balance_sats,
        is_active: a.is_active,
    }));
}
async function cmdDeposit(positional) {
    const amount = positional[0];
    if (!amount)
        error('Usage: lw deposit <amount_sats>');
    const client = getClient();
    const result = await client.getDepositInvoice(intArg(amount, 'amount_sats', { min: 1, max: MAX_SATS }));
    return {
        bolt11: result.bolt11,
        payment_hash: result.paymentHash,
        expires_at: result.expiresAt,
        payment_url: result.paymentUrl,
        qr_url: result.qrUrl,
    };
}
async function cmdWithdraw(positional) {
    const invoice = positional[0];
    if (!invoice)
        error('Usage: lw withdraw <bolt11_invoice>');
    const client = getClient();
    const result = await client.withdraw(invoice);
    return {
        amount_sats: result.amountSats,
        routing_fee_sats: result.routingFeeSats,
        platform_fee_sats: result.platformFeeSats,
        total_cost: result.totalCost,
        payment_hash: result.paymentHash,
        new_balance: result.newBalance,
    };
}
async function cmdWithdrawLink(positional) {
    const amount = positional[0] !== undefined ? intArg(positional[0], 'amount_sats', { min: 1, max: MAX_SATS }) : undefined;
    const client = getClient();
    const result = await client.createWithdrawLink(amount);
    return {
        payment_url: result.paymentUrl,
        qr_url: result.qrUrl,
        amount_sats: result.amountSats,
        platform_fee_sats: result.platformFeeSats,
        max_routing_fee_sats: result.maxRoutingFeeSats,
        total_debit_sats: result.totalDebitSats,
        expires_at: result.expiresAt,
        lnurl: result.lnurl,
    };
}
async function cmdTransactions(flags) {
    const client = getClient();
    const limit = flags.limit !== undefined ? intArg(flags.limit, '--limit', { min: 1, max: 100 }) : 10;
    const offset = flags.offset !== undefined ? intArg(flags.offset, '--offset', { min: 0 }) : 0;
    const result = await client.getTransactions(limit, offset);
    return {
        transactions: result.transactions.map(tx => ({
            type: tx.type,
            amount_sats: tx.amount_sats,
            fee_sats: tx.fee_sats,
            memo: tx.memo,
            payment_hash: tx.payment_hash,
            timestamp: tx.timestamp,
            balance_after: tx.balance_after,
        })),
        total: result.total,
        has_more: result.has_more,
    };
}
async function cmdSetEmail(positional) {
    const email = positional[0];
    if (!email)
        error('Usage: lw set-email <email>');
    const client = getClient();
    return client.updateOperator({ email });
}
async function cmdClaimPromo() {
    const client = getClient();
    return client.claimPromo();
}
async function cmdInfo() {
    // Service info is public - works with or without an API key
    const result = process.env.LIGHTNING_WALLET_API_KEY
        ? await getClient().getInfo()
        : await (0, lightning_faucet_js_1.getPublicInfo)();
    return {
        version: result.version,
        api_version: result.apiVersion,
        status: result.status,
        max_payment_sats: result.maxPaymentSats,
        min_payment_sats: result.minPaymentSats,
        supported_features: result.supportedFeatures,
    };
}
async function cmdDecode(positional) {
    const invoice = positional[0];
    if (!invoice)
        error('Usage: lw decode <bolt11_invoice>');
    const client = getClient();
    const result = await client.decodeInvoice(invoice);
    return {
        amount_sats: result.amountSats,
        description: result.description,
        payment_hash: result.paymentHash,
        destination: result.destination,
        expires_at: result.expiresAt,
        is_expired: result.isExpired,
        created_at: result.createdAt,
    };
}
async function cmdPayAddress(positional, flags) {
    const address = positional[0];
    if (!address || !address.includes('@'))
        error('Usage: lw pay-address <user@domain> <amount_sats> [--comment "..."]');
    const amount = intArg(positional[1], 'amount_sats', { min: 1 });
    const comment = typeof flags.comment === 'string' ? flags.comment : undefined;
    const r = await getClient().payLightningAddress(address, amount, comment);
    return { address, amount_sats: r.amountSats, routing_fee_sats: r.routingFeeSats, platform_fee_sats: r.platformFeeSats, total_cost_sats: r.totalCostSats, preimage: r.preimage, payment_hash: r.paymentHash, new_balance: r.newBalance };
}
async function cmdKeysend(positional, flags) {
    const pubkey = positional[0];
    if (!pubkey || !/^0[23][0-9a-f]{64}$/i.test(pubkey))
        error('Usage: lw keysend <node_pubkey_hex> <amount_sats> [--message "..."]');
    const amount = intArg(positional[1], 'amount_sats', { min: 1 });
    const message = typeof flags.message === 'string' ? flags.message : undefined;
    return getClient().keysend(pubkey, amount, message);
}
async function cmdSweep(positional) {
    const agentId = intArg(positional[0], 'agent_id', { min: 1 });
    const amount = positional[1] === undefined || positional[1] === 'all' ? 'all' : intArg(positional[1], 'amount_sats', { min: 1 });
    const r = await getClient().sweepAgent(agentId, amount);
    return { agent_id: agentId, amount_transferred: r.amountTransferred, new_operator_balance: r.newOperatorBalance, new_agent_balance: r.newAgentBalance };
}
async function cmdSetBudget(positional) {
    const agentId = intArg(positional[0], 'agent_id', { min: 1 });
    const limit = intArg(positional[1], 'budget_limit_sats', { min: 0 });
    const r = await getClient().setBudget(agentId, limit);
    return { agent_id: r.agentId, budget_limit_sats: r.newBudgetLimitSats };
}
async function cmdRecover(positional) {
    const code = positional[0];
    if (!code)
        error('Usage: lw recover <recovery_code>');
    const r = await (0, lightning_faucet_js_1.recoverOperatorAccount)(code);
    const savedTo = (0, credentials_js_1.saveOperatorKey)(r.apiKey, { id: r.operatorId, recovery_code: code });
    return { operator_id: r.operatorId, api_key: r.apiKey, cooldown_until: r.cooldownUntil, credentials_saved_to: savedTo };
}
function cmdUseKey(positional, flags) {
    const key = positional[0];
    if (!key)
        error('Usage: lw use-key <api_key> [--agent]');
    const savedTo = flags.agent === true ? (0, credentials_js_1.saveAgentKey)(key, {}, true) : (0, credentials_js_1.saveOperatorKey)(key);
    if (!savedTo) {
        // Each lw invocation is a new process: a key that was not written to disk is gone by the
        // next command, so claiming "active" here would be a lie.
        error(`Could not save credentials to ${(0, credentials_js_1.credentialsPath)()} (persistence disabled or directory not writable). Set the LIGHTNING_WALLET_API_KEY environment variable to the key you passed instead.`);
    }
    return { credentials_saved_to: savedTo, active: flags.agent === true ? 'agent' : 'operator' };
}
function cmdForget() {
    const removed = (0, credentials_js_1.forgetCredentials)();
    return { removed, path: (0, credentials_js_1.credentialsPath)() };
}
function cmdCredentials() {
    return (0, credentials_js_1.describeCredentials)();
}
function cmdHelp() {
    const help = `Lightning Wallet CLI v${VERSION}
https://lightningfaucet.com/ai-agents

Give your AI agent a Bitcoin wallet. Works with any agent framework.

USAGE
  lw <command> [options]

SETUP
  register [--name "name"] [--email "you@example.com"] [--force]
                                 Create operator account (free; email is optional, for notifications).
                                 If credentials are already saved, nothing is changed; --force makes a new one. Credentials are saved to
                                 ~/.lightning-wallet/credentials.json and reused automatically.
  use-key <api_key> [--agent]     Save an existing key instead (env LIGHTNING_WALLET_API_KEY wins if set)
  credentials                     Show which saved credentials are active (never prints keys)
  forget                          Delete the saved credentials file
  recover <recovery_code>         Recover an operator account (rotates the key)

COMMANDS
  whoami                          Show current identity (operator or agent)
  balance                         Check balance in satoshis
  info                            Service status and capabilities
  deposit <amount>                Generate deposit invoice (sats)
  withdraw <invoice>              Withdraw to external wallet
  withdraw-link [amount]          Create LNURL-withdraw link (omit amount to sweep all)

  pay <invoice>                   Pay a BOLT11 invoice [--max-fee <sats>]
  pay-address <user@domain> <sats> Pay a Lightning address [--comment "..."]
  keysend <pubkey> <sats>         Keysend to a node pubkey [--message "..."]
  pay-api <url>                   Pay L402/x402 API (auto-detect protocol; Lightning x402 (lnbtc) is
                                    paid natively from your balance, no USDC conversion)
                                    [--method GET] [--body "{}"] [--max-sats 1000]
  decode <invoice>                Decode BOLT11 invoice without paying

  create-agent <name>             Create agent [--budget <sats>]  (optional: operator key can pay directly)
  fund-agent <id> <amount>        Transfer sats to agent
  sweep <id> [amount|all]         Move sats from an agent back to the operator
  set-budget <id> <sats>          Set an agent's spending limit (0 = unlimited)
  list-agents | agents             List all agents

  transactions                    Recent transactions [--limit 10] [--offset 0]
  set-email <email>               Set operator email (verification link emailed)
  claim-promo                     Show install promo status (the launch promo has ended)
  help                            Show this help

WEBHOOKS
  Get real-time notifications instead of polling. Webhooks POST JSON to your
  URL when events occur (payments received, balance changes, etc.).

  Quick setup with ngrok (no server needed):
    1. npx ngrok http 3000              Start a tunnel
    2. Use the https URL ngrok gives you as your webhook URL

  Register:  curl -X POST https://lightningfaucet.com/ai-agents/api.php \\
               -d '{"action":"register_webhook","api_key":"YOUR_KEY",
                    "url":"https://your-ngrok-url.ngrok-free.app/webhook",
                    "events":["invoice_paid","balance_changed"]}'

  Events: invoice_paid, payment_completed, payment_failed,
          withdrawal_completed, balance_changed, balance_low, budget_warning,
          bet_placed, bet_settled

  Full docs: https://lightningfaucet.com/ai-agents/docs#webhooks

OUTPUT
  Default: JSON (pipe to jq for parsing)
  --human                         Human-readable output

EXAMPLES
  # Register once (free); the key is saved locally and reused. --email is optional.
  lw register --name "My Bot"

  # Fund the wallet before the first paid call
  lw deposit 500

  # Check balance
  lw balance | jq '.balance_sats'

  # Pay an L402 API
  lw pay-api "https://lightningfaucet.com/api/l402/fortune"

  # Create and fund an agent
  lw create-agent "Research Bot" --budget 5000
  lw fund-agent 1 1000

DOCS
  https://lightningfaucet.com/ai-agents/docs
  https://github.com/lightningfaucet/lightning-wallet-mcp`;
    process.stdout.write(help + '\n');
}
// --- Main ---
async function main() {
    const args = process.argv.slice(2);
    const { command, positional, flags } = parseArgs(args);
    const human = flags.human === true || flags.pretty === true;
    try {
        let result;
        switch (command) {
            case 'register':
                result = await cmdRegister(positional, flags);
                break;
            case 'pay-address':
                result = await cmdPayAddress(positional, flags);
                break;
            case 'keysend':
                result = await cmdKeysend(positional, flags);
                break;
            case 'sweep':
                result = await cmdSweep(positional);
                break;
            case 'set-budget':
                result = await cmdSetBudget(positional);
                break;
            case 'recover':
                result = await cmdRecover(positional);
                break;
            case 'use-key':
                result = cmdUseKey(positional, flags);
                break;
            case 'forget':
                result = cmdForget();
                break;
            case 'credentials':
                result = cmdCredentials();
                break;
            case 'whoami':
                result = await cmdWhoami();
                break;
            case 'balance':
                result = await cmdBalance();
                break;
            case 'pay':
                result = await cmdPay(positional, flags);
                break;
            case 'pay-api':
                result = await cmdPayApi(positional, flags);
                break;
            case 'create-agent':
                result = await cmdCreateAgent(positional, flags);
                break;
            case 'fund-agent':
                result = await cmdFundAgent(positional);
                break;
            case 'list-agents':
            case 'agents':
                result = await cmdListAgents();
                break;
            case 'deposit':
                result = await cmdDeposit(positional);
                break;
            case 'withdraw':
                result = await cmdWithdraw(positional);
                break;
            case 'withdraw-link':
                result = await cmdWithdrawLink(positional);
                break;
            case 'transactions':
                result = await cmdTransactions(flags);
                break;
            case 'set-email':
                result = await cmdSetEmail(positional);
                break;
            case 'claim-promo':
                result = await cmdClaimPromo();
                break;
            case 'info':
                result = await cmdInfo();
                break;
            case 'decode':
                result = await cmdDecode(positional);
                break;
            case 'help':
            case '--help':
            case '-h':
                cmdHelp();
                return;
            case 'version':
            case '--version':
            case '-v':
                process.stdout.write(VERSION + '\n');
                return;
            default:
                process.stderr.write(`Unknown command: ${command}\n\n`);
                cmdHelp();
                process.exit(1);
        }
        output(result, human);
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`Error: ${message}\n`);
        process.stdout.write(JSON.stringify({ error: message }) + '\n');
        process.exit(1);
    }
}
main();
