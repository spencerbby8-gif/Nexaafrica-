import { describe, it, expect } from "vitest";
import { timingSafeEqualString, verifyInternalToken, readInternalToken } from "../../src/lib/auth";

function makeReq(headers: Record<string, string>) {
  return new Request("https://example.com/x", { headers });
}

describe("auth", () => {
  it("timingSafeEqualString matches equal and rejects unequal", () => {
    expect(timingSafeEqualString("abc", "abc")).toBe(true);
    expect(timingSafeEqualString("abc", "abd")).toBe(false);
    expect(timingSafeEqualString("abc", "ab")).toBe(false);
  });

  it("reads token from header or bearer", () => {
    expect(readInternalToken(makeReq({ "x-nexa-internal-token": "t1" }))).toBe("t1");
    expect(readInternalToken(makeReq({ authorization: "Bearer t2" }))).toBe("t2");
    expect(readInternalToken(makeReq({}))).toBeNull();
  });

  it("verifies token and fails closed when unconfigured", () => {
    const env = { INTERNAL_API_TOKEN: "secret" } as Env;
    expect(verifyInternalToken(makeReq({ "x-nexa-internal-token": "secret" }), env)).toBe(true);
    expect(verifyInternalToken(makeReq({ "x-nexa-internal-token": "wrong" }), env)).toBe(false);
    expect(verifyInternalToken(makeReq({}), env)).toBe(false);

    // Unconfigured token => reject everything (fail closed).
    const unconfigured = { INTERNAL_API_TOKEN: "" } as Env;
    expect(verifyInternalToken(makeReq({ "x-nexa-internal-token": "secret" }), unconfigured)).toBe(false);
  });
});
