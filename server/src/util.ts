import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const token = (bytes = 32) => randomBytes(bytes).toString("base64url");
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const sha256url = (s: string) => createHash("sha256").update(s).digest("base64url");
export const safeEqual = (a: string, b: string) =>
  timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

export class HttpError extends Error {
  constructor(public statusCode: number, message: string) {
    super(message);
  }
}

export function str(v: unknown, name: string, max = 2000): string {
  if (typeof v !== "string" || !v.trim() || v.length > max) throw new HttpError(400, `${name} is missing or invalid`);
  return v.trim();
}

/** Entries that expire on their own. Used for short-lived sign-in state. */
export class ExpiringMap<T> {
  private items = new Map<string, { value: T; expires: number }>();
  constructor(private ttlMs: number, private max = 500) {}
  set(key: string, value: T) {
    const now = Date.now();
    for (const [k, v] of this.items) if (v.expires < now || this.items.size >= this.max) this.items.delete(k);
    this.items.set(key, { value, expires: now + this.ttlMs });
  }
  get(key: string): T | undefined {
    const hit = this.items.get(key);
    return hit && hit.expires > Date.now() ? hit.value : undefined;
  }
  take(key: string): T | undefined {
    const value = this.get(key);
    this.items.delete(key);
    return value;
  }
}
