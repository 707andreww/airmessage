export interface Attachment { guid: string; name: string; mime: string; size: number; sticker: boolean }
export interface Reaction { sender: string; type: string; emoji: string | null }
export interface Message {
  guid: string; chatId: string; sender: string | null; fromMe: boolean; text: string | null; subject: string | null; date: number;
  deliveredAt: number | null; readAt: number | null; editedAt: number | null; retracted: boolean; service: string; error: number;
  replyTo: string | null; itemType: number; groupTitle: string | null; balloon: string | null; attachments: Attachment[]; reactions: Reaction[];
  replyPreview: { guid: string; text: string | null; fromMe: boolean; sender: string | null; attachments: number } | null;
}
export interface Chat {
  id: string; identifier: string; name: string | null; isGroup: boolean; service: string; participants: string[]; lastDate: number; unread: number; replied: boolean;
  last: { text: string | null; fromMe: boolean; sender: string | null; retracted: boolean; mime: string | null; attachments: number } | null;
}
export interface Handle { id: string; name: string | null; avatarVersion: string | null }
export interface Outgoing {
  id: string; chatId: string | null; recipient: string | null; text: string | null; fileName: string | null; fileMime: string | null;
  status: "queued" | "sending" | "sent" | "failed"; error: string | null; createdAt: number;
}
export interface Mac { name: string; online: boolean; createdAt: number; lastSeen: number; info: { macos?: string; version?: string } }
export interface Bootstrap { chats: Chat[]; handles: Handle[]; outbox: Outgoing[]; owner: string; mac: Mac | null; progress: number; storage: { bytes: number; limit: number } }
export interface SearchHit { guid: string; chatId: string; sender: string | null; fromMe: boolean; text: string; date: number }
export interface ServerState { ready: boolean; signedIn: boolean; redirectUri?: string }

export const MAC_APP_URL = "https://github.com/707andreww/airmessage/releases/latest/download/AirMessage.zip";

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  return request(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
}
async function request<T>(path: string, init: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, "Can't reach the server. Check your connection and try again");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json.error ?? `The server answered with an error (${res.status})`);
  return json;
}
export type Target = { chat: string } | { to: string; service: string };
export const sendText = (t: Target, text: string) => api<{ id: string }>("/api/send", "POST", { ...t, text });
export const sendFile = (t: Target, f: File) =>
  request<{ id: string }>(`/api/send-file?${new URLSearchParams(t)}`, {
    method: "POST", body: f,
    headers: { "content-type": "application/octet-stream", "x-name": encodeURIComponent(f.name), "x-mime": encodeURIComponent(f.type || "application/octet-stream") },
  });

export function formatAddress(id: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(id);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : id;
}
export class People {
  private map: Map<string, Handle>;
  constructor(handles: Handle[]) { this.map = new Map(handles.map((h) => [h.id, h])); }
  get all() { return [...this.map.values()]; }
  name = (id: string | null) => (id ? this.map.get(id)?.name || formatAddress(id) : "Unknown");
  first = (id: string | null) => {
    const n = id && this.map.get(id)?.name;
    return n ? n.split(" ")[0]! : this.name(id);
  };
  photo = (id: string) => {
    const v = this.map.get(id)?.avatarVersion;
    return v ? `/api/avatars/${encodeURIComponent(id)}?v=${v}` : null;
  };
  /** Someone who isn't in your contacts and who you've never written back to. */
  unknown = (c: Chat) => !c.replied && !c.participants.some((p) => this.map.get(p)?.name);
  title = (c: Chat) =>
    c.name || (c.isGroup ? c.participants.map(this.first).join(", ") || "Group" : this.name(c.identifier));
}

const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: "long" });
const day = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const full = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
export const clock = (d: number) => time.format(d);
export function dayLabel(d: number): string {
  const start = (x: number | Date) => new Date(x).setHours(0, 0, 0, 0);
  const days = Math.round((start(new Date()) - start(d)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return weekday.format(d);
  return new Date(d).getFullYear() === new Date().getFullYear() ? day.format(d) : full.format(d);
}
export const listDate = (d: number) => (dayLabel(d) === "Today" ? clock(d) : dayLabel(d));
export function ago(d: number): string {
  const m = Math.round((Date.now() - d) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} hr ago` : dayLabel(d);
}
export function preview(l: NonNullable<Chat["last"]>): string {
  if (l.retracted) return "Unsent a message";
  if (l.text) return l.text.replace(/\s+/g, " ");
  if (!l.attachments) return "Message";
  const kind = l.mime?.split("/")[0];
  const word = kind === "image" ? "Photo" : kind === "video" ? "Video" : kind === "audio" ? "Audio message" : "File";
  return l.attachments > 1 ? `${l.attachments} attachments` : word;
}
export const fileSize = (n: number) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(1)} MB`);

let audio: AudioContext | undefined;
export function chime() {
  audio ??= new AudioContext();
  if (audio.state === "suspended") return void audio.resume();
  for (const [i, f] of [880, 1318.5].entries()) {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + i * 0.09;
    o.frequency.value = f;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.09, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    o.connect(g).connect(audio.destination);
    o.start(t);
    o.stop(t + 0.4);
  }
}
