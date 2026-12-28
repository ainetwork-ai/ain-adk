import { createHash } from "node:crypto";
import {
	A2AAuthError,
	addressFromPrivateKey,
	personalSign,
	recoverPersonalSignAddress,
	signA2AToken,
	verifyA2AToken,
} from "@/utils/a2a-auth";

// Public test vector: the well-known development account #0 of Hardhat/Anvil.
const KEY =
	"0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ADDRESS = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
// Development account #1, never trusted below.
const OTHER_KEY =
	"0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

const AUD = "https://agent.example/a2a";
const BODY = '{"jsonrpc":"2.0","id":1,"method":"message/stream"}';
const NOW = 1_800_000_000;

const sign = (overrides: Partial<Parameters<typeof signA2AToken>[0]> = {}) =>
	signA2AToken({ privateKey: KEY, aud: AUD, body: BODY, now: NOW, ...overrides });

const verify = (
	token: string,
	overrides: Partial<Parameters<typeof verifyA2AToken>[1]> = {},
) =>
	verifyA2AToken(token, {
		aud: AUD,
		body: Buffer.from(BODY),
		trustedAgents: new Set([ADDRESS]),
		now: NOW,
		...overrides,
	});

const reasonOf = (fn: () => unknown): string => {
	try {
		fn();
	} catch (error) {
		if (error instanceof A2AAuthError) return error.reason;
		throw error;
	}
	throw new Error("expected a rejection");
};

const b64 = (value: unknown) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");

const claimsOf = (token: string) =>
	JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());

/** A token over an arbitrary payload, signed correctly by `key`. */
const craft = (payload: string, key = KEY) =>
	`adk1.${payload}.${personalSign(`adk1.${payload}`, key)}`;

describe("a2a-auth keys", () => {
	it("derives the published address of a known key, lowercase", () => {
		expect(addressFromPrivateKey(KEY)).toBe(ADDRESS);
		expect(addressFromPrivateKey(KEY.slice(2))).toBe(ADDRESS);
	});

	it("rejects malformed private keys", () => {
		expect(() => addressFromPrivateKey("0x1234")).toThrow(/private key/);
		expect(() => addressFromPrivateKey(`0x${"zz".repeat(32)}`)).toThrow(
			/private key/,
		);
		expect(() => addressFromPrivateKey(`0x${"00".repeat(32)}`)).toThrow(
			/private key/,
		);
	});

	it("recovers the signer of an EIP-191 signature made by an independent implementation", () => {
		// Produced with Foundry: cast wallet sign --private-key <KEY> "adk1.eyJ0ZXN0Ijp0cnVlfQ"
		const signature =
			"0x410cddd0a8f35bf094ff3f7434a2dab9d26990d5dcd252856119c595aab3fcd966cb30f5c362870c318f73d810f2d6e12a9d93af0d5f7b7a0a14a852582f9af41c";
		expect(recoverPersonalSignAddress("adk1.eyJ0ZXN0Ijp0cnVlfQ", signature)).toBe(
			ADDRESS,
		);
		// Without the 0x prefix too.
		expect(
			recoverPersonalSignAddress("adk1.eyJ0ZXN0Ijp0cnVlfQ", signature.slice(2)),
		).toBe(ADDRESS);
	});

	it("signs exactly like the independent implementation (deterministic signatures)", () => {
		expect(personalSign("adk1.eyJ0ZXN0Ijp0cnVlfQ", KEY)).toBe(
			"410cddd0a8f35bf094ff3f7434a2dab9d26990d5dcd252856119c595aab3fcd966cb30f5c362870c318f73d810f2d6e12a9d93af0d5f7b7a0a14a852582f9af41c",
		);
	});

	it("puts a version prefix, a payload and a 65-byte hex signature in a token", () => {
		const [prefix, payload, signature] = sign().split(".");
		expect(prefix).toBe("adk1");
		expect(signature).toMatch(/^[0-9a-f]{130}$/);
		expect(recoverPersonalSignAddress(`adk1.${payload}`, signature)).toBe(
			ADDRESS,
		);
	});
});

