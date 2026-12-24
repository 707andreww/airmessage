import type { Db } from "./db.js";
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

const MESSAGE_COLUMNS = `
  m.guid, m.chat_id as "chatId", m.sender, m.from_me as "fromMe", m.text, m.subject, m.date,
  m.delivered_at as "deliveredAt", m.read_at as "readAt", m.edited_at as "editedAt", m.retracted, m.service, m.error,
  m.reply_to as "replyTo", m.item_type as "itemType", m.group_title as "groupTitle", m.balloon, m.attachments,
  coalesce((select json_agg(json_build_object('sender', r.sender, 'type', r.type, 'emoji', r.emoji) order by r.date)
    from reactions r where r.target = m.guid and not r.removed), '[]') as reactions,
  (select json_build_object('guid', p.guid, 'text', p.text, 'fromMe', p.from_me, 'sender', p.sender, 'attachments', jsonb_array_length(p.attachments))
    from messages p where p.guid = m.reply_to) as "replyPreview"`;

// Postgres text cannot hold NUL, and one bad message must not block a whole batch.
const clean = <T>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll("\\u0000", ""));

export class Store {
  constructor(public db: Db) {}

  /** Saves a batch from the Mac. Safe to repeat. Returns what browsers need to redraw. */
  async ingest(raw: Batch): Promise<{ guids: string[]; matched: string[] }> {
    const batch = clean(raw);
    const chats = batch.chats ?? [], handles = batch.handles ?? [], messages = batch.messages ?? [];
    const plain = messages.filter((m) => !m.reaction);
    const reactions = messages.filter((m) => m.reaction);
    const touched = new Set(plain.map((m) => m.guid));
    const matched: string[] = [];
    const c = await this.db.connect();
    try {
      await c.query("begin");
      if (handles.length)
        await c.query(
          `insert into handles (id, name, avatar, avatar_version)
           select x.id, x.name, decode(x.avatar, 'base64'), x."avatarVersion"
           from jsonb_to_recordset($1::jsonb) as x(id text, name text, avatar text, "avatarVersion" text)
           on conflict (id) do update set name = excluded.name, avatar = excluded.avatar, avatar_version = excluded.avatar_version`,
          [JSON.stringify(handles)],
        );
      for (const x of chats)
        await c.query(
          `insert into chats (id, guid, identifier, name, is_group, service, participants) values ($1,$2,$3,$4,$5,$6,$7)
           on conflict (id) do update set guid = excluded.guid, name = excluded.name, service = excluded.service, participants = excluded.participants`,
          [x.id, x.guid, x.identifier, x.name || null, x.isGroup, x.service, x.participants],
        );
      if (plain.length) {
        const fresh = await c.query(
          `insert into messages (guid, chat_id, sender, from_me, text, subject, date, delivered_at, read_at, is_read,
             edited_at, retracted, service, error, reply_to, item_type, group_title, balloon, attachments)
           select x.guid, x."chatId", x.sender, x."fromMe", x.text, x.subject, x.date, x."deliveredAt", x."readAt", x."isRead",
             x."editedAt", x.retracted, x.service, x.error, x."replyTo", x."itemType", x."groupTitle", x.balloon, x.attachments
           from jsonb_to_recordset($1::jsonb) as x(guid text, "chatId" text, sender text, "fromMe" boolean, text text, subject text,
             date bigint, "deliveredAt" bigint, "readAt" bigint, "isRead" boolean, "editedAt" bigint, retracted boolean,
             service text, error int, "replyTo" text, "itemType" int, "groupTitle" text, balloon text, attachments jsonb)
           on conflict (guid) do update set chat_id = excluded.chat_id, text = excluded.text, subject = excluded.subject,
             delivered_at = excluded.delivered_at, read_at = excluded.read_at, is_read = excluded.is_read, edited_at = excluded.edited_at,
             retracted = excluded.retracted, service = excluded.service, error = excluded.error,
             attachments = excluded.attachments, balloon = excluded.balloon
           returning guid, (xmax = 0) as inserted`,
          [JSON.stringify(plain)],
        );
        const inserted = new Set(fresh.rows.filter((r) => r.inserted).map((r) => r.guid));
        await c.query(
          `update chats set last_date = greatest(last_date, x.d)
           from (select chat_id, max(date) d from messages where guid = any($1) group by chat_id) x where chats.id = x.chat_id`,
          [plain.map((m) => m.guid)],
        );
        // A message we asked the Mac to send has now shown up for real, so retire its placeholder.
        if (!batch.backfill)
          for (const m of plain.filter((m) => m.fromMe && inserted.has(m.guid))) {
            const hit = await c.query(
              `delete from outbox where id = (
                 select id from outbox where status in ('sending', 'sent') and created_at < $2::bigint + 30000
                   and (chat_id = $1 or (chat_id is null and $1 = 'dm:' || recipient))
                   and case when file_name is null then btrim(text) = btrim($3) else $4 end
                 order by created_at limit 1) returning id`,
              [m.chatId, m.date, m.text ?? "", m.attachments.length > 0],
            );
            if (hit.rows[0]) matched.push(hit.rows[0].id);
          }
      }
      for (const m of reactions) {
        const r = m.reaction!;
        await c.query(
          `insert into reactions (target, sender, type, emoji, removed, date) values ($1,$2,$3,$4,$5,$6)
           on conflict (target, sender) do update set type = excluded.type, emoji = excluded.emoji, removed = excluded.removed, date = excluded.date
           where excluded.date >= reactions.date`,
          [r.target, m.fromMe ? "me" : (m.sender ?? "?"), r.type, r.emoji, r.removed, m.date],
        );
        touched.add(r.target);
      }
      await c.query("commit");
    } catch (err) {
      await c.query("rollback");
      throw err;
    } finally {
      c.release();
    }
    return { guids: [...touched], matched };
  }

