import { createHash } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * Agent-to-agent request tokens: `adk1.<base64url(JSON claims)>.<signature hex>`.
 *
 * The signature is an EIP-191 `personal_sign` (secp256k1, keccak256, 65-byte
 * r‖s‖v with v = 27/28) over the string `adk1.<base64url>`. The claims bind the
 * token to one request: `aud` is the URL it is sent to and `bodyHash` the
 * SHA-256 of the exact body bytes. The `adk1` prefix versions the format.
 */
const VERSION = "adk1";
/** Seconds a token is valid after `iat`. */
const LIFETIME = 60;
/**
 * Seconds a token's `iat` may lie in the verifier's future (a signer clock
 * running ahead). There is no tolerance after `exp`, so a token is accepted
 * only while `iat - 60 <= now <= iat + 60` on the verifier's clock.
 */
const CLOCK_TOLERANCE = 60;

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const PRIVATE_KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const SIGNATURE_RE = /^(0x)?[0-9a-fA-F]{130}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type A2AAuthFailureReason =
	| "malformed"
	| "unsupported_version"
	| "bad_signature"
	| "issuer_mismatch"
	| "untrusted"
	| "wrong_audience"
	| "expired"
	| "not_yet_valid"
	| "body_mismatch";

export class A2AAuthError extends Error {
	constructor(public readonly reason: A2AAuthFailureReason) {
		super(`A2A token rejected: ${reason}`);
		this.name = "A2AAuthError";
	}
}

type Claims = {
	iss: string;
	aud: string;
	iat: number;
	exp: number;
	bodyHash: string;
};

export const isAddress = (value: unknown): value is string =>
	typeof value === "string" && ADDRESS_RE.test(value);

const parsePrivateKey = (privateKey: string): Uint8Array => {
	const key =
		typeof privateKey === "string" && PRIVATE_KEY_RE.test(privateKey)
			? hexToBytes(privateKey.replace(/^0x/, ""))
			: undefined;
	if (!key || !secp256k1.utils.isValidSecretKey(key)) {
		throw new Error(
			"Invalid private key: expected a 32-byte secp256k1 key as 64 hex characters, with or without 0x",
		);
	}
	return key;
};

const addressFromPublicKey = (uncompressed: Uint8Array): string =>
	`0x${bytesToHex(keccak_256(uncompressed.subarray(1)).subarray(-20))}`;

/** The lowercase Ethereum-style address of a secp256k1 private key (hex). */
export function addressFromPrivateKey(privateKey: string): string {
	return addressFromPublicKey(
		secp256k1.getPublicKey(parsePrivateKey(privateKey), false),
	);
}

/** EIP-191 hash: keccak256("\x19Ethereum Signed Message:\n" + byte length + message). */
const personalMessageHash = (message: string): Uint8Array => {
	const bytes = utf8ToBytes(message);
	const prefix = utf8ToBytes(`\x19Ethereum Signed Message:\n${bytes.length}`);
	const data = new Uint8Array(prefix.length + bytes.length);
	data.set(prefix);
	data.set(bytes, prefix.length);
	return keccak_256(data);
};

/** EIP-191 `personal_sign`: 65-byte r‖s‖v (v = 27/28) as lowercase hex without 0x. */
export function personalSign(message: string, privateKey: string): string {
	const signature = secp256k1.sign(
		personalMessageHash(message),
		parsePrivateKey(privateKey),
	);
	const v = (27 + signature.recovery).toString(16);
	return `${bytesToHex(signature.toBytes("compact"))}${v}`;
}

/**
 * The lowercase address that produced an EIP-191 signature over `message`.
 * Throws `A2AAuthError("bad_signature")` when no address can be recovered.
 */
