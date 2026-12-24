import { type AnyBulkWriteOperation, Binary, MongoBulkWriteError } from "mongodb";
import type { ChatDoc, Db, MessageDoc, OutboxDoc, ReactionDoc } from "./db.js";
import { HttpError } from "./util.js";

export interface MacChat {
  id: string; guid: string; identifier: string; name: string | null;
  isGroup: boolean; service: string; participants: string[]; replied?: boolean;
}
export interface MacHandle { id: string; name: string | null; avatar: string | null; avatarVersion: string | null }
export interface MacMessage {
  guid: string; chatId: string; sender: string | null; fromMe: boolean; text: string | null; subject: string | null;
  date: number; deliveredAt: number | null; readAt: number | null; isRead: boolean; editedAt: number | null;
  retracted: boolean; service: string; error: number; replyTo: string | null; itemType: number;
  groupTitle: string | null; balloon: string | null;
  attachments: { guid: string; name: string; mime: string; size: number; sticker: boolean }[];
  reaction: { target: string; type: string; emoji: string | null; removed: boolean } | null;
}
export interface Batch { chats?: MacChat[]; handles?: MacHandle[]; messages?: MacMessage[]; backfill?: boolean; progress?: number; load?: { chat: string; done: boolean } }

const DUPLICATE_KEY = 11000;
const SENT_VISIBLE_MS = 10 * 60_000;
/** How many messages a conversation keeps when it isn't stored in full. */
const KEEP = 5;
/** Indexes need room too, so documents get this much of the limit. */
const DATA_SHARE = 0.75;

function toDoc(m: MacMessage): Omit<MessageDoc, "_id"> {
  // Swift leaves empty fields out of its JSON, so every one gets an explicit null here.
  return {
    chatId: m.chatId, sender: m.sender ?? null, fromMe: m.fromMe, text: m.text ?? null, subject: m.subject ?? null, date: m.date,
    deliveredAt: m.deliveredAt ?? null, readAt: m.readAt ?? null, isRead: m.isRead, editedAt: m.editedAt ?? null, retracted: m.retracted,
    service: m.service, error: m.error, replyTo: m.replyTo ?? null, itemType: m.itemType, groupTitle: m.groupTitle ?? null,
    balloon: m.balloon ?? null, attachments: m.attachments, unread: !m.fromMe && !m.isRead && m.itemType === 0,
  };
}

export class Store {
  private trimming: Promise<boolean> | null = null;
  private measured = { at: 0, bytes: 0 };
  constructor(public db: Db, public limit: number) {}

  /** Saves a batch from the Mac. Every write can be repeated, so a batch that fails halfway is simply sent again. */
  async ingest(batch: Batch): Promise<{ guids: string[]; matched: string[] }> {
    const { db } = this;
    const plain = (batch.messages ?? []).filter((m) => !m.reaction);
    if (batch.handles?.length)
      await db.handles.bulkWrite(batch.handles.map((h) => ({ updateOne: {
        filter: { _id: h.id }, upsert: true,
        // Names come first and photos follow. A version without a photo means the photo is still on its way.
        update: { $set: { name: h.name ?? null, ...(h.avatarVersion && !h.avatar ? {} : { avatar: h.avatar ? new Binary(Buffer.from(h.avatar, "base64")) : null, avatarVersion: h.avatarVersion ?? null }) } },
      } })));
    if (batch.chats?.length)
      await db.chats.bulkWrite(batch.chats.map((c) => ({ updateOne: {
        filter: { _id: c.id }, upsert: true,
        update: {
          $set: { guid: c.guid, identifier: c.identifier, name: c.name || null, isGroup: c.isGroup, service: c.service, participants: c.participants, replied: c.replied ?? true },
          $setOnInsert: { lastDate: 0, webReadAt: 0 },
        },
      } })));

    const matched: string[] = [];
    if (plain.length) {
      const written = await db.messages.bulkWrite(plain.map((m) => ({ updateOne: { filter: { _id: m.guid }, update: { $set: toDoc(m) }, upsert: true } })));
      const newest = new Map<string, number>();
      for (const m of plain) newest.set(m.chatId, Math.max(newest.get(m.chatId) ?? 0, m.date));
      await db.chats.bulkWrite([...newest].map(([id, date]) => ({ updateOne: { filter: { _id: id }, update: { $max: { lastDate: date } } } })));
      // A message we asked the Mac to send has now shown up for real, so retire its placeholder.
      if (!batch.backfill)
        for (const [i, m] of plain.entries()) {
          if (!m.fromMe || !(i in written.upsertedIds)) continue;
          const hit = await db.outbox.findOneAndDelete({
            status: { $in: ["sending", "sent"] },
            createdAt: { $lt: m.date + 30_000 },
            $and: [
              { $or: [{ chatId: m.chatId }, ...(m.chatId.startsWith("dm:") ? [{ chatId: null, recipient: m.chatId.slice(3) }] : [])] },
              { $or: [{ text: (m.text ?? "").trim() }, ...(m.attachments.length ? [{ fileName: { $ne: null } }] : [])] },
            ],
          }, { sort: { createdAt: 1 } });
          if (hit) matched.push(hit._id);
        }
    }
    const targets = await this.saveReactions((batch.messages ?? []).filter((m) => m.reaction));
    return { guids: [...new Set([...plain.map((m) => m.guid), ...targets])], matched };
  }

