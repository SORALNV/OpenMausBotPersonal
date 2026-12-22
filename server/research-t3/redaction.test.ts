import { describe, expect, it } from "vitest";

import { redactSecrets } from "./handoff.ts";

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
});
