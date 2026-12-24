import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { statSync } from "node:fs";
import WebSocket from "ws";
import { OWNER, PIN, browser, chat, fakeGoogle, freshDatabase, linkMac, macClient, msg, start } from "./harness.mjs";

let google, database, srv, b, mac;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
before(async () => {
  google = await fakeGoogle();
  database = await freshDatabase();
  srv = await start({ google });
  b = browser(srv.base);
});
after(async () => {
  mac?.ws.terminate();
  await srv.app.close();
  google.close();
  await database.drop();
});
const setup = (o = {}) => b.json("/api/setup", { method: "POST", body: { pin: PIN, mongoUrl: database.url, googleClientId: "cid", googleClientSecret: "good-secret", ownerEmail: "Owner@Example.com", ...o } });

test("setup needs the PIN, real credentials and a working database", async () => {
  assert.equal((await b.json("/api/state")).ready, false);
  assert.equal((await b.json("/api/bootstrap")).status, 401);
  assert.equal((await setup({ pin: "nope" })).status, 403);
  assert.match((await setup({ googleClientSecret: "bad" })).error, /client ID and secret/);
  assert.match((await setup({ mongoUrl: "postgres://x" })).error, /mongodb\+srv/);
  assert.match((await setup({ mongoUrl: "mongodb+srv://u:<db_password>@x.mongodb.net" })).error, /real password/);
  assert.match((await setup({ mongoUrl: "mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=300" })).error, /Network Access/);
  assert.equal((await b.json("/api/state")).ready, false);
  assert.equal((await setup()).status, 200);
  assert.equal((await setup()).status, 404, "setup closes for good");
  assert.equal(statSync(`${srv.dataDir}/config.json`).mode & 0o777, 0o600);
});

test("only the owner's verified Google account gets in", async () => {
  google.email = "stranger@example.com";
  assert.equal(await b.signIn(), "/?signin=denied");
  google.email = OWNER;
  google.verified = false;
  assert.equal(await b.signIn(), "/?signin=failed");
  google.verified = true;
  assert.equal((await b.json("/api/bootstrap")).status, 401);
  // A callback started in one browser can't finish in another.
  const other = browser(srv.base);
  const back = (await fetch((await other.req("/auth/google")).headers.get("location"), { redirect: "manual" })).headers.get("location");
  assert.equal((await b.req(back)).headers.get("location"), "/?signin=expired");
  assert.equal(await b.signIn(), "/");
  assert.equal((await b.json("/api/bootstrap")).owner, OWNER);
});

test("other sites can't use the owner's cookie", async () => {
  assert.equal((await b.json("/api/send", { method: "POST", body: { to: "5550001111", text: "x" }, headers: { origin: "https://evil.example" } })).status, 403);
  const ws = new WebSocket(`${srv.base.replace("http", "ws")}/api/ws`, { headers: { cookie: b.cookie(), origin: "https://evil.example" } });
  await assert.rejects(new Promise((r, j) => { ws.on("open", r); ws.on("error", j); }), /403/);
});

test("the Mac links with a one-time code tied to its own secret", async () => {
  const bad = await linkMac(srv.base, b);
  assert.match(bad.redirect, /^airmessage:\/\/authorized\?/);
  assert.equal((await bad.exchange("wrong")).status, 403);
  assert.equal((await bad.exchange(bad.verifier)).status, 403, "a failed try burns the code");
  const good = await linkMac(srv.base, b);
  const { token } = await (await good.exchange(good.verifier)).json();
  mac = macClient(srv.base, token);
  await mac.open();
  await sleep(100);
  assert.equal((await b.json("/api/bootstrap")).mac.online, true);
});

test("messages, reactions and unread counts arrive and repeat safely", async () => {
  const web = new WebSocket(`${srv.base.replace("http", "ws")}/api/ws`, { headers: { cookie: b.cookie(), origin: srv.base } });
  const events = [];
  web.on("message", (d) => events.push(JSON.parse(d)));
  await new Promise((r) => web.on("open", r));
  const first = msg({ guid: "m1", text: "now 50% off (really)", date: Date.now() - 1000 });
  const react = msg({ guid: "r1", fromMe: true, reaction: { target: "m1", type: "love", emoji: null, removed: false } });
  const batch = { chats: [chat()], handles: [{ id: "+15550001111", name: "Sam", avatar: null, avatarVersion: null }], messages: [first, react, msg({ guid: "m2", replyTo: "m1", isRead: true })] };
  assert.equal((await mac.ingest(batch)).status, 200);
  assert.equal((await mac.ingest(batch)).status, 200);
  const { messages } = await b.json("/api/messages?chat=dm:%2B15550001111");
  assert.deepEqual(messages.map((m) => m.guid), ["m1", "m2"]);
  assert.equal(messages[0].text, "now 50% off (really)");
  assert.equal(messages[0].reactions[0].type, "love");
  assert.equal(messages[1].replyPreview.guid, "m1");
  assert.equal((await b.json("/api/bootstrap")).chats[0].unread, 1);
  await b.json("/api/read", { method: "POST", body: { chat: "dm:+15550001111" } });
  assert.equal((await b.json("/api/bootstrap")).chats[0].unread, 0);
  // An older "removed" arriving late, as it does in a backfill, must not win.
  await mac.ingest({ backfill: true, messages: [{ ...react, guid: "r0", date: 5, reaction: { ...react.reaction, removed: true } }] });
  assert.equal((await b.json("/api/messages?chat=dm:%2B15550001111")).messages[0].reactions.length, 1);
  assert.equal((await b.json("/api/search?q=50%25")).results.length, 1);
  assert.equal((await b.json("/api/search?q=5.%25")).results.length, 0);
  assert.equal((await b.json("/api/search?q=OFF%20(")).results.length, 1);
  assert.ok(events.some((e) => e.type === "messages" && e.messages.length === 2));
  assert.ok(events.some((e) => e.type === "refresh"), "names that arrive with messages reach open tabs");
  web.terminate();
});

