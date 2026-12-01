export declare const LNBTC_MAINNET = "lnbtc:000000000019d6689c085ae165831e93";
export declare const LNBTC_TESTNET = "lnbtc:000000000933ea01ad0ee984209779ba";
export declare const DEFAULT_CLOCK_SKEW_SECONDS = 60;
/** A validation failure with one of the spec's stable reason strings. */
export declare class LnbtcError extends Error {
    readonly reason: string;
    constructor(reason: string, detail?: string);
}
/**
 * RFC 8785 JSON Canonicalization. The ECMAScript JSON.stringify string and number forms are
 * exactly JCS's; object members sort by UTF-16 code unit, which is Array#sort's default.
 */
export declare function jcs(value: unknown): string;
/** requestHash = SHA-256(UTF8(JCS(binding))), as 64 lowercase hex characters. */
export declare function requestHashHex(binding: unknown): string;
export interface HttpRequestInput {
    method: string;
    url: string;
    /** Headers the client actually sends (names case-insensitive). */
    headers?: Record<string, string>;
    /** Content bytes after transfer decoding; undefined or empty for no body. */
    body?: Uint8Array | string;
}
/** `@target-uri`: absolute http(s) URL, ASCII, no fragment, no user information. */
export declare function canonicalTargetUri(url: string): string;
/** Validate `extra.requestBindingParams` for http:1 and return the header name list. */
export declare function parseHttpBindingParams(params: unknown): string[];
/** The `http:1` binding object for the request the client will actually send. */
export declare function httpBinding(req: HttpRequestInput, boundHeaders: string[]): Record<string, unknown>;
export declare function httpRequestHash(req: HttpRequestInput, boundHeaders: string[]): string;
export interface McpCallInput {
    server: string;
    name: string;
    arguments?: Record<string, unknown>;
    /** `params._meta`, if any. */
    meta?: Record<string, unknown>;
    /** Bound metadata member names, sorted, no duplicates. */
    metadataNames: string[];
}
export declare function mcpBinding(call: McpCallInput): Record<string, unknown>;
export declare function mcpRequestHash(call: McpCallInput): string;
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
export declare function decodeInvoice(invoice: string): DecodedInvoice;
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
export declare function isSelectableLnbtc(req: LnbtcRequirement, supported?: readonly string[]): boolean;
/**
 * Client Payment Construction steps 1 to 9. Throws LnbtcError (spec reason strings) on any
 * defect. A returned value means the invoice is safe to hand to the payer.
 */
export declare function validateLnbtcRequirement(req: LnbtcRequirement, opts: ValidateOptions): ValidatedLnbtcPayment;
/** Preimage must be 64 lowercase hex characters and hash to the payment hash. */
export declare function checkPreimage(preimage: unknown, paymentHash: string): string;
/**
 * Facilitator-style proof check (no receiver access needed): the invoice signature is valid,
 * its signing key equals payTo, and SHA-256(preimage) equals its payment hash. Returns the
 * payment hash, which is the x402 `transaction` value. Replay protection is the caller's job.
 */
export declare function verifyLnbtcProof(invoice: string, preimage: unknown, payTo: string): {
    paymentHash: string;
};
/** PAYMENT-SIGNATURE header value: base64 of the PaymentPayload JSON. */
export declare function encodePaymentPayload(resource: unknown, accepted: LnbtcRequirement, preimage: string): string;
