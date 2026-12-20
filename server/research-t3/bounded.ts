/** Reads a response body up to `max` bytes while it streams: the declared length and the running total are both checked. */
export async function readBounded(response: Response, max: number): Promise<{ text: string } | { tooLarge: true }> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > max) { void response.body?.cancel().catch(() => {}); return { tooLarge: true }; }
  if (!response.body) return { text: "" };
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > max) { void reader.cancel().catch(() => {}); return { tooLarge: true }; }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString("utf8") };
}