  /** Each person has one reaction per message, and the newest wins no matter what order they arrive in. */
  private async saveReactions(messages: MacMessage[]): Promise<string[]> {
    const latest = new Map<string, ReactionDoc>();
    for (const m of messages) {
      const r = m.reaction!, sender = m.fromMe ? "me" : (m.sender ?? "?"), _id = `${r.target}|${sender}`;
      if ((latest.get(_id)?.date ?? -1) <= m.date) latest.set(_id, { _id, chatId: m.chatId, target: r.target, sender, type: r.type, emoji: r.emoji ?? null, removed: r.removed, date: m.date });
    }
    if (!latest.size) return [];
    const ops: AnyBulkWriteOperation<ReactionDoc>[] = [...latest.values()].map(({ _id, ...set }) => ({
      updateOne: { filter: { _id, date: { $lte: set.date } }, update: { $set: set }, upsert: true },
    }));
    try {
      await this.db.reactions.bulkWrite(ops, { ordered: false });
    } catch (err) {
      // When a newer one is already saved the filter misses and the insert collides. That's the outcome we want.
      const errors = err instanceof MongoBulkWriteError ? [err.writeErrors].flat() : [];
      if (!errors.length || errors.some((e) => e.code !== DUPLICATE_KEY)) throw err;
    }
    return [...new Set([...latest.values()].map((r) => r.target))];
  }

  async chats(id?: string) {
    return this.db.chats.aggregate([
      { $match: { lastDate: { $gt: 0 }, ...(id ? { _id: id } : {}) } },
      { $sort: { lastDate: -1 } },
      { $lookup: { from: "messages", localField: "_id", foreignField: "chatId", as: "last", pipeline: [
        { $match: { itemType: 0 } }, { $sort: { date: -1 } }, { $limit: 1 },
        { $project: { _id: 0, text: 1, fromMe: 1, sender: 1, retracted: 1, service: 1, mime: { $ifNull: [{ $first: "$attachments.mime" }, null] }, attachments: { $size: "$attachments" } } },
      ] } },
      { $lookup: { from: "messages", localField: "_id", foreignField: "chatId", let: { seen: "$webReadAt" }, as: "unread", pipeline: [
        { $match: { unread: true, $expr: { $gt: ["$date", "$$seen"] } } }, { $count: "n" },
      ] } },
      { $project: { _id: 0, id: "$_id", identifier: 1, name: 1, isGroup: 1, participants: 1,
        // Messages remembers how a conversation started. The latest message says how it's going now.
        service: { $ifNull: [{ $first: "$last.service" }, "$service"] }, lastDate: 1, replied: { $ifNull: ["$replied", true] },
        last: { $ifNull: [{ $first: "$last" }, null] }, unread: { $ifNull: [{ $first: "$unread.n" }, 0] } } },
    ]).toArray();
  }

  async handles() {
    const rows = await this.db.handles.find({}, { projection: { avatar: 0 } }).toArray();
    return rows.map(({ _id, ...h }) => ({ id: _id, ...h }));
  }

  /** Adds reactions and a preview of the message being replied to. */
  private async decorate(rows: MessageDoc[]) {
    const [reactions, parents] = await Promise.all([
      this.db.reactions.find({ target: { $in: rows.map((m) => m._id) }, removed: false }).sort({ date: 1 }).toArray(),
      this.db.messages.find({ _id: { $in: rows.flatMap((m) => m.replyTo ?? []) } }).toArray(),
    ]);
    const byTarget = Map.groupBy(reactions, (r) => r.target);
    const byGuid = new Map(parents.map((p) => [p._id, p]));
    return rows.map(({ _id, isRead, unread, ...m }) => {
      const p = m.replyTo ? byGuid.get(m.replyTo) : undefined;
      return {
        guid: _id, ...m,
        reactions: (byTarget.get(_id) ?? []).map((r) => ({ sender: r.sender, type: r.type, emoji: r.emoji })),
        replyPreview: p ? { guid: p._id, text: p.text, fromMe: p.fromMe, sender: p.sender, attachments: p.attachments.length } : null,
      };
    });
  }

  async messages(chatId: string, before: number | null, limit: number) {
    const rows = await this.db.messages.find({ chatId, ...(before === null ? {} : { date: { $lt: before } }) }).sort({ date: -1 }).limit(limit).toArray();
    return this.decorate(rows.reverse());
  }

