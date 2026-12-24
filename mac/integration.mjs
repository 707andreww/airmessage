// Runs the real Mac app against the real server, using a made-up Messages database.
//   node mac/integration.mjs path/to/AirMessage.app   (a Debug build)
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PIN, OWNER, browser, fakeGoogle, freshDatabase, linkMac, start } from "../server/test/harness.mjs";

const dir = mkdtempSync(join(tmpdir(), "am-int-"));
const file = join(dir, "chat.db");
const sql = (s) => execFileSync("sqlite3", [file], { input: s });
const apple = (ms) => `${BigInt(ms - 978307200000) * 1000000n}`;
const now = Date.now();
sql(`PRAGMA journal_mode=WAL;
CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, is_from_me INTEGER DEFAULT 0,
  date INTEGER, date_delivered INTEGER DEFAULT 0, date_read INTEGER DEFAULT 0, is_read INTEGER DEFAULT 1, service TEXT DEFAULT 'iMessage', error INTEGER DEFAULT 0,
  item_type INTEGER DEFAULT 0, group_title TEXT, associated_message_guid TEXT, associated_message_type INTEGER DEFAULT 0, balloon_bundle_id TEXT, subject TEXT,
  cache_has_attachments INTEGER DEFAULT 0, associated_message_emoji TEXT, thread_originator_guid TEXT, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0);
CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, display_name TEXT, style INTEGER, service_name TEXT);
CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER, is_sticker INTEGER DEFAULT 0);
CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
INSERT INTO handle VALUES (1,'+15550001111','iMessage');
INSERT INTO chat VALUES (1,'any;-;+15550001111','+15550001111','',45,'iMessage');
INSERT INTO chat_handle_join VALUES (1,1);
WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1000)
  INSERT INTO message (ROWID,guid,text,handle_id,date) SELECT i,'old'||i,'Message '||i,1,${apple(now - 86400000)}+i*1000000000 FROM n;
INSERT INTO chat_message_join SELECT 1,ROWID,date FROM message;`);
execFileSync("sips", ["-s", "format", "heic", "mac/AirMessage/Assets.xcassets/AppIcon.appiconset/512.png", "--out", join(dir, "photo.heic")]);

const google = await fakeGoogle(), database = await freshDatabase(), srv = await start({ google }), b = browser(srv.base);
let app;
const until = async (what, check, seconds = 20) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) if (await check()) return console.log("ok", what);
  throw new Error(`timed out: ${what}`);
};
const shot = (name) => { try { execFileSync("screencapture", ["-x", name]); } catch (e) { console.log("no screenshot:", e.message); } };
const launch = (env) => { app = spawn(`${process.argv[2]}/Contents/MacOS/AirMessage`, { env: { ...process.env, ...env }, stdio: "inherit" }); };
const quit = () => new Promise((r) => { app.on("exit", r); app.kill(); });
try {
  launch({ AIRMESSAGE_DB: file });
  await new Promise((r) => setTimeout(r, 5000));
  assert.equal(app.exitCode, null, "the app stays open before it's linked");
  shot("mac-welcome.png");
  await quit();

  assert.equal((await b.json("/api/setup", { method: "POST", body: { pin: PIN, mongoUrl: database.url, googleClientId: "c", googleClientSecret: "good-secret", ownerEmail: OWNER } })).status, 200);
  await b.signIn();
  const link = await linkMac(srv.base, b, "CI Mac");
  const { token } = await (await link.exchange(link.verifier)).json();
  launch({ AIRMESSAGE_DB: file, AIRMESSAGE_TOKEN: token, AIRMESSAGE_SERVER: srv.base });
  const boot = () => b.json("/api/bootstrap");
  const page = async () => (await b.json("/api/messages?chat=dm:%2B15550001111")).messages;
  await until("the Mac connects", async () => (await boot()).mac?.online);
  await until("only the last 5 messages are copied", async () => (await boot()).progress === 1 && (await b.json("/api/messages?peek=1&chat=dm:%2B15550001111")).messages.length >= 5);
  assert.equal((await boot()).chats[0].replied, false);
  await page();
  await until("opening it brings all 1000", async () => (await b.json(`/api/messages?chat=dm:%2B15550001111&before=${now - 86400000 + 2000}`)).messages[0]?.guid === "old1");
  assert.equal((await b.json("/api/search?q=message%20777")).results[0].guid, "old777");
  console.log("ok search finds an old message on the Mac");

  sql(`BEGIN; INSERT INTO message (ROWID,guid,text,handle_id,date,is_read,cache_has_attachments) VALUES (1001,'new1','live one',1,${apple(Date.now())},0,1);
    INSERT INTO chat_message_join VALUES (1,1001,${apple(Date.now())});
    INSERT INTO attachment VALUES (1,'att1','${join(dir, "photo.heic")}','image/heic','photo.heic',9,0); INSERT INTO message_attachment_join VALUES (1001,1); COMMIT;`);
  await until("a new message arrives live", async () => (await page()).at(-1).text === "live one", 6);
  assert.equal((await boot()).chats[0].unread, 1);
  sql(`UPDATE message SET is_read=1, text='edited', date_edited=${apple(Date.now())} WHERE ROWID=1001;`);
  await until("an edit follows it", async () => (await page()).at(-1).text === "edited", 6);

  const photo = await b.req("/api/attachments/att1");
  assert.equal(photo.headers.get("content-type"), "image/jpeg");
  assert.equal(Buffer.from(await photo.arrayBuffer()).subarray(0, 2).toString("hex"), "ffd8");
  console.log("ok a HEIC photo arrives as a JPEG");
  assert.equal((await b.req("/api/attachments/nope")).status, 404);

  await b.json("/api/send", { method: "POST", body: { chat: "dm:+15550001111", text: "hi" } });
  await until("the Mac takes the send job", async () => (await boot()).outbox[0]?.status !== "queued", 5);
  shot("mac-linked.png");
  await b.json("/api/mac", { method: "DELETE" });
  await new Promise((r) => setTimeout(r, 6000));
  assert.equal(app.exitCode, null);
  shot("mac-unlinked.png");
} catch (e) {
  shot("mac-failed.png");
  console.error(e);
  process.exitCode = 1;
} finally {
  await quit();
  await srv.app.close();
  await database.drop();
  google.close();
  process.exit();
}
