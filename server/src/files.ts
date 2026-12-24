import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "./db.js";
import { sha256, token } from "./util.js";

// Only types a browser can show without running code. Everything else downloads.
const INLINE = /^(image\/(jpeg|png|gif|webp|avif)|video\/[\w.+-]+|audio\/[\w.+-]+)$/;

export interface CachedFile { file: string; mime: string; name: string; size: number }

export class Files {
  private attachments: string;
  private outgoing: string;
  constructor(private db: Db, dataDir: string, private limit: number) {
    this.attachments = join(dataDir, "attachments");
    this.outgoing = join(dataDir, "outgoing");
  }
  async init() {
    await mkdir(this.attachments, { recursive: true });
    await mkdir(this.outgoing, { recursive: true });
  }

  private async write(body: Readable, dest: string) {
    const tmp = `${dest}.${token(6)}.part`;
    try {
      await pipeline(body, createWriteStream(tmp, { mode: 0o600 }));
      await rename(tmp, dest);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    return (await stat(dest)).size;
  }

  async cached(guid: string): Promise<CachedFile | null> {
    const hit = await this.db.files.findOneAndUpdate({ _id: guid }, { $set: { usedAt: Date.now() } });
    if (!hit) return null;
    const file = join(this.attachments, hit.file);
    return (await stat(file).catch(() => null)) ? { file, mime: hit.mime, name: hit.name, size: hit.size } : null;
  }

  async saveAttachment(guid: string, name: string, mime: string, body: Readable) {
    const file = sha256(guid);
    const size = await this.write(body, join(this.attachments, file));
    await this.db.files.updateOne({ _id: guid }, { $set: { file, mime, name, size, usedAt: Date.now() } }, { upsert: true });
    await this.trim();
  }

  /** Drops the least recently opened files once the cache is over its limit. They can be fetched from the Mac again. */
  private async trim() {
    let total = 0;
    for await (const f of this.db.files.find().sort({ usedAt: -1 })) {
      total += f.size;
      if (total <= this.limit) continue;
      await this.db.files.deleteOne({ _id: f._id });
      await rm(join(this.attachments, f.file), { force: true });
    }
  }

  /** The list of files lives in the database and is cleared along with it. */
  async clear() {
    await rm(this.attachments, { recursive: true, force: true });
    await mkdir(this.attachments, { recursive: true });
  }

  outgoingPath = (id: string) => join(this.outgoing, sha256(id));
  saveOutgoing = (id: string, body: Readable) => this.write(body, this.outgoingPath(id));
  removeOutgoing = (id: string) => rm(this.outgoingPath(id), { force: true });
}

export function sendFile(req: FastifyRequest, reply: FastifyReply, f: CachedFile) {
  const inline = INLINE.test(f.mime);
  reply
    .header("content-type", inline ? f.mime : "application/octet-stream")
    .header("content-disposition", `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16))}`)
    .header("cache-control", "private, max-age=604800")
    .header("accept-ranges", "bytes");
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, f.size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), f.size - 1) : f.size - 1;
    if (start > end) return reply.code(416).header("content-range", `bytes */${f.size}`).send();
    return reply.code(206).header("content-range", `bytes ${start}-${end}/${f.size}`).header("content-length", end - start + 1)
      .send(createReadStream(f.file, { start, end }));
  }
  return reply.header("content-length", f.size).send(createReadStream(f.file));
}
