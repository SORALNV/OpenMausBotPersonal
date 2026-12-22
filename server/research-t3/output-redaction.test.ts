import { describe, expect, it } from "vitest";
import { maskDeep, maskOutput } from "./output-redaction.ts";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJjYW5hcnkifQ.c2lnbmF0dXJlY2FuYXJ5";

describe("masking T3 output", () => {
  it.each([
    ["a Bearer token", "Authorization: Bearer canaryBEARER0123456789", "canaryBEARER0123456789"],
    ["an sk- key", "key sk-canaryABCDEFGHIJKLMNOP here", "sk-canaryABCDEFGHIJKLMNOP"],
    ["a ghp_ key", "ghp_canaryABCDEFGHIJKLMNOPQRS", "ghp_canaryABCDEFGHIJKLMNOPQRS"],
    ["an xox- key", "xoxb-canary-1234567890-abcdef", "xoxb-canary-1234567890-abcdef"],
    ["a PEM private key", "-----BEGIN RSA PRIVATE KEY-----\nMIIcanaryBODY\n-----END RSA PRIVATE KEY-----", "canaryBODY"],
    ["a cut-off private key", "-----BEGIN PRIVATE KEY-----\nMIIcanaryCUT", "canaryCUT"],
    ["an API_KEY assignment", "export API_KEY=canaryAPIKEY123", "canaryAPIKEY123"],
    ["a PASSWORD assignment", "PASSWORD=canaryPASSWORD", "canaryPASSWORD"],
    ["a token query string", "GET https://x.test/a?token=canaryQUERY99", "canaryQUERY99"],
    ["a JWT", `id ${JWT} end`, JWT],
  ])("masks %s and counts it", (_name, input, canary) => {
    const out = maskOutput(input);
    expect(out.text).not.toContain(canary);
    expect(out.redactions).toBeGreaterThanOrEqual(1);
  });

  it("counts every secret once", () => {
    expect(maskOutput("Bearer canaryONE12345 then ghp_canaryABCDEFGHIJKLMNOPQRS").redactions).toBe(2);
    expect(maskOutput("API_KEY=canaryAPIKEY123").redactions).toBe(1);
  });

  it("masks every string in a nested result and leaves its other values alone", () => {
    const result = {
      ok: true, count: 2, missing: null, title: "run ghp_canaryABCDEFGHIJKLMNOPQRS",
      items: [{ position: 1, text: "Bearer canaryBEARER0123456789", truncated: false }],
      nested: { note: "API_KEY=canaryAPIKEY123" },
    };
    const out = maskDeep(result);
    expect(JSON.stringify(out.value)).not.toMatch(/canary/u);
    expect(out.value).toMatchObject({ ok: true, count: 2, missing: null, items: [{ position: 1, truncated: false }] });
    expect(out.redactions).toBe(3);
  });

  it("returns ordinary text byte for byte", () => {
    const text = "  Trained for 3 epochs.\n\n\tLoss fell to 0.12;\r\nsee the key results below.  \n";
    expect(maskOutput(text)).toEqual({ text, redactions: 0 });
  });
});