describe("a2a-auth tokens", () => {
	it("round-trips: returns the lowercase signer address", () => {
		const token = sign();
		expect(verify(token)).toBe(ADDRESS);
		expect(claimsOf(token)).toEqual({
			iss: ADDRESS,
			aud: AUD,
			iat: NOW,
			exp: NOW + 60,
			bodyHash: createHash("sha256").update(BODY).digest("hex"),
		});
	});

	it("accepts an iss in checksum casing and returns it lowercase", () => {
		const checksum = b64({
			...claimsOf(sign()),
			iss: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		});
		expect(verify(craft(checksum))).toBe(ADDRESS);
	});

	it("accepts a signature with a 0x prefix", () => {
		const [prefix, payload, signature] = sign().split(".");
		expect(verify(`${prefix}.${payload}.0x${signature}`)).toBe(ADDRESS);
	});

	it("accepts the edges of the window: from 60 s before iat to exp (iat + 60 s)", () => {
		expect(verify(sign(), { now: NOW + 60 })).toBe(ADDRESS);
		expect(verify(sign(), { now: NOW - 60 })).toBe(ADDRESS);
	});

	it("rejects a tampered body", () => {
		expect(
			reasonOf(() => verify(sign(), { body: Buffer.from(`${BODY} `) })),
		).toBe("body_mismatch");
	});

	it("rejects another audience", () => {
		expect(reasonOf(() => verify(sign({ aud: "https://other.example/a2a" })))).toBe(
			"wrong_audience",
		);
		expect(reasonOf(() => verify(sign({ aud: `${AUD}/` })))).toBe(
			"wrong_audience",
		);
	});

	it("rejects a token after exp, with no tolerance on that side", () => {
		expect(reasonOf(() => verify(sign(), { now: NOW + 61 }))).toBe("expired");
	});

	it("rejects a token issued in the future beyond the clock tolerance", () => {
		expect(reasonOf(() => verify(sign(), { now: NOW - 61 }))).toBe(
			"not_yet_valid",
		);
	});

	it("rejects a signer that is not trusted", () => {
		expect(reasonOf(() => verify(sign({ privateKey: OTHER_KEY })))).toBe(
			"untrusted",
		);
		expect(reasonOf(() => verify(sign(), { trustedAgents: new Set() }))).toBe(
			"untrusted",
		);
	});

	it("rejects a payload whose iss is not the signer", () => {
		// Correctly signed by the untrusted key, but claiming the trusted address.
		const lying = b64({ ...claimsOf(sign()), iss: ADDRESS });
		expect(reasonOf(() => verify(craft(lying, OTHER_KEY)))).toBe(
			"issuer_mismatch",
		);
		// A signature lifted from another token does not recover to iss either.
		const [, , foreignSig] = sign({ privateKey: OTHER_KEY }).split(".");
		const [, payload] = sign().split(".");
		expect(reasonOf(() => verify(`adk1.${payload}.${foreignSig}`))).toBe(
			"issuer_mismatch",
		);
	});

	it("rejects a lifetime longer than 60 seconds", () => {
		const long = b64({ ...claimsOf(sign()), exp: NOW + 3600 });
		expect(reasonOf(() => verify(craft(long)))).toBe("malformed");
	});

	it("rejects a wrong version prefix", () => {
		const [, payload, signature] = sign().split(".");
		expect(reasonOf(() => verify(`adk2.${payload}.${signature}`))).toBe(
			"unsupported_version",
		);
	});

	it.each([
		["empty", ""],
		["two parts", "adk1.abc"],
		["four parts", "adk1.a.b.c"],
		["bad base64 JSON", `adk1.${Buffer.from("nope").toString("base64url")}.${"00".repeat(65)}`],
		["short signature", `adk1.${b64({})}.abcd`],
		["non-hex signature", `adk1.${b64({})}.${"zz".repeat(65)}`],
	])("rejects a malformed token (%s)", (_name, token) => {
		expect(reasonOf(() => verify(token))).toBe("malformed");
	});

	it.each([
		["iss", { iss: "nope" }],
		["iat", { iat: "1" }],
		["exp", { exp: 1.5 }],
		["aud", { aud: 1 }],
		["bodyHash", { bodyHash: "xyz" }],
	])("rejects a payload with a malformed %s", (_name, override) => {
		const payload = b64({ ...claimsOf(sign()), ...override });
		expect(reasonOf(() => verify(craft(payload)))).toBe("malformed");
	});

	it("rejects a payload that is not a JSON object", () => {
		expect(reasonOf(() => verify(craft(b64([1, 2]))))).toBe("malformed");
		expect(reasonOf(() => verify(craft(b64(null))))).toBe("malformed");
	});

	it("rejects a signature with an invalid recovery byte", () => {
		const [prefix, payload, signature] = sign().split(".");
		const bad = `${signature.slice(0, 128)}1d`; // v = 29
		expect(reasonOf(() => verify(`${prefix}.${payload}.${bad}`))).toBe(
			"bad_signature",
		);
	});

	it("tells an untrusted iss only that it is untrusted, before body and signature", () => {
		// Untrusted iss, wrong body and a signature by another key.
		const claims = { ...claimsOf(sign()), iss: "0x70997970c51812dc3a010c7d01b50e0d17dc79c8" };
		const forged = `adk1.${b64(claims)}.${"11".repeat(64)}1b`;
		expect(
			reasonOf(() => verify(forged, { body: Buffer.from("other body") })),
		).toBe("untrusted");
	});

	it("checks the body hash before recovering the signature", () => {
		const [, payload] = sign().split(".");
		const garbage = `adk1.${payload}.${"11".repeat(64)}1b`;
		expect(
			reasonOf(() => verify(garbage, { body: Buffer.from("other body") })),
		).toBe("body_mismatch");
		expect(reasonOf(() => verify(garbage))).toBe("bad_signature");
	});

	it("rejects the high-s twin of a valid signature", () => {
		const N = BigInt(
			"0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141",
		);
		const [prefix, payload, signature] = sign().split(".");
		const r = signature.slice(0, 64);
		const s = BigInt(`0x${signature.slice(64, 128)}`);
		const v = Number.parseInt(signature.slice(128), 16);
		const twin = `${r}${(N - s).toString(16).padStart(64, "0")}${(v === 27 ? 28 : 27).toString(16)}`;
		// The twin is a mathematically valid signature by the same key.
		expect(reasonOf(() => verify(`${prefix}.${payload}.${twin}`))).toBe(
			"bad_signature",
		);
	});

	it("rejects the recovery bit written as v = 0/1 (only 27/28)", () => {
		const [prefix, payload, signature] = sign().split(".");
		const bit = Number.parseInt(signature.slice(128), 16) - 27;
		const variant = `${signature.slice(0, 128)}0${bit}`;
		expect(reasonOf(() => verify(`${prefix}.${payload}.${variant}`))).toBe(
			"bad_signature",
		);
	});
});