  /** Called when you open a conversation. Returns whether the rest of it still has to come from the Mac. */
  async opened(chatId: string): Promise<boolean> {
    const chat = await this.db.chats.findOneAndUpdate({ _id: chatId }, { $set: { openedAt: Date.now() } });
    return !!chat && !chat.full;
  }
  async loaded(chatId: string) {
    await this.db.chats.updateOne({ _id: chatId }, { $set: { full: true } });
  }

  async usage() {
    if (Date.now() - this.measured.at > 15_000) await this.measure();
    return { bytes: this.measured.bytes, limit: this.limit };
  }
  private async measure() {
    const { data, index } = await this.db.size();
    this.measured = { at: Date.now(), bytes: data + index };
    return data;
  }

  /** Makes room when the database nears its limit. Returns false if there's still not enough. */
  trim(loading: ReadonlySet<string>): Promise<boolean> {
    return (this.trimming ??= this.shrink(loading).finally(() => (this.trimming = null)));
  }
  private async shrink(loading: ReadonlySet<string>): Promise<boolean> {
    const most = this.limit * DATA_SHARE;
    if ((await this.measure()) <= most) return true;
    const big = await this.db.messages.aggregate<{ _id: string; n: number }>([{ $group: { _id: "$chatId", n: { $sum: 1 } } }, { $match: { n: { $gt: KEEP } } }]).toArray();
    const opened = new Map((await this.db.chats.find({ _id: { $in: big.map((c) => c._id) } }, { projection: { openedAt: 1 } }).toArray()).map((c) => [c._id, c.openedAt ?? 0]));
    // Whatever you opened longest ago goes first. A conversation that's loading right now is left alone.
    const order = big.filter((c) => !loading.has(c._id)).sort((a, b) => (opened.get(a._id) ?? 0) - (opened.get(b._id) ?? 0));
    // Goes a little below the limit, so this doesn't run again on the very next message.
    for (const { _id } of order) {
      await this.keepLast(_id);
      if ((await this.measure()) <= most * 0.85) break;
    }
    return (await this.measure()) <= most;
  }
  private async keepLast(chatId: string) {
    const { db } = this;
    // Marked first: if this stops halfway, the conversation is fetched again rather than shown with a gap.
    await db.chats.updateOne({ _id: chatId }, { $unset: { full: "" } });
    const kept = (await db.messages.find({ chatId }, { projection: { _id: 1 } }).sort({ date: -1 }).limit(KEEP).toArray()).map((m) => m._id);
    await db.messages.deleteMany({ chatId, _id: { $nin: kept } });
    await db.reactions.deleteMany({ chatId, target: { $nin: kept } });
  }

  async messagesByGuid(guids: string[]) {
    return this.decorate(await this.db.messages.find({ _id: { $in: guids } }).sort({ date: 1 }).toArray());
  }

  async search(q: string) {
    const rows = await this.db.messages
      .find({ text: { $regex: q.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"), $options: "i" }, retracted: false })
      .project<Pick<MessageDoc, "_id" | "chatId" | "sender" | "fromMe" | "text" | "date">>({ chatId: 1, sender: 1, fromMe: 1, text: 1, date: 1 })
      .sort({ date: -1 }).limit(60).maxTimeMS(15_000).toArray();
    return rows.map(({ _id, ...m }) => ({ guid: _id, ...m }));
  }

  async markRead(chatId: string) {
    await this.db.chats.updateOne({ _id: chatId }, [{ $set: { webReadAt: { $max: ["$webReadAt", "$lastDate"] } } }]);
  }

  async outbox() {
    const rows = await this.db.outbox
      .find({ $or: [{ status: { $ne: "sent" } }, { createdAt: { $gte: Date.now() - SENT_VISIBLE_MS } }] }, { projection: { chatGuid: 0, service: 0 } })
      .sort({ createdAt: 1 }).toArray();
    return rows.map(({ _id, ...o }) => ({ id: _id, ...o }));
  }

  async queue(o: Pick<OutboxDoc, "chatId" | "recipient" | "service" | "text" | "fileName" | "fileMime"> & { id: string }) {
    let chat: ChatDoc | null = null;
    if (o.chatId) {
      chat = await this.db.chats.findOne({ _id: o.chatId });
      if (!chat) throw new HttpError(404, "That conversation doesn't exist");
    }
    const { id, ...rest } = o;
    await this.db.outbox.insertOne({ _id: id, ...rest, chatGuid: chat?.guid ?? null, status: "queued", error: null, createdAt: Date.now() });
  }

  /** Claims everything waiting to go out. After a reconnect that includes sends the Mac never confirmed. */
  async claimOutbox(includeUnconfirmed: boolean): Promise<OutboxDoc[]> {
    const claimed = includeUnconfirmed ? await this.db.outbox.find({ status: "sending" }).toArray() : [];
    for (;;) {
      const next = await this.db.outbox.findOneAndUpdate({ status: "queued" }, { $set: { status: "sending" } }, { sort: { createdAt: 1 }, returnDocument: "after" });
      if (!next) return claimed.sort((a, b) => a.createdAt - b.createdAt);
      claimed.push(next);
    }
  }
}
