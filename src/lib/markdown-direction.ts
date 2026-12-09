// Not dir="auto": that algorithm skips descendants carrying their own dir, so a blockquote or table of per-block
// directions falls back to LTR. JS regexes cannot match Bidi_Class, so these are the blocks Unicode reserves for
// right-to-left letters.
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;

const ADDRESS = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF()]+/giu;
const TECHNICAL = /[\d._/\\@=]|^-|\p{Ll}\p{Lu}/u;

/** The script with more words decides; the first word only breaks a tie. Addresses, numbers and code-like tokens are
 * not counted. An Arabic answer often opens on a name ("Chrome 158" or "**Node.js**" then Arabic), and the first letter
 * of the first word would read the whole block as Latin. */
export function textDirection(value: string): "rtl" | "ltr" {
  const text = value.replace(ADDRESS, " ");
  let rtl = 0, ltr = 0, first: "rtl" | "ltr" | null = null;
  for (const raw of text.split(/\s+/)) {
    const word = raw.replace(/[.,;:!?]+$/u, "");
    const direction = [...word].some((char) => RTL_LETTER.test(char) && /\p{Letter}/u.test(char)) ? "rtl"
      : /\p{Letter}/u.test(word) && !TECHNICAL.test(word) ? "ltr"
      : null;
    if (!direction) continue;
    first ??= direction;
    if (direction === "rtl") rtl += 1;
    else ltr += 1;
  }
  if (rtl !== ltr) return rtl > ltr ? "rtl" : "ltr";
  if (first) return first;
  const strong = /\p{Letter}/u.exec(text);
  return strong && RTL_LETTER.test(strong[0]) ? "rtl" : "ltr";
}

interface HastNode {
  type?: string;
  tagName?: string;
  value?: string;
  children?: HastNode[];
}

function blockText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  if (node.tagName === "code" || node.tagName === "pre") return "";
  return (node.children ?? []).map(blockText).join("");
}

export function blockDirection(node: unknown): "rtl" | "ltr" {
  return textDirection(blockText(node as HastNode));
}

