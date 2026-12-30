import { AinHttpError, isAinHttpError } from "@/types/agent";

describe("isAinHttpError", () => {
	it("recognises an AinHttpError, also one from the package's other build", () => {
		expect(isAinHttpError(new AinHttpError(404, "Thread not found"))).toBe(true);
		// The other build has its own class with the same registered brand.
		class OtherBuildAinHttpError extends Error {
			readonly [Symbol.for("@ainetwork/adk.AinHttpError")] = true;
		}
		expect(isAinHttpError(new OtherBuildAinHttpError("x"))).toBe(true);
		expect(isAinHttpError(new Error("x"))).toBe(false);
		expect(isAinHttpError(Object.assign(new Error("x"), { status: 404 }))).toBe(false);
		expect(isAinHttpError(undefined)).toBe(false);
	});
});
