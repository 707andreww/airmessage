import { type AnyBulkWriteOperation, Binary, MongoBulkWriteError } from "mongodb";
import type { ChatDoc, Db, MessageDoc, OutboxDoc, ReactionDoc } from "./db.js";
import { HttpError } from "./util.js";

export interface MacChat {
  id: string; guid: string; identifier: string; name: string | null;
  isGroup: boolean; service: string; participants: string[];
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
export interface Batch { chats?: MacChat[]; handles?: MacHandle[]; messages?: MacMessage[]; backfill?: boolean; progress?: number }

const DUPLICATE_KEY = 11000;
const SENT_VISIBLE_MS = 10 * 60_000;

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
  constructor(public db: Db) {}

  /** Saves a batch from the Mac. Every write can be repeated, so a batch that fails halfway is simply sent again. */
  async ingest(batch: Batch): Promise<{ guids: string[]; matched: string[] }> {
    const { db } = this;
    const plain = (batch.messages ?? []).filter((m) => !m.reaction);
    if (batch.handles?.length)
      await db.handles.bulkWrite(batch.handles.map((h) => ({ updateOne: {
        filter: { _id: h.id }, upsert: true,
        update: { $set: { name: h.name ?? null, avatar: h.avatar ? new Binary(Buffer.from(h.avatar, "base64")) : null, avatarVersion: h.avatarVersion ?? null } },
      } })));
    if (batch.chats?.length)
      await db.chats.bulkWrite(batch.chats.map((c) => ({ updateOne: {
        filter: { _id: c.id }, upsert: true,
        update: {
          $set: { guid: c.guid, identifier: c.identifier, name: c.name || null, isGroup: c.isGroup, service: c.service, participants: c.participants },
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
      if ((latest.get(_id)?.date ?? -1) <= m.date) latest.set(_id, { _id, target: r.target, sender, type: r.type, emoji: r.emoji ?? null, removed: r.removed, date: m.date });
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
        { $project: { _id: 0, text: 1, fromMe: 1, sender: 1, retracted: 1, mime: { $ifNull: [{ $first: "$attachments.mime" }, null] }, attachments: { $size: "$attachments" } } },
      ] } },
      { $lookup: { from: "messages", localField: "_id", foreignField: "chatId", let: { seen: "$webReadAt" }, as: "unread", pipeline: [
        { $match: { unread: true, $expr: { $gt: ["$date", "$$seen"] } } }, { $count: "n" },
      ] } },
      { $project: { _id: 0, id: "$_id", identifier: 1, name: 1, isGroup: 1, service: 1, participants: 1, lastDate: 1,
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
