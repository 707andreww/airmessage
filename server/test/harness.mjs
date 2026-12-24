// A stand-in Google, a scripted Mac and a real Postgres database.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import WebSocket from "ws";

const ADMIN = process.env.TEST_DATABASE_URL ?? "postgres://am:am@127.0.0.1:5432/postgres";
export const PIN = "12345678";
export const OWNER = "owner@example.com";

export async function freshDatabase() {
  const name = `am_test_${randomBytes(6).toString("hex")}`;
  const c = new pg.Client(ADMIN);
  await c.connect();
  await c.query(`create database ${name}`);
  await c.end();
  const u = new URL(ADMIN);
  u.pathname = `/${name}`;
  return { url: u.href, drop: async () => {
    const d = new pg.Client(ADMIN);
    await d.connect();
    await d.query(`drop database ${name} with (force)`);
    await d.end();
  } };
}

export async function fakeGoogle() {
  const g = { email: OWNER, verified: true, codes: new Map() };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/auth") {
      const code = randomBytes(8).toString("hex");
      g.codes.set(code, { nonce: url.searchParams.get("nonce"), challenge: url.searchParams.get("code_challenge"), aud: url.searchParams.get("client_id") });
      const back = new URL(url.searchParams.get("redirect_uri"));
      back.search = new URLSearchParams({ code, state: url.searchParams.get("state") });
      return res.writeHead(302, { location: back.href }).end();
    }
    let body = "";
    for await (const c of req) body += c;
    const q = new URLSearchParams(body);
    const send = (status, o) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(o));
    if (q.get("client_secret") !== "good-secret") return send(401, { error: "invalid_client" });
    const c = g.codes.get(q.get("code"));
    if (!c || createHash("sha256").update(q.get("code_verifier")).digest("base64url") !== c.challenge) return send(400, { error: "invalid_grant" });
    const claims = { iss: "https://accounts.google.com", aud: c.aud, exp: Date.now() / 1000 + 600, nonce: c.nonce, email: g.email, email_verified: g.verified };
    send(200, { id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` });
  });
  await new Promise((r) => server.listen(0, r));
  g.base = `http://127.0.0.1:${server.address().port}`;
  g.close = () => server.close();
  return g;
}

export async function start({ port = 18000 + Math.floor(Math.random() * 2000), google, dataDir = mkdtempSync(join(tmpdir(), "am-")), builtinDatabaseUrl = null, webDir } = {}) {
  const { buildApp } = await import("../dist/app.js");
  const { readEnv } = await import("../dist/config.js");
  const base = `http://localhost:${port}`;
  const env = { ...readEnv({ PORT: port, PUBLIC_URL: base, DATA_DIR: dataDir, SETUP_PIN: PIN, GOOGLE_AUTH_URL: `${google.base}/auth`, GOOGLE_TOKEN_URL: `${google.base}/token` }), builtinDatabaseUrl };
  if (webDir) env.webDir = webDir;
  const app = await buildApp(env);
  await app.listen({ port, host: "127.0.0.1" });
  return { app, base, port, dataDir };
}

/** A tiny browser: keeps cookies, sends Origin, follows redirects by hand. */
export function browser(base) {
  const jar = new Map();
  const b = {
    jar,
    cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
    async req(path, { method = "GET", body, headers = {}, raw } = {}) {
      const res = await fetch(new URL(path, base), {
        method, redirect: "manual",
        headers: { origin: base, cookie: b.cookie(), ...(body ? { "content-type": "application/json" } : {}), ...headers },
        body: raw ?? (body ? JSON.stringify(body) : undefined),
      });
      for (const c of res.headers.getSetCookie()) {
        const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
        if (v) jar.set(k, v);
        else jar.delete(k);
      }
      return res;
    },
    async json(path, o) {
      const res = await b.req(path, o);
      return { status: res.status, ...(await res.json()) };
    },
    /** Follows a sign-in to its final location. */
    async signIn(path = "/auth/google") {
      const google = (await b.req(path)).headers.get("location");
      const back = (await fetch(google, { redirect: "manual" })).headers.get("location");
      return (await b.req(back)).headers.get("location");
    },
  };
  return b;
}

export async function linkMac(base, b, name = "Test Mac") {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const landed = await b.signIn(`/auth/mac?${new URLSearchParams({ challenge, name, state: "s1" })}`);
  const grant = new URL(landed, base).searchParams.get("authorize");
  const { redirect } = await b.json(`/api/grants/${grant}/approve`, { method: "POST", body: {} });
  const code = new URL(redirect).searchParams.get("code");
  const exchange = (v) => fetch(`${base}/api/mac/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code, verifier: v }) });
  return { redirect, exchange, verifier };
}

export function macClient(base, token) {
  const received = [], waiters = [];
  const auth = { authorization: `Bearer ${token}` };
  const ws = new WebSocket(`${base.replace("http", "ws")}/api/mac/ws`, { headers: auth });
  ws.on("message", (d) => {
    const m = JSON.parse(d);
    const i = waiters.findIndex((w) => w.type === m.type);
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
    else received.push(m);
  });
  return {
    ws, auth,
    open: () => new Promise((r, j) => { ws.on("open", () => { ws.send(JSON.stringify({ type: "hello", info: { macos: "27" } })); r(); }); ws.on("error", j); }),
    send: (m) => ws.send(JSON.stringify(m)),
    next(type) {
      const i = received.findIndex((m) => m.type === type);
      if (i >= 0) return Promise.resolve(received.splice(i, 1)[0]);
      return new Promise((resolve, reject) => { waiters.push({ type, resolve }); setTimeout(() => reject(new Error(`no ${type}`)), 4000).unref(); });
    },
    ingest: (b) => fetch(`${base}/api/mac/ingest`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(b) }),
  };
}

export const msg = (o) => ({
  guid: randomBytes(6).toString("hex"), chatId: "dm:+15550001111", sender: "+15550001111", fromMe: false, text: "hi", subject: null,
  date: Date.now(), deliveredAt: null, readAt: null, isRead: false, editedAt: null, retracted: false, service: "iMessage", error: 0,
  replyTo: null, itemType: 0, groupTitle: null, balloon: null, attachments: [], reaction: null, ...o,
});
export const chat = (o) => ({ id: "dm:+15550001111", guid: "any;-;+15550001111", identifier: "+15550001111", name: null, isGroup: false, service: "iMessage", participants: ["+15550001111"], ...o });
