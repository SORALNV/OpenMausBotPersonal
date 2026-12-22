import { redactSecrets } from "./handoff.ts";

/** Masks credential-shaped text in T3 output before the owner's screen shows it. Other text is returned byte for byte. */
export function maskOutput(text: string): { text: string; redactions: number } {
  return redactSecrets(text);
}
