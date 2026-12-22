import { describe, expect, it } from "vitest";

import { addHeldSecretScrubber, holdsUnterminatedPrivateKey, redactRecordText, redactSecretsInText } from "../../shared/redact.ts";

const redactSecrets = redactRecordText;

describe("research output redaction", () => {
  it("masks a quoted secret value whole, including words after a space", () => {
    expect(redactSecrets('PASSWORD="a b c"').text).toBe("PASSWORD=[redacted]");
    expect(redactSecrets("PASSWORD='x y'").text).toBe("PASSWORD=[redacted]");
    expect(redactSecrets('DB_PASSWORD="correct horse battery"').text).toBe("DB_PASSWORD=[redacted]");
  });

  it("masks an exported API key and a bearer token", () => {
    expect(redactSecrets('export API_KEY="sk-abcdefghijklmnopqrstu"').text).toBe("export API_KEY=[redacted]");
    expect(redactSecrets("Authorization: Bearer abc.def.ghi-jkl").text).toBe("Authorization: Bearer [redacted]");
  });

  it("leaves ordinary text unchanged and counts what it masked", () => {
    const plain = "Line one.\nLine two: 3 runs, no secrets.";
    expect(redactSecrets(plain)).toEqual({ text: plain, redactions: 0 });
    expect(redactSecrets('PASSWORD="a b c"').redactions).toBeGreaterThan(0);
  });

  it("masks the hyphenated key names and the publishable prefix that the compute logs used to catch", () => {
    expect(redactSecrets("api-key: abcdefgh1234").text).not.toContain("abcdefgh1234");
    expect(redactSecrets("pk-abcdefghijklmnop1234").text).toBe("[redacted secret]");
  });

  it("masks a value held for a saved login wherever it appears in a record", () => {
    const remove = addHeldSecretScrubber((text) => text.split("hunter-two-long").join("••••••"));
    try {
      const out = redactSecrets("the page said hunter-two-long");
      expect(out.text).not.toContain("hunter-two-long");
      expect(out.redactions).toBeGreaterThan(0);
    } finally {
      remove();
    }
  });

  it("refuses a BEGIN line with no END line and accepts a complete block", () => {
    expect(holdsUnterminatedPrivateKey("-----BEGIN PRIVATE KEY-----\nabc")).toBe(true);
    expect(holdsUnterminatedPrivateKey("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----")).toBe(false);
  });

  it("keeps the Bot profile's own markers: a Bot-facing string still says how long the secret was", () => {
    expect(redactSecretsInText("sk-abcdefghijklmnopqrstu")).toMatch(/^«redacted \d+ chars»$/u);
  });
});