test("a sent message goes to the Mac and its placeholder clears", async () => {
  const { id } = await b.json("/api/send", { method: "POST", body: { chat: "dm:+15550001111", text: "yo" } });
  const job = await mac.next("send");
  assert.equal(job.id, id);
  assert.equal(job.chatGuid, "any;-;+15550001111");
  mac.send({ type: "ack", id, ok: true });
  await sleep(100);
  assert.equal((await b.json("/api/bootstrap")).outbox[0].status, "sent");
  await mac.ingest({ messages: [msg({ fromMe: true, text: "yo", isRead: true })] });
  assert.equal((await b.json("/api/bootstrap")).outbox.length, 0);
});

test("failed sends can be retried, and queued ones wait for the Mac", async () => {
  const { id } = await b.json("/api/send", { method: "POST", body: { to: "(555) 000-2222", text: "new" } });
  const job = await mac.next("send");
  assert.equal(job.recipient, "+15550002222");
  mac.send({ type: "ack", id, ok: false, error: "nope" });
  await sleep(100);
  const retry = await b.json(`/api/outbox/${id}/retry`, { method: "POST", body: {} });
  assert.equal((await mac.next("send")).id, retry.id);
  assert.equal((await b.json(`/api/outbox/${retry.id}`, { method: "DELETE" })).status, 409);
  await mac.ingest({ chats: [chat({ id: "dm:+15550002222", guid: "any;-;+15550002222", identifier: "+15550002222" })], messages: [msg({ chatId: "dm:+15550002222", fromMe: true, text: "new" })] });
  assert.equal((await b.json("/api/bootstrap")).outbox.length, 0);
});

test("attachments are pulled from the Mac once, then cached", async () => {
  const wait = Promise.all([1, 2].map(() => b.req("/api/attachments/att-1", { headers: { range: "bytes=1-3" } })));
  await mac.next("attachment");
  const put = await fetch(`${srv.base}/api/mac/attachments/att-1`, { method: "PUT", headers: { ...mac.auth, "content-type": "application/octet-stream", "x-name": "a%20b.png", "x-mime": "image/png" }, body: "PNGDATA" });
  assert.equal(put.status, 200);
  for (const r of await wait) {
    assert.equal(r.status, 206);
    assert.equal(await r.text(), "NGD");
  }
  await fetch(`${srv.base}/api/mac/attachments/att-2`, { method: "PUT", headers: { ...mac.auth, "content-type": "application/octet-stream", "x-name": "x.svg", "x-mime": "image/svg+xml" }, body: "<svg/>" });
  const svg = await b.req("/api/attachments/att-2");
  assert.equal(svg.headers.get("content-type"), "application/octet-stream");
  assert.match(svg.headers.get("content-disposition"), /^attachment/);
  const missing = b.req("/api/attachments/gone");
  await mac.next("attachment");
  mac.send({ type: "attachment-failed", guid: "gone", error: "Still in iCloud" });
  assert.equal((await missing).status, 404);
});

test("files sent from the browser reach the Mac", async () => {
  const { id } = await b.json("/api/send-file?chat=dm:%2B15550001111", { method: "POST", raw: "FILE", headers: { "content-type": "application/octet-stream", "x-name": "p.png", "x-mime": "image/png" } });
  assert.equal((await mac.next("send")).fileName, "p.png");
  const r = await fetch(`${srv.base}/api/mac/outgoing/${id}`, { headers: mac.auth });
  assert.equal(await r.text(), "FILE");
  mac.send({ type: "ack", id, ok: true });
});

test("unlinking and signing out cut access", async () => {
  const closed = new Promise((r) => mac.ws.on("close", r));
  await b.json("/api/mac", { method: "DELETE" });
  await closed;
  assert.equal((await mac.ingest({ messages: [] })).status, 401);
  await b.json("/api/signout-everywhere", { method: "POST", body: {} });
  assert.equal((await b.json("/api/bootstrap")).status, 401);
});

test("five wrong PINs lock setup, even for the right one", async () => {
  const s = await start({ google });
  const x = browser(s.base);
  const pin = (p) => x.json("/api/setup/pin", { method: "POST", body: { pin: p } });
  for (let i = 0; i < 5; i++) assert.equal((await pin("0")).status, 403);
  assert.equal((await pin(PIN)).status, 429);
  await s.app.close();
});
