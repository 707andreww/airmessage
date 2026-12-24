import { type Binary, type Collection, MongoClient, MongoServerError } from "mongodb";
import type { MacMessage } from "./store.js";

export interface HandleDoc { _id: string; name: string | null; avatar: Binary | null; avatarVersion: string | null }
export interface ChatDoc {
  _id: string; guid: string; identifier: string; name: string | null; isGroup: boolean; service: string;
  participants: string[]; lastDate: number; webReadAt: number;
}
/** `unread` is stored so the list can count unread messages from a small index. */
export type MessageDoc = Omit<MacMessage, "guid" | "reaction"> & { _id: string; unread: boolean };
export interface ReactionDoc { _id: string; target: string; sender: string; type: string; emoji: string | null; removed: boolean; date: number }
export interface OutboxDoc {
  _id: string; chatId: string | null; chatGuid: string | null; recipient: string | null; service: string | null; text: string | null;
  fileName: string | null; fileMime: string | null; status: "queued" | "sending" | "sent" | "failed"; error: string | null; createdAt: number;
}
export interface DeviceDoc { _id: string; name: string; tokenHash: string; createdAt: number; lastSeen: number; info: object }
export interface SessionDoc { _id: string; userAgent: string; createdAt: number; expiresAt: Date }
export interface FileDoc { _id: string; file: string; mime: string; name: string; size: number; usedAt: number }

export interface Db {
  sessions: Collection<SessionDoc>;
  devices: Collection<DeviceDoc>;
  handles: Collection<HandleDoc>;
  chats: Collection<ChatDoc>;
  messages: Collection<MessageDoc>;
  reactions: Collection<ReactionDoc>;
  outbox: Collection<OutboxDoc>;
  files: Collection<FileDoc>;
  close(): Promise<void>;
}

/** Connects and creates indexes. Atlas connection strings usually leave out a database name, so "airmessage" is the default. */
export async function connect(url: string): Promise<Db> {
  const timeout = url.includes("serverSelectionTimeoutMS=") ? {} : { serverSelectionTimeoutMS: 8000 };
  const client = new MongoClient(url, { maxPoolSize: 10, appName: "airmessage", ...timeout });
  try {
    await client.connect();
    const named = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]+)/.test(url);
    const d = client.db(named ? undefined : "airmessage");
    const db: Db = {
      sessions: d.collection("sessions"), devices: d.collection("devices"), handles: d.collection("handles"), chats: d.collection("chats"),
      messages: d.collection("messages"), reactions: d.collection("reactions"), outbox: d.collection("outbox"), files: d.collection("files"),
      close: () => client.close(),
    };
    await Promise.all([
      db.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      db.devices.createIndex({ tokenHash: 1 }, { unique: true }),
      db.messages.createIndex({ chatId: 1, date: -1 }),
      db.messages.createIndex({ date: -1 }),
      db.messages.createIndex({ chatId: 1, date: 1 }, { name: "unread", partialFilterExpression: { unread: true } }),
      db.reactions.createIndex({ target: 1 }),
    ]);
    return db;
  } catch (err) {
    await client.close();
    throw err;
  }
}

/** Turns a driver error into something you can act on during setup. */
export function explain(err: unknown): string {
  const e = err as Error & { code?: number | string };
  if (e instanceof MongoServerError && (e.code === 18 || e.code === 8000)) return "MongoDB rejected that username or password. Use the database user's password, not your Atlas account's";
  if (e instanceof MongoServerError && e.code === 13) return "That database user can't write. Give it the \"Read and write to any database\" role in Atlas";
  if (e.name === "MongoParseError" || e.name === "MongoAPIError") return `That connection string isn't valid: ${e.message}`;
  if (/ENOTFOUND|ENODATA|querySrv/.test(e.message)) return "No cluster has that address. Copy the connection string from Atlas again";
  if (e.name === "MongoServerSelectionError") return "The server couldn't reach MongoDB. In Atlas, open Network Access and allow this server's IP address";
  return `Couldn't connect to MongoDB: ${e.message}`;
}
