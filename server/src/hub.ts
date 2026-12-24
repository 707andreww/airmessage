import type { WebSocket } from "ws";
import { HttpError } from "./util.js";

/** Tracks the one live Mac connection and every open browser tab. */
export class Hub {
  private mac: { id: string; ws: WebSocket } | null = null;
  private webs = new Map<WebSocket, string>();
  private waiting = new Map<string, { resolve: () => void; reject: (e: Error) => void; promise: Promise<void> }>();
  progress = 0;

  get macOnline() {
    return this.mac !== null;
  }

  attachMac(id: string, ws: WebSocket) {
    this.mac?.ws.close(4000, "replaced by a newer connection");
    this.mac = { id, ws };
    this.broadcast({ type: "mac", online: true });
  }

  detachMac(ws: WebSocket) {
    if (this.mac?.ws !== ws) return;
    this.mac = null;
    for (const guid of [...this.waiting.keys()]) this.settle(guid, "Your Mac went offline");
    this.broadcast({ type: "mac", online: false });
  }

  dropMac() {
    this.mac?.ws.close(4001, "revoked");
  }

  toMac(msg: object): boolean {
    if (!this.mac) return false;
    this.mac.ws.send(JSON.stringify(msg));
    return true;
  }

  addWeb(ws: WebSocket, session: string) {
    this.webs.set(ws, session);
    ws.on("close", () => this.webs.delete(ws));
  }

  dropWeb(session?: string) {
    for (const [ws, s] of this.webs) if (!session || s === session) ws.close(4001, "signed out");
  }

  broadcast(msg: object) {
    const data = JSON.stringify(msg);
    for (const ws of this.webs.keys()) if (ws.readyState === ws.OPEN) ws.send(data);
  }

  /** Asks the Mac to upload a file. Simultaneous requests for the same file share one upload. */
  requestAttachment(guid: string): Promise<void> {
    const existing = this.waiting.get(guid);
    if (existing) return existing.promise;
    if (!this.toMac({ type: "attachment", guid })) return Promise.reject(new HttpError(503, "Your Mac is offline"));
    let resolve!: () => void, reject!: (e: Error) => void;
    const promise = new Promise<void>((a, b) => ((resolve = a), (reject = b)));
    this.waiting.set(guid, { resolve, reject, promise });
    const timer = setTimeout(() => this.settle(guid, "Your Mac took too long to send that file"), 90_000);
    promise.catch(() => {}).finally(() => clearTimeout(timer));
    return promise;
  }

  settle(guid: string, error?: string) {
    const w = this.waiting.get(guid);
    this.waiting.delete(guid);
    if (error) w?.reject(new HttpError(404, error));
    else w?.resolve();
  }
}
