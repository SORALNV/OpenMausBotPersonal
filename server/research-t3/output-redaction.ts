import { redactRecordText } from "../../shared/redact.ts";

/** Masks credential-shaped text in T3 output before the owner's screen shows it. Other text is returned byte for byte. */
export function maskOutput(text: string): { text: string; redactions: number } {
  return redactRecordText(text);
}

/**
 * Masks every string inside a JSON-like value, keys excluded, so nothing a Bot or the owner reads from research
 * output carries a credential. Numbers, booleans and null pass through untouched.
 */
export function maskDeep<T>(value: T): { value: T; redactions: number } {
  let redactions = 0;
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      const out = maskOutput(node);
      redactions += out.redactions;
      return out.text;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, walk(child)]));
    }
    return node;
  };
  return { value: walk(value) as T, redactions };
}