  async chats(id?: string) {
    const { rows } = await this.db.query(
      `select c.id, c.identifier, c.name, c.is_group as "isGroup", c.service, c.participants, c.last_date as "lastDate",
         (select count(*) from messages u where u.chat_id = c.id and not u.from_me and not u.is_read
            and u.item_type = 0 and u.date > c.web_read_at)::int as unread,
         l.last
       from chats c left join lateral (
         select json_build_object('text', m.text, 'fromMe', m.from_me, 'sender', m.sender, 'retracted', m.retracted,
           'mime', m.attachments->0->>'mime', 'attachments', jsonb_array_length(m.attachments)) as last
         from messages m where m.chat_id = c.id and m.item_type = 0 order by m.date desc limit 1) l on true
       where c.last_date > 0 and ($1::text is null or c.id = $1) order by c.last_date desc`,
      [id ?? null],
    );
    return rows;
  }

  async handles() {
    const { rows } = await this.db.query(`select id, name, avatar_version as "avatarVersion" from handles`);
    return rows;
  }

  async messages(chatId: string, before: number | null, limit: number) {
    const { rows } = await this.db.query(
      `select ${MESSAGE_COLUMNS} from messages m where m.chat_id = $1 and ($2::bigint is null or m.date < $2)
       order by m.date desc, m.guid limit $3`,
      [chatId, before, limit],
    );
    return rows.reverse();
  }

  async messagesByGuid(guids: string[]) {
    const { rows } = await this.db.query(`select ${MESSAGE_COLUMNS} from messages m where m.guid = any($1) order by m.date`, [guids]);
    return rows;
  }

  async search(q: string) {
    const { rows } = await this.db.query(
      `select m.guid, m.chat_id as "chatId", m.sender, m.from_me as "fromMe", m.text, m.date
       from messages m where m.text ilike $1 and not m.retracted order by m.date desc limit 60`,
      [`%${q.replace(/[\\%_]/g, "\\$&")}%`],
    );
    return rows;
  }

  async markRead(chatId: string) {
    await this.db.query("update chats set web_read_at = greatest(web_read_at, last_date) where id = $1", [chatId]);
  }

  async outbox() {
    const { rows } = await this.db.query(
      `select id, chat_id as "chatId", recipient, text, file_name as "fileName", file_mime as "fileMime", status, error, created_at as "createdAt"
       from outbox where not (status = 'sent' and created_at < $1) order by created_at`,
      [Date.now() - 10 * 60_000],
    );
    return rows;
  }

  async queue(o: { id: string; chatId: string | null; recipient: string | null; service: string | null; text: string | null; fileName: string | null; fileMime: string | null }) {
    let guid: string | null = null;
    if (o.chatId) {
      const { rows } = await this.db.query("select guid from chats where id = $1", [o.chatId]);
      if (!rows[0]) throw new HttpError(404, "That conversation doesn't exist");
      guid = rows[0].guid;
    }
    await this.db.query(
      `insert into outbox (id, chat_id, chat_guid, recipient, service, text, file_name, file_mime, status, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'queued',$9)`,
      [o.id, o.chatId, guid, o.recipient, o.service, o.text, o.fileName, o.fileMime, Date.now()],
    );
  }
}
