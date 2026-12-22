import { readFileSync } from "node:fs";
import { connect, createServer } from "node:net";

import { DEV_PORT } from "./config.mjs";

const RESPONSE_LIMIT = 64 * 1024;
const RUNTIME_KEYS = ["pid", "port", "host", "origin", "mode", "version", "serverVersion", "startedAt"];

function assertResearchPort(port) {
  if (port === DEV_PORT) throw new Error(`refusing to contact port ${DEV_PORT}`);
}

export async function fetchEnvironment({ fetchImpl = globalThis.fetch, host, port, timeoutMs = 3000 }) {
  assertResearchPort(port);
  const url = `http://${host}:${port}/.well-known/t3/environment`;
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "error", headers: { accept: "application/json" } });
    const text = (await response.text()).slice(0, RESPONSE_LIMIT);
    if (!response.ok) return { reachable: true, error: `HTTP ${response.status} from ${url}` };
    const body = JSON.parse(text);
    const descriptor = body?.environment && typeof body.environment === "object" ? { ...body, ...body.environment } : body;
    const asText = (value) => (typeof value === "string" && value ? value : undefined);
    return {
      reachable: true,
      environmentId: asText(descriptor?.environmentId) ?? asText(descriptor?.id),
      serverVersion: asText(descriptor?.serverVersion) ?? asText(descriptor?.version),
    };
  } catch (error) {
    return { reachable: false, error: `${url}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Only the non-secret, operator-relevant fields of T3's server-runtime.json. */
export function readRuntime(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? { present: false } : { present: false, error: `cannot read ${path}: ${error.message}` };
  }
  try {
    const data = JSON.parse(text);
    return { present: true, fields: Object.fromEntries(RUNTIME_KEYS.filter((key) => ["string", "number"].includes(typeof data?.[key])).map((key) => [key, data[key]])) };
  } catch {
    return { present: false, error: `${path} is not valid JSON` };
  }
}

function connectable(host, port, timeoutMs) {
  return new Promise((resolveProbe) => {
    const socket = connect({ host, port });
    const done = (value) => {
      socket.destroy();
      resolveProbe(value);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function bindable(host, port) {
  return new Promise((resolveProbe) => {
    const server = createServer();
    server.once("error", () => resolveProbe(false));
    server.listen({ host, port, exclusive: true }, () => server.close(() => resolveProbe(true)));
  });
}

/** Free means nothing answers on the port and it can be bound: a wildcard listener answers a connect even where a bind would pass. */
export async function portIsFree({ host, port, timeoutMs = 1000 }) {
  assertResearchPort(port);
  if (await connectable(host, port, timeoutMs)) return false;
  return bindable(host, port);
}

/** Heuristic: hides URL queries/fragments that look like credentials and key=value secrets. The log itself stays private (0600). */
export function redactLine(line) {
  return line
    .replace(/(https?:\/\/[^\s"'<>]*)/g, (url) => (/token|pair|secret|code|bootstrap|credential/i.test(url) ? url.replace(/[?#].*$/, "?<redacted>") : url))
    .replace(/\b(token|secret|code|password|credential|bearer)(["']?\s*[=:]\s*["']?)[^\s"'&,}]+/gi, "$1$2<redacted>")
    .replace(/\bBearer\s+[^\s"'&,}]+/gi, "Bearer <redacted>");
}
