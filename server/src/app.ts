import { createReadStream } from "node:fs";
import { rename } from "node:fs/promises";
import type { Readable } from "node:stream";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import type { WebSocket } from "ws";
import { loadSetup, saveSetup, type Env, type Setup } from "./config.js";
import { connect, explain, type Db } from "./db.js";
import { Files, sendFile } from "./files.js";
import { authUrl, checkCredentials, exchange, redirectUri } from "./google.js";
import { Hub } from "./hub.js";
import { Store, type Batch } from "./store.js";
import { ExpiringMap, HttpError, safeEqual, sha256, sha256url, str, token } from "./util.js";

const SESSION_MS = 60 * 24 * 3600_000;
const MAX_PIN_FAILS = 5;
const PIN_LOCK_MS = 15 * 60_000;
const MAX_UPLOAD = 100 * 1024 ** 2;

interface Live { setup: Setup; db: Db; store: Store; files: Files }
interface MacRequest { challenge: string; name: string; state: string }
interface OAuth { nonce: string; verifier: string; mac: MacRequest | null }

export async function buildApp(env: Env) {
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "warn" }, bodyLimit: 25 * 1024 ** 2, trustProxy: true });
  const https = env.publicUrl.startsWith("https:");
  const origin = new URL(env.publicUrl).origin;
  const sessionCookie = https ? "__Host-am" : "am";
  const oauthCookie = https ? "__Host-am-oauth" : "am-oauth";
  const cookieOpts = { path: "/", httpOnly: true, secure: https, sameSite: "lax" as const };
  const hub = new Hub();
  const oauth = new ExpiringMap<OAuth>(10 * 60_000);
  const grants = new ExpiringMap<MacRequest & { session: string }>(10 * 60_000);
  const codes = new ExpiringMap<{ challenge: string; name: string }>(2 * 60_000);
  let live: Live | null = null;

  async function goLive(setup: Setup) {
    const db = await connect(setup.mongoUrl);
    try {
      const files = new Files(db, env.dataDir, env.cacheLimitBytes);
      await files.init();
      live = { setup, db, store: new Store(db, env.mongoLimitBytes), files };
    } catch (err) {
      await db.close();
      throw err;
    }
  }
  const saved = loadSetup(env);
  if (saved) await goLive(saved);

  await app.register(cookie);
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });
  await app.register(fastifyStatic, { root: env.webDir, wildcard: false, setHeaders: (res, path) => {
    res.header("cache-control", path.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache");
  } });
  app.addContentTypeParser("application/octet-stream", { bodyLimit: MAX_UPLOAD }, (_req, body, done) => done(null, body));

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff").header("referrer-policy", "no-referrer").header("x-frame-options", "DENY");
    reply.header("content-security-policy",
      `default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self' ${origin.replace(/^http/, "ws")}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    if (https) reply.header("strict-transport-security", "max-age=31536000");
  });
  // Browsers always send Origin on writes and socket upgrades, so another site can't act through the owner's cookie.
  app.addHook("onRequest", async (req) => {
    const guarded = !["GET", "HEAD"].includes(req.method) || req.headers.upgrade;
    if (guarded && !req.url.startsWith("/api/mac/") && req.headers.origin !== origin)
      throw new HttpError(403, `Open AirMessage at ${origin}`);
  });
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const code = err.statusCode ?? 500;
    if (code >= 500) console.error(`${req.method} ${req.url.split("?")[0]}:`, err.message);
    reply.code(code).send({ error: code === 500 ? "Something broke on the server" : err.message });
  });

  const ready = (): Live => {
    if (!live) throw new HttpError(409, "AirMessage isn't set up yet");
    return live;
  };

  async function session(req: FastifyRequest): Promise<string | null> {
    const raw = req.cookies[sessionCookie];
    if (!live || !raw) return null;
    const hash = sha256(raw);
    return (await live.db.sessions.findOne({ _id: hash, expiresAt: { $gt: new Date() } })) ? hash : null;
  }
  async function owner(req: FastifyRequest) {
    const s = await session(req);
    if (!s) throw new HttpError(401, "Sign in first");
    return s;
  }
  async function device(req: FastifyRequest): Promise<string> {
    const raw = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const found = raw && (await ready().db.devices.findOneAndUpdate({ tokenHash: sha256(raw) }, { $set: { lastSeen: Date.now() } }));
    if (!found) throw new HttpError(401, "This Mac isn't authorized");
    return found._id;
  }

  // ---- Setup ----
  let pinFails = 0;
  let lockedUntil = 0;
  function checkPin(pin: unknown) {
    if (live) throw new HttpError(404, "Setup is already finished");
    if (!env.setupPin) throw new HttpError(503, "The server has no SETUP_PIN. Run the deploy script again");
    if (Date.now() < lockedUntil) throw new HttpError(429, "Too many wrong PINs. Try again in 15 minutes");
    if (typeof pin === "string" && safeEqual(pin.trim(), env.setupPin)) return void (pinFails = 0);
    if (++pinFails >= MAX_PIN_FAILS) {
      pinFails = 0;
      lockedUntil = Date.now() + PIN_LOCK_MS;
    }
    throw new HttpError(403, "That PIN isn't right");
  }

  app.get("/api/state", async (req) => ({
    ready: live !== null,
    signedIn: (await session(req)) !== null,
    ...(live ? {} : { redirectUri: redirectUri(env) }),
  }));

  app.post<{ Body: { pin?: string } }>("/api/setup/pin", async (req) => {
    checkPin(req.body?.pin);
    return { ok: true };
  });

  let finishing = false;
  app.post<{ Body: Record<string, unknown> }>("/api/setup", async (req) => {
    const b = req.body ?? {};
    checkPin(b.pin);
    if (finishing) throw new HttpError(409, "Setup is already running");
    finishing = true;
    try {
      const mongoUrl = str(b.mongoUrl, "MongoDB connection string");
      if (!/^mongodb(\+srv)?:\/\//.test(mongoUrl)) throw new HttpError(400, "The connection string should start with mongodb+srv://");
      if (/<[^>]*>/.test(mongoUrl)) throw new HttpError(400, "Replace the <db_password> part of the connection string with the real password");
      const setup: Setup = {
        mongoUrl,
        googleClientId: str(b.googleClientId, "Google client ID"),
        googleClientSecret: str(b.googleClientSecret, "Google client secret"),
        ownerEmail: str(b.ownerEmail, "Owner email", 320).toLowerCase(),
      };
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(setup.ownerEmail)) throw new HttpError(400, "That owner email doesn't look right");
      const problem = await checkCredentials(env, setup.googleClientId, setup.googleClientSecret).catch(() => {
        throw new HttpError(502, "The server couldn't reach Google to check those credentials");
      });
      if (problem) throw new HttpError(400, problem);
      await goLive(setup).catch((err) => {
        throw new HttpError(400, explain(err));
      });
      try {
        saveSetup(env, setup);
      } catch (err) {
        await live?.db.close();
        live = null;
        throw err;
      }
      return { ok: true };
    } finally {
      finishing = false;
    }
  });

  // ---- Google sign-in ----
  function startGoogle(reply: FastifyReply, mac: MacRequest | null) {
    const state = token(), nonce = token(), verifier = token(48);
    oauth.set(state, { nonce, verifier, mac });
    return reply.setCookie(oauthCookie, state, { ...cookieOpts, maxAge: 600 }).redirect(authUrl(env, ready().setup, { state, nonce, verifier }));
  }
  app.get("/auth/google", async (_req, reply) => startGoogle(reply, null));

  app.get<{ Querystring: Record<string, string> }>("/auth/mac", async (req, reply) =>
    startGoogle(reply, {
      challenge: str(req.query.challenge, "challenge", 100),
      name: str(req.query.name, "name", 100),
      state: str(req.query.state, "state", 100),
    }));

  app.get<{ Querystring: Record<string, string> }>("/auth/google/callback", async (req, reply) => {
    const { state = "", code } = req.query;
    const flow = oauth.take(state);
    const cookieState = req.cookies[oauthCookie];
    reply.clearCookie(oauthCookie, cookieOpts);
    if (!flow || cookieState !== state) return reply.redirect("/?signin=expired");
    if (!code) return reply.redirect("/?signin=cancelled");
    const { setup, db } = ready();
    let email: string;
    try {
      email = await exchange(env, setup, code, flow.verifier, flow.nonce);
    } catch (err) {
      console.error("Google sign-in failed:", (err as Error).message);
      return reply.redirect("/?signin=failed");
    }
    if (email !== setup.ownerEmail) return reply.redirect("/?signin=denied");
    const raw = token();
    const now = Date.now();
    await db.sessions.insertOne({ _id: sha256(raw), userAgent: (req.headers["user-agent"] ?? "").slice(0, 300), createdAt: now, expiresAt: new Date(now + SESSION_MS) });
    reply.setCookie(sessionCookie, raw, { ...cookieOpts, maxAge: SESSION_MS / 1000 });
    if (!flow.mac) return reply.redirect("/");
    const grant = token();
    grants.set(grant, { ...flow.mac, session: sha256(raw) });
    return reply.redirect(`/?authorize=${grant}`);
  });

  app.post("/api/signout", async (req, reply) => {
    const s = await owner(req);
    await ready().db.sessions.deleteOne({ _id: s });
    hub.dropWeb(s);
    return reply.clearCookie(sessionCookie, cookieOpts).send({ ok: true });
  });

  app.post("/api/signout-everywhere", async (req, reply) => {
    await owner(req);
    await ready().db.sessions.deleteMany({});
    hub.dropWeb();
    return reply.clearCookie(sessionCookie, cookieOpts).send({ ok: true });
  });

  // ---- Linking the Mac. The grant only exists after a fresh Google sign-in started by the Mac app. ----
  const grantFor = async (req: FastifyRequest<{ Params: { id: string } }>) => {
    const s = await owner(req);
    const g = grants.get(req.params.id);
    if (!g || g.session !== s) throw new HttpError(404, "This request expired. Press Connect in the Mac app again");
    return g;
  };
  app.get<{ Params: { id: string } }>("/api/grants/:id", async (req) => ({ name: (await grantFor(req)).name }));
  app.post<{ Params: { id: string } }>("/api/grants/:id/approve", async (req) => {
    const g = await grantFor(req);
    grants.take(req.params.id);
    const code = token();
    codes.set(code, { challenge: g.challenge, name: g.name });
    return { redirect: `airmessage://authorized?${new URLSearchParams({ code, state: g.state })}` };
  });

  app.post<{ Body: { code?: string; verifier?: string } }>("/api/mac/token", async (req) => {
    const { db } = ready();
    const c = codes.take(str(req.body?.code, "code"));
    if (!c || !safeEqual(sha256url(str(req.body?.verifier, "verifier")), c.challenge)) throw new HttpError(403, "That code is no longer valid");
    const raw = token(), id = token(9), now = Date.now();
    // One Mac at a time: linking a new one retires the old one.
    await db.devices.deleteMany({});
    hub.dropMac();
    await db.devices.insertOne({ _id: id, name: c.name, tokenHash: sha256(raw), createdAt: now, lastSeen: now, info: {} });
    hub.broadcast({ type: "refresh" });
    return { token: raw, deviceId: id };
  });

  // ---- Mac connection ----
  const outboxChanged = async () => hub.broadcast({ type: "outbox", outbox: await ready().store.outbox() });

  async function flushOutbox(reconnected = false) {
    if (!hub.macOnline) return;
    // The Mac remembers the IDs it has handled, so repeating an unconfirmed send never sends it twice.
    const jobs = await ready().store.claimOutbox(reconnected);
    for (const { _id, chatGuid, recipient, service, text, fileName } of jobs) hub.toMac({ type: "send", id: _id, chatGuid, recipient, service, text, fileName });
    if (jobs.length) await outboxChanged();
  }

  function keepAlive(ws: WebSocket) {
    let alive = true;
    ws.on("pong", () => (alive = true));
    ws.on("error", () => ws.terminate());
    const t = setInterval(() => {
      if (!alive) return ws.terminate();
      alive = false;
      ws.ping();
    }, 20_000);
    ws.on("close", () => clearInterval(t));
  }

  app.get("/api/mac/ws", { websocket: true, preValidation: async (req) => void ((req as any).deviceId = await device(req)) }, (ws, req) => {
    const id = (req as any).deviceId as string;
    keepAlive(ws);
    hub.attachMac(id, ws);
    ws.on("close", () => hub.detachMac(ws));
    ws.on("message", async (data) => {
      try {
        const m = JSON.parse(data.toString());
        const { db } = ready();
        await db.devices.updateOne({ _id: id }, { $set: { lastSeen: Date.now() } });
        if (m.type === "hello") {
          await db.devices.updateOne({ _id: id }, { $set: { info: m.info ?? {} } });
          await flushOutbox(true);
        } else if (m.type === "ack") {
          await db.outbox.updateOne({ _id: String(m.id), status: "sending" }, { $set: { status: m.ok ? "sent" : "failed", error: m.error || null } });
          if (m.ok) await ready().files.removeOutgoing(m.id);
          await outboxChanged();
        } else if (m.type === "open-failed") {
          hub.loading.delete(String(m.chat));
          hub.broadcast({ type: "history", chat: m.chat, done: true, error: m.error || "Your Mac couldn't load the rest" });
        } else if (m.type === "attachment-failed") hub.settle(m.guid, m.error || "That file isn't on your Mac");
      } catch (err) {
        console.error("bad message from the Mac:", (err as Error).message);
      }
    });
    if (ws.readyState !== ws.OPEN) hub.detachMac(ws);
  });

  app.post<{ Body: Batch }>("/api/mac/ingest", async (req) => {
    await device(req);
    const { store } = ready();
    const batch = req.body;
    const { guids, matched } = await store.ingest(batch);
    if (typeof batch.progress === "number") hub.progress = batch.progress;
    let room = true;
    if (batch.messages?.length) room = await store.trim(hub.loading);
    if (batch.load) {
      const { chat, done } = batch.load;
      // A conversation too big to fit stays partly loaded, so opening it later tries again.
      if (done && room) await store.loaded(chat);
      if (done || !room) hub.loading.delete(chat);
      hub.broadcast({ type: "history", chat, done: done || !room, ...(room ? {} : { error: "The rest of this conversation doesn't fit in your storage limit. It's all still on your Mac" }) });
    } else if (batch.backfill) hub.broadcast({ type: "sync", progress: hub.progress });
    else if (guids.length) {
      const messages = await store.messagesByGuid(guids);
      const chats = (await Promise.all([...new Set(messages.map((m) => m.chatId as string))].map((id) => store.chats(id)))).flat();
      hub.broadcast({ type: "messages", messages, chats, matched });
    }
    if (batch.chats?.length || batch.handles?.length) hub.broadcast({ type: "refresh" });
    return { ok: true, stop: !room };
  });
  app.post<{ Body: { id?: string; hits?: unknown[] } }>("/api/mac/results", async (req) => {
    await device(req);
    hub.answer(str(req.body?.id, "id"), Array.isArray(req.body.hits) ? req.body.hits.slice(0, 60) : []);
    return { ok: true };
  });
  app.post("/api/mac/clear", async (req) => {
    await device(req);
    const { db, files, store } = ready();
    hub.loading.clear();
    hub.progress = 0;
    await db.clear();
    await files.clear();
    hub.broadcast({ type: "cleared" });
    return store.usage();
  });

  const header = (req: FastifyRequest, name: string) => {
    try {
      return decodeURIComponent(String(req.headers[name] ?? "")).slice(0, 300);
    } catch {
      throw new HttpError(400, `Bad ${name} header`);
    }
  };
  app.put<{ Params: { guid: string } }>("/api/mac/attachments/:guid", { bodyLimit: MAX_UPLOAD }, async (req) => {
    await device(req);
    await ready().files.saveAttachment(req.params.guid, header(req, "x-name") || "file", header(req, "x-mime") || "application/octet-stream", req.body as Readable);
    hub.settle(req.params.guid);
    return { ok: true };
  });
  app.get<{ Params: { id: string } }>("/api/mac/outgoing/:id", async (req, reply) => {
    await device(req);
    return reply.header("content-type", "application/octet-stream").send(createReadStream(ready().files.outgoingPath(req.params.id)));
  });

  // ---- Browser ----
  app.get("/api/ws", { websocket: true, preValidation: async (req) => void ((req as any).session = await owner(req)) }, (ws, req) => {
    keepAlive(ws);
    hub.addWeb(ws, (req as any).session);
  });

  app.get("/api/bootstrap", async (req) => {
    await owner(req);
    const { store, db, setup } = ready();
    const [chats, handles, outbox, storage, dev] = await Promise.all([
      store.chats(), store.handles(), store.outbox(), store.usage(),
      db.devices.findOne({}, { projection: { _id: 0, name: 1, createdAt: 1, lastSeen: 1, info: 1 } }),
    ]);
    return { chats, handles, outbox, owner: setup.ownerEmail, mac: dev ? { ...dev, online: hub.macOnline } : null, progress: hub.progress, storage };
  });
  app.get<{ Querystring: { chat?: string; before?: string; peek?: string } }>("/api/messages", async (req) => {
    await owner(req);
    const before = req.query.before ? Number(req.query.before) : null;
    if (before !== null && !Number.isSafeInteger(before)) throw new HttpError(400, "Bad page position");
    const { store } = ready();
    const chat = str(req.query.chat, "chat");
    // Only the last few messages are kept here until you open a conversation. Then the Mac sends all of it.
    // A peek is the browser warming its cache, which shouldn't pull whole conversations over.
    if (!req.query.peek && !hub.loading.has(chat) && (await store.opened(chat)) && hub.macOnline) {
      hub.loading.add(chat);
      hub.toMac({ type: "open", chat });
    }
    const messages = await store.messages(chat, before, 60);
    return { messages, more: messages.length === 60 || hub.loading.has(chat), loading: hub.loading.has(chat) };
  });
  app.get<{ Querystring: { q?: string } }>("/api/search", async (req) => {
    await owner(req);
    const q = str(req.query.q, "Search", 200);
    // The Mac has every message. What's stored here is the fallback for when it's asleep.
    return { results: (await hub.ask<object[]>({ type: "search", q })) ?? (await ready().store.search(q)) };
  });
  app.post<{ Body: { chat?: string } }>("/api/read", async (req) => {
    await owner(req);
    const id = str(req.body?.chat, "chat");
    await ready().store.markRead(id);
    hub.broadcast({ type: "read", chat: id });
    return { ok: true };
  });

  const target = (b: { chat?: string; to?: string; service?: string }) => {
    if (b.chat) return { chatId: str(b.chat, "chat"), recipient: null, service: null };
    let to = str(b.to, "Recipient", 320).toLowerCase();
    if (!to.includes("@")) {
      const digits = to.replace(/\D/g, "");
      if (digits.length < 3) throw new HttpError(400, "Enter a phone number or an email");
      to = to.startsWith("+") ? `+${digits}` : digits.length === 10 ? `+1${digits}` : digits.length === 11 && digits.startsWith("1") ? `+${digits}` : digits;
    }
    return { chatId: null, recipient: to, service: b.service === "SMS" ? "SMS" : "iMessage" };
  };
  app.post<{ Body: { chat?: string; to?: string; service?: string; text?: string } }>("/api/send", async (req) => {
    await owner(req);
    const text = str(req.body?.text, "Message", 20_000);
    const id = token(12);
    await ready().store.queue({ id, ...target(req.body), text, fileName: null, fileMime: null });
    await flushOutbox();
    await outboxChanged();
    return { id };
  });
  app.post<{ Querystring: { chat?: string; to?: string; service?: string } }>("/api/send-file", { bodyLimit: MAX_UPLOAD }, async (req) => {
    await owner(req);
    const id = token(12);
    const { files, store } = ready();
    const to = target(req.query);
    await files.saveOutgoing(id, req.body as Readable);
    try {
      await store.queue({ id, ...to, text: null, fileName: header(req, "x-name") || "file", fileMime: header(req, "x-mime") });
    } catch (err) {
      await files.removeOutgoing(id);
      throw err;
    }
    await flushOutbox();
    await outboxChanged();
    return { id };
  });
  app.post<{ Params: { id: string } }>("/api/outbox/:id/retry", async (req) => {
    await owner(req);
    // A new ID, because the Mac ignores IDs it has already handled.
    const { db, files } = ready();
    const next = token(12);
    const old = await db.outbox.findOneAndDelete({ _id: req.params.id, status: "failed" });
    if (!old) throw new HttpError(404, "Nothing to retry");
    if (old.fileName) await rename(files.outgoingPath(old._id), files.outgoingPath(next));
    await db.outbox.insertOne({ ...old, _id: next, status: "queued", error: null });
    await flushOutbox();
    await outboxChanged();
    return { id: next };
  });
  app.delete<{ Params: { id: string } }>("/api/outbox/:id", async (req) => {
    await owner(req);
    const { deletedCount } = await ready().db.outbox.deleteOne({ _id: req.params.id, status: { $in: ["queued", "failed"] } });
    if (!deletedCount) throw new HttpError(409, "Too late, your Mac is already sending it");
    await ready().files.removeOutgoing(req.params.id);
    await outboxChanged();
    return { ok: true };
  });

  app.get<{ Params: { guid: string } }>("/api/attachments/:guid", async (req, reply) => {
    await owner(req);
    const { files } = ready();
    let f = await files.cached(req.params.guid);
    if (!f) {
      await hub.requestAttachment(req.params.guid);
      f = await files.cached(req.params.guid);
    }
    if (!f) throw new HttpError(404, "That file isn't available");
    return sendFile(req, reply, f);
  });
  app.get<{ Params: { id: string } }>("/api/avatars/:id", async (req, reply) => {
    await owner(req);
    const found = await ready().db.handles.findOne({ _id: req.params.id });
    if (!found?.avatar) throw new HttpError(404, "No photo");
    return reply.header("content-type", "image/jpeg").header("cache-control", "private, max-age=31536000").send(Buffer.from(found.avatar.buffer));
  });
  app.delete("/api/mac", async (req) => {
    await owner(req);
    await ready().db.devices.deleteMany({});
    hub.dropMac();
    hub.broadcast({ type: "refresh" });
    return { ok: true };
  });

  app.get("/healthz", async () => ({ ok: true }));
  app.setNotFoundHandler((req, reply) => {
    if (req.method !== "GET" || req.url.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
    return reply.sendFile("index.html");
  });
  app.addHook("onClose", async () => void (await live?.db.close()));
  return app;
}
