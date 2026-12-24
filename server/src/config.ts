import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Settings that come from the container environment. */
export interface Env {
  port: number;
  host: string;
  publicUrl: string;
  dataDir: string;
  setupPin: string;
  webDir: string;
  cacheLimitBytes: number;
  /** The most the database may hold. Conversations opened longest ago shrink back to their last few messages. */
  mongoLimitBytes: number;
  googleAuthUrl: string;
  googleTokenUrl: string;
}

/** Settings entered in the browser during setup. Lives on disk, readable only by the server user. */
export interface Setup {
  mongoUrl: string;
  googleClientId: string;
  googleClientSecret: string;
  ownerEmail: string;
}

export function readEnv(e: NodeJS.ProcessEnv = process.env): Env {
  return {
    port: Number(e.PORT ?? 8080),
    host: e.HOST ?? "0.0.0.0",
    publicUrl: (e.PUBLIC_URL ?? "http://localhost:8080").replace(/\/+$/, ""),
    dataDir: e.DATA_DIR ?? "./data",
    setupPin: (e.SETUP_PIN ?? "").trim(),
    webDir: e.WEB_DIR ?? new URL("../../web/dist", import.meta.url).pathname,
    cacheLimitBytes: Number(e.ATTACHMENT_CACHE_GB ?? 5) * 1024 ** 3,
    mongoLimitBytes: Number(e.MONGO_LIMIT_MB ?? 50) * 1024 ** 2,
    googleAuthUrl: e.GOOGLE_AUTH_URL ?? "https://accounts.google.com/o/oauth2/v2/auth",
    googleTokenUrl: e.GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token",
  };
}

const file = (env: Env) => join(env.dataDir, "config.json");

export function loadSetup(env: Env): Setup | null {
  try {
    return JSON.parse(readFileSync(file(env), "utf8")) as Setup;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    // A damaged file must never reopen setup to whoever visits next.
    throw err;
  }
}

export function saveSetup(env: Env, setup: Setup): void {
  mkdirSync(env.dataDir, { recursive: true, mode: 0o700 });
  const tmp = `${file(env)}.tmp`;
  writeFileSync(tmp, JSON.stringify(setup, null, 2), { mode: 0o600 });
  renameSync(tmp, file(env));
}
