import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readBounded } from "./bounded.ts";
import { ResearchError, scrub } from "./errors.ts";
import type { OAuthAccessLevel } from "./schemas.ts";

/** Runs the t3 CLI: injectable so tests never start a real binary. Resolves with stdout. */
export type RunCli = (file: string, args: string[], env: Record<string, string>) => Promise<string>;

export const defaultRunCli: RunCli = (file, args, env) => new Promise((resolve, reject) => {
  execFile(file, args, { env, timeout: 30_000, maxBuffer: 64_000, windowsHide: true }, (error, stdout) => error ? reject(new Error("the t3 command failed")) : resolve(stdout));
});

/**
 * The only place the t3 CLI runs: `auth session issue` against the research base dir, with an environment built from
 * scratch. The Mac thread environment exports T3CODE_HOME=~/.t3, T3CODE_LAN and T3CODE_THREAD_ID, which must never leak in.
 */
export async function issueApproverSession(input: { binary: string; baseDir: string; home: string; path: string; run?: RunCli }): Promise<string> {
  const env = { HOME: input.home, PATH: input.path, T3CODE_HOME: input.baseDir };
  const args = ["auth", "session", "issue", "--base-dir", input.baseDir, "--ttl", "5m", "--label", "openmausbot-research-setup", "--token-only"];
  let out: string;
  try { out = await (input.run ?? defaultRunCli)(input.binary, args, env); } catch {
    throw new ResearchError("setup_failed", "Could not issue an approval session with the t3 command. Check that t3 is installed and the research base folder exists.");
  }
  const token = out.trim().split(/\s+/u).at(-1) ?? "";
  if (!/^[\w.~+/=-]{20,4096}$/u.test(token)) throw new ResearchError("setup_failed", "The t3 command did not print a session token.");
  return token;
}

export interface OAuthResult { accessToken: string; expiresInSeconds: number }
const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/** Headless OAuth 2.1 authorization-code + PKCE against T3's /oauth/mcp endpoints, with the CLI-issued session as approver. */
export async function runMcpOAuth(input: { baseUrl: string; approverToken: string; access: OAuthAccessLevel; fetch?: typeof fetch; timeoutMs?: number }): Promise<OAuthResult> {
  const doFetch = input.fetch ?? globalThis.fetch, timeoutMs = input.timeoutMs ?? 15_000;
  const secrets: string[] = [input.approverToken];
  const fail = (what: string): never => { throw new ResearchError("setup_failed", scrub(`T3 authorization failed at ${what}.`, secrets)); };
  const send = async (path: string, init: { headers: Record<string, string>; body: string }, what: string): Promise<Record<string, unknown>> => {
    let response: Response, text: string;
    try {
      response = await doFetch(`${input.baseUrl}${path}`, { method: "POST", ...init, signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
      const read = await readBounded(response, 200_000);
      if ("tooLarge" in read) return fail(`${what} (reply too large)`);
      text = read.text;
    } catch (error) { if (error instanceof ResearchError) throw error; return fail(what); }
    if (!response.ok) return fail(`${what} (HTTP ${response.status})`);
    try { const parsed = JSON.parse(text) as unknown; if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>; } catch { /* below */ }
    return fail(what);
  };
  const redirect = "http://127.0.0.1:9/cb", resource = `${input.baseUrl}/mcp`;
  const registered = await send("/oauth/mcp/register", { headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "OpenMausBot research", redirect_uris: [redirect], token_endpoint_auth_method: "none" }) }, "registration");
  const clientId = registered.client_id;
  if (typeof clientId !== "string" || !clientId) return fail("registration");
  const verifier = b64u(randomBytes(48)), state = b64u(randomBytes(12));
  secrets.push(verifier);
  const authorization = { response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: b64u(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", state, resource };
  const headers = { authorization: `Bearer ${input.approverToken}`, "content-type": "application/json" };
  const approval = await send("/oauth/mcp/approval", { headers, body: JSON.stringify(authorization) }, "approval");
  if (typeof approval.csrfToken !== "string") return fail("approval");
  const decision = await send("/oauth/mcp/decision", { headers, body: JSON.stringify({ authorization, decision: { _tag: "browser-session", access: input.access, csrfToken: approval.csrfToken } }) }, "decision");
  let code: string | null = null;
  try {
    const target = new URL(String(decision.redirectTo));
    if (target.origin !== new URL(redirect).origin || target.searchParams.get("state") !== state) return fail("decision state");
    code = target.searchParams.get("code");
  } catch { return fail("decision"); }
  if (!code) return fail("decision code");
  secrets.push(code);
  const token = await send("/oauth/mcp/token", { headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId, code_verifier: verifier, resource }).toString() }, "token");
  const accessToken = token.access_token, expires = token.expires_in;
  if (typeof accessToken !== "string" || !/^[\w.~+/=-]{20,4096}$/u.test(accessToken) || typeof expires !== "number" || !(expires > 0)) return fail("token");
  return { accessToken, expiresInSeconds: Math.floor(expires) };
}
