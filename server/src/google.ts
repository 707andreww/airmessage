import type { Env, Setup } from "./config.js";
import { HttpError, sha256url } from "./util.js";

export const redirectUri = (env: Env) => `${env.publicUrl}/auth/google/callback`;

export function authUrl(env: Env, setup: Setup, p: { state: string; nonce: string; verifier: string }): string {
  const q = new URLSearchParams({
    client_id: setup.googleClientId,
    redirect_uri: redirectUri(env),
    response_type: "code",
    scope: "openid email",
    state: p.state,
    nonce: p.nonce,
    code_challenge: sha256url(p.verifier),
    code_challenge_method: "S256",
    prompt: "select_account",
    login_hint: setup.ownerEmail,
  });
  return `${env.googleAuthUrl}?${q}`;
}

async function tokenRequest(env: Env, body: Record<string, string>) {
  const res = await fetch(env.googleTokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(10_000),
  });
  return { ok: res.ok, json: (await res.json().catch(() => ({}))) as Record<string, string> };
}

/** Returns the verified Google email. The ID token comes straight from Google over TLS, so its claims are checked, not its signature. */
export async function exchange(env: Env, setup: Setup, code: string, verifier: string, nonce: string): Promise<string> {
  const { ok, json } = await tokenRequest(env, {
    code,
    client_id: setup.googleClientId,
    client_secret: setup.googleClientSecret,
    redirect_uri: redirectUri(env),
    grant_type: "authorization_code",
    code_verifier: verifier,
  });
  if (!ok || !json.id_token) throw new HttpError(502, `Google rejected the sign-in (${json.error ?? "no reason given"})`);
  const claims = JSON.parse(Buffer.from(json.id_token.split(".")[1] ?? "", "base64url").toString());
  const valid =
    claims.aud === setup.googleClientId &&
    ["https://accounts.google.com", "accounts.google.com"].includes(claims.iss) &&
    claims.exp * 1000 > Date.now() &&
    claims.nonce === nonce &&
    claims.email_verified === true;
  if (!valid) throw new HttpError(403, "Google's sign-in response did not check out");
  return String(claims.email).toLowerCase();
}

/** Sends a deliberately bad code. Google answers invalid_client only when the ID or secret is wrong. */
export async function checkCredentials(env: Env, id: string, secret: string): Promise<string | null> {
  const { json } = await tokenRequest(env, {
    code: "airmessage-setup-check",
    client_id: id,
    client_secret: secret,
    redirect_uri: redirectUri(env),
    grant_type: "authorization_code",
  });
  if (json.error === "invalid_client" || json.error === "unauthorized_client")
    return "Google doesn't recognize that client ID and secret pair";
  if (json.error === "redirect_uri_mismatch")
    return `Add ${redirectUri(env)} as an authorized redirect URI in Google Cloud`;
  return null;
}
