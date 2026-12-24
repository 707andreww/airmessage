import type { Bootstrap, Message } from "./lib";

/** Keeps the list and recent conversations in this browser, so they show before the server answers. Signing out empties it. */
export interface Page { messages: Message[]; more: boolean }

const KEEP_CHATS = 60;
const KEEP_MESSAGES = 60;
const memory = new Map<string, unknown>();

const opened: Promise<IDBDatabase | null> = new Promise((resolve) => {
  try {
    const r = indexedDB.open("airmessage", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("cache");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => resolve(null);
  } catch {
    resolve(null); // Private windows can refuse storage. Memory still works.
  }
});

async function store<T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  const db = await opened;
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const r = act(db.transaction("cache", mode).objectStore("cache"));
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}
function put(key: string, value: unknown) {
  memory.delete(key);
  memory.set(key, value);
  void store("readwrite", (s) => s.put(value, key));
}

/** Loads everything saved into memory, so opening a conversation never waits on disk. */
export async function warm(): Promise<Bootstrap | null> {
  const [keys, values] = await Promise.all([store("readonly", (s) => s.getAllKeys()), store("readonly", (s) => s.getAll())]);
  keys?.forEach((k, i) => { if (!memory.has(String(k))) memory.set(String(k), values?.[i]); });
  return (memory.get("list") as Bootstrap | undefined) ?? null;
}
export const cachedPage = (chat: string) => memory.get(`chat:${chat}`) as Page | undefined;
export const saveList = (b: Bootstrap) => put("list", b);
export function savePage(chat: string, p: Page) {
  const messages = p.messages.slice(-KEEP_MESSAGES);
  put(`chat:${chat}`, { messages, more: p.more || messages.length < p.messages.length });
  const chats = [...memory.keys()].filter((k) => k.startsWith("chat:"));
  for (const old of chats.slice(0, Math.max(0, chats.length - KEEP_CHATS))) {
    memory.delete(old);
    void store("readwrite", (s) => s.delete(old));
  }
}
export function clearCache() {
  memory.clear();
  return store("readwrite", (s) => s.clear());
}
