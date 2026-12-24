import pg from "pg";

// bigint columns hold millisecond timestamps, which fit in a double.
pg.types.setTypeParser(20, Number);

export type Db = pg.Pool;

const SCHEMA = `
create table if not exists sessions (
  token_hash text primary key,
  user_agent text not null default '',
  created_at bigint not null,
  expires_at bigint not null
);
create table if not exists devices (
  id text primary key,
  name text not null,
  token_hash text not null unique,
  created_at bigint not null,
  last_seen bigint not null,
  info jsonb not null default '{}'
);
create table if not exists handles (
  id text primary key,
  name text,
  avatar bytea,
  avatar_version text
);
create table if not exists chats (
  id text primary key,
  guid text not null,
  identifier text not null,
  name text,
  is_group boolean not null,
  service text not null,
  participants text[] not null default '{}',
  last_date bigint not null default 0,
  web_read_at bigint not null default 0
);
create table if not exists messages (
  guid text primary key,
  chat_id text not null,
  sender text,
  from_me boolean not null,
  text text,
  subject text,
  date bigint not null,
  delivered_at bigint,
  read_at bigint,
  is_read boolean not null default false,
  edited_at bigint,
  retracted boolean not null default false,
  service text not null,
  error int not null default 0,
  reply_to text,
  item_type int not null default 0,
  group_title text,
  balloon text,
  attachments jsonb not null default '[]'
);
create index if not exists messages_chat_date on messages (chat_id, date desc, guid);
create index if not exists messages_unread on messages (chat_id, date) where not from_me and not is_read;
create table if not exists reactions (
  target text not null,
  sender text not null,
  type text not null,
  emoji text,
  removed boolean not null,
  date bigint not null,
  primary key (target, sender)
);
create table if not exists outbox (
  id text primary key,
  chat_id text,
  chat_guid text,
  recipient text,
  service text,
  text text,
  file_name text,
  file_mime text,
  status text not null,
  error text,
  created_at bigint not null
);
create table if not exists attachment_cache (
  guid text primary key,
  file text not null,
  mime text not null,
  name text not null,
  size bigint not null,
  used_at bigint not null
);
`;

export function connect(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 8000 });
  pool.on("error", (err) => console.error("database connection dropped:", err.message));
  return pool;
}

export async function migrate(db: Db): Promise<void> {
  await db.query(SCHEMA);
}