export function recoverPersonalSignAddress(
	message: string,
	signatureHex: string,
): string {
	if (!SIGNATURE_RE.test(signatureHex)) throw new A2AAuthError("malformed");
	const bytes = hexToBytes(signatureHex.replace(/^0x/, ""));
	const v = bytes[64];
	if (v !== 27 && v !== 28) throw new A2AAuthError("bad_signature");
	try {
		const signature = secp256k1.Signature.fromBytes(
			bytes.subarray(0, 64),
			"compact",
		);
		// Only the canonical (low-s) form, as Ethereum signers produce.
		if (signature.hasHighS()) throw new A2AAuthError("bad_signature");
		const point = signature
			.addRecoveryBit(v - 27)
			.recoverPublicKey(personalMessageHash(message));
		return addressFromPublicKey(point.toBytes(false));
	} catch {
		throw new A2AAuthError("bad_signature");
	}
}

const sha256Hex = (body: string | Uint8Array): string =>
	createHash("sha256").update(body).digest("hex");

/**
 * Signs a token for one A2A HTTP request.
 *
 * @param params.aud - The exact URL the request is sent to
 * @param params.body - The exact request body that will be sent
 * @param params.now - Current time in seconds (defaults to the system clock)
 */
export function signA2AToken(params: {
	privateKey: string;
	aud: string;
	body: string | Uint8Array;
	now?: number;
}): string {
	const iat = params.now ?? Math.floor(Date.now() / 1000);
	const claims: Claims = {
		iss: addressFromPrivateKey(params.privateKey),
		aud: params.aud,
		iat,
		exp: iat + LIFETIME,
		bodyHash: sha256Hex(params.body),
	};
	const signed = `${VERSION}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
	return `${signed}.${personalSign(signed, params.privateKey)}`;
}

const parseClaims = (payload: string): Claims => {
	let claims: Partial<Claims>;
	try {
		claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
	} catch {
		throw new A2AAuthError("malformed");
	}
	if (
		typeof claims !== "object" ||
		claims === null ||
		Array.isArray(claims) ||
		!isAddress(claims.iss) ||
		typeof claims.aud !== "string" ||
		!Number.isSafeInteger(claims.iat) ||
		!Number.isSafeInteger(claims.exp) ||
		typeof claims.bodyHash !== "string" ||
		!SHA256_RE.test(claims.bodyHash)
	) {
		throw new A2AAuthError("malformed");
	}
	const { iat, exp } = claims as Claims;
	if (exp < iat || exp - iat > LIFETIME) throw new A2AAuthError("malformed");
	return claims as Claims;
};

/**
 * Verifies a token for the request it arrived with.
 *
 * Cheap checks run first and the signature is recovered last, so a token
 * that fails on format, audience, time, trust or body costs no curve math.
 *
 * @param params.aud - This agent's own A2A URL, compared as an exact string
 * @param params.body - The raw request body bytes
 * @param params.trustedAgents - Accepted signer addresses, lowercase
 * @param params.now - Current time in seconds (defaults to the system clock)
 * @returns The signer's lowercase address
 * @throws A2AAuthError with the reason of the first failed check
 */
export function verifyA2AToken(
	token: string,
	params: {
		aud: string;
		body: Uint8Array;
		trustedAgents: ReadonlySet<string>;
		now?: number;
	},
): string {
	const parts = typeof token === "string" ? token.split(".") : [];
	if (parts.length !== 3) throw new A2AAuthError("malformed");
	const [version, payload, signature] = parts;
	if (version !== VERSION) throw new A2AAuthError("unsupported_version");
	if (!payload) throw new A2AAuthError("malformed");
	if (!SIGNATURE_RE.test(signature)) throw new A2AAuthError("malformed");
	const claims = parseClaims(payload);

	if (claims.aud !== params.aud) throw new A2AAuthError("wrong_audience");
	const now = params.now ?? Math.floor(Date.now() / 1000);
	if (now > claims.exp) throw new A2AAuthError("expired");
	if (claims.iat > now + CLOCK_TOLERANCE) {
		throw new A2AAuthError("not_yet_valid");
	}
	const iss = claims.iss.toLowerCase();
	if (!params.trustedAgents.has(iss)) throw new A2AAuthError("untrusted");
	if (sha256Hex(params.body) !== claims.bodyHash) {
		throw new A2AAuthError("body_mismatch");
	}
	const signer = recoverPersonalSignAddress(`${version}.${payload}`, signature);
	if (signer !== iss) throw new A2AAuthError("issuer_mismatch");
	return signer;
}
