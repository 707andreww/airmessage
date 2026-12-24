import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Laptop, Search, Settings as Gear, SquarePen, X } from "lucide-react";
import { ApiError, MAC_APP_URL, People, ago, api, chime, listDate, preview, type Bootstrap, type Chat, type Message, type Outgoing, type SearchHit } from "./lib";
import { applyPrefs, loadPrefs, savePrefs, type Prefs } from "./prefs";
import { Avatar } from "./Avatar";
import { Compose, Thread, type ThreadHandle } from "./Thread";
import { Settings } from "./Settings";
import { cachedPage, clearCache, saveList, savePage, warm, type Page } from "./cache";

type View = { kind: "chat"; id: string; at?: number } | { kind: "new" } | null;
type Event =
  | { type: "messages"; messages: Message[]; chats: Chat[]; matched: string[] }
  | { type: "outbox"; outbox: Outgoing[] }
  | { type: "mac"; online: boolean }
  | { type: "sync"; progress: number }
  | { type: "read"; chat: string }
  | { type: "history"; chat: string; done: boolean; error?: string }
  | { type: "cleared" }
  | { type: "refresh" };

export function Messages({ onSignedOut }: { onSignedOut: () => void }) {
  const [data, setData] = useState<Bootstrap | null>(null);
  const [view, setView] = useState<View>(null);
  const [connected, setConnected] = useState(true);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [settings, setSettings] = useState(false);
  const [strangers, setStrangers] = useState(false);
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const thread = useRef<ThreadHandle>(null);
  const live = useRef({ view, prefs, people: new People([]) });
  const people = useMemo(() => new People(data?.handles ?? []), [data?.handles]);
  live.current = { view, prefs, people };

  const answered = useRef(false);
  // Shows what this browser saved last time while the server is still answering.
  useEffect(() => { void warm().then((old) => { if (old && !answered.current) setData((d) => d ?? old); }); }, []);
  // Fetches the newest page of the conversations you're most likely to open next.
  const warmed = useRef(new Map<string, number>());
  useEffect(() => {
    if (!data || !answered.current) return;
    let stopped = false;
    const t = setTimeout(async () => {
      for (const c of data.chats.slice(0, 25)) {
        if (stopped) return;
        if (warmed.current.get(c.id) === c.lastDate) continue;
        const have = cachedPage(c.id);
        warmed.current.set(c.id, c.lastDate);
        if (have?.messages.at(-1)?.date === c.lastDate) continue;
        await api<Page>(`/api/messages?peek=1&chat=${encodeURIComponent(c.id)}`).then((p) => savePage(c.id, p), () => warmed.current.delete(c.id));
      }
    }, 600);
    return () => { stopped = true; clearTimeout(t); };
  }, [data?.chats]);

  const refresh = useCallback(async () => {
    try {
      const fresh = await api<Bootstrap>("/api/bootstrap");
      answered.current = true;
      setData(fresh);
      saveList(fresh);
      setError("");
    } catch (e) {
      if ((e as ApiError).status === 401) onSignedOut();
      else setError((e as Error).message);
    }
  }, [onSignedOut]);

  const markRead = useCallback((id: string) => {
    setData((d) => d && { ...d, chats: d.chats.map((c) => (c.id === id ? { ...c, unread: 0 } : c)) });
    api("/api/read", "POST", { chat: id }).catch(() => {});
  }, []);

  useEffect(() => {
    let ws: WebSocket, retry = 0, stopped = false, timer = 0, syncTimer = 0, refreshTimer = 0;
    const handle = (e: Event) => {
      if (e.type === "refresh") {
        // Contacts arrive in several batches at once. One reload covers them all.
        refreshTimer ||= window.setTimeout(() => { refreshTimer = 0; void refresh(); }, 250);
        return;
      }
      if (e.type === "cleared") {
        void clearCache();
        warmed.current.clear();
        setView(null);
        return void refresh();
      }
      if (e.type === "history") {
        if (live.current.view?.kind === "chat" && live.current.view.id === e.chat) thread.current?.history(e.done, e.error);
        return;
      }
      if (e.type === "sync") {
        setData((d) => d && { ...d, progress: e.progress });
        // Many batches arrive at once, so redraw the list about once a second.
        syncTimer ||= window.setTimeout(() => { syncTimer = 0; void refresh(); }, 1000);
        return;
      }
      if (e.type === "mac" && e.online) thread.current?.reload();
      if (e.type === "messages") {
        const { view, prefs, people } = live.current;
        thread.current?.receive(e.messages);
        const open = view?.kind === "chat" && !document.hidden ? view.id : null;
        const incoming = e.messages.filter((m) => !m.fromMe && !m.itemType && Date.now() - m.date < 60_000 && !seen.current.has(m.guid));
        for (const m of e.messages) seen.current.add(m.guid);
        if (incoming.length) {
          if (prefs.sound) chime();
          const m = incoming.at(-1)!;
          if (prefs.notify && document.hidden && Notification.permission === "granted")
            new Notification(people.name(m.sender), { body: m.text || "Sent an attachment", tag: m.chatId, icon: "/icon.svg" });
        }
        if (open && incoming.some((m) => m.chatId === open)) markRead(open);
      }
      setData((d) => {
        if (!d) return d;
        if (e.type === "messages") {
          const ids = new Set(e.chats.map((c) => c.id));
          const open = live.current.view?.kind === "chat" && !document.hidden ? live.current.view.id : null;
          const fresh = e.chats.map((c) => (c.id === open ? { ...c, unread: 0 } : c));
          return { ...d, chats: [...fresh, ...d.chats.filter((c) => !ids.has(c.id))].sort((a, b) => b.lastDate - a.lastDate), outbox: d.outbox.filter((o) => !e.matched.includes(o.id)) };
        }
        if (e.type === "outbox") return { ...d, outbox: e.outbox };
        if (e.type === "read") return { ...d, chats: d.chats.map((c) => (c.id === e.chat ? { ...c, unread: 0 } : c)) };
        if (e.type === "mac") return { ...d, mac: d.mac && { ...d.mac, online: e.online, lastSeen: Date.now() } };
        return d;
      });
    };
    const open = () => {
      ws = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/ws`);
      ws.onopen = () => {
        retry = 0;
        setConnected(true);
        void refresh();
        thread.current?.reload();
      };
      ws.onmessage = (m) => handle(JSON.parse(m.data));
      ws.onclose = () => {
        if (stopped) return;
        setConnected(false);
        void refresh();
        timer = window.setTimeout(open, Math.min(15_000, 800 * 2 ** retry++));
      };
    };
    open();
    return () => { stopped = true; clearTimeout(timer); clearTimeout(syncTimer); clearTimeout(refreshTimer); ws.close(); };
  }, [refresh, markRead]);
  const seen = useRef(new Set<string>());

  const chat = view?.kind === "chat" ? data?.chats.find((c) => c.id === view.id) : undefined;
  const unread = data?.chats.reduce((n, c) => n + c.unread, 0) ?? 0;
  useEffect(() => { document.title = unread ? `(${unread}) AirMessage` : "AirMessage"; }, [unread]);
  useEffect(() => {
    const seenNow = () => { if (!document.hidden && live.current.view?.kind === "chat") markRead(live.current.view.id); };
    document.addEventListener("visibilitychange", seenNow);
    return () => document.removeEventListener("visibilitychange", seenNow);
  }, [markRead]);

  useEffect(() => {
    const q = query.trim();
    setHits(null);
    if (q.length < 2) return;
    let stale = false;
    const t = setTimeout(() => api<{ results: SearchHit[] }>(`/api/search?q=${encodeURIComponent(q)}`).then((r) => !stale && setHits(r.results), (e) => !stale && setError(e.message)), 250);
    return () => { stale = true; clearTimeout(t); };
  }, [query]);

  function open(id: string, at?: number) {
    setView({ kind: "chat", id, at });
    markRead(id);
  }
  if (!data) return error ? <main className="entry"><div className="glass card"><p className="alert">{error}.</p><button className="btn" onClick={refresh}>Try again</button></div></main> : null;

  const q = query.trim().toLowerCase();
  const chats = q ? data.chats.filter((c) => people.title(c).toLowerCase().includes(q) || c.participants.some((p) => p.includes(q) || people.name(p).toLowerCase().includes(q))) : data.chats.filter((c) => people.unknown(c) === strangers);
  const unknownUnread = data.chats.filter((c) => c.unread && people.unknown(c)).length;
  const syncing = data.mac?.online && data.progress > 0 && data.progress < 1;

  return (
    <div className={`app ${view ? "viewing" : ""}`}>
      <nav className="glass sidebar" aria-label="Conversations">
        <header>
          <h1>Messages</h1>
          <button className="icon" onClick={() => setSettings(true)} aria-label="Settings"><Gear /></button>
          <button className="icon" onClick={() => setView({ kind: "new" })} aria-label="New message"><SquarePen /></button>
        </header>
        <div className="search">
          <Search aria-hidden="true" />
          <input type="search" placeholder="Search" aria-label="Search messages and people" value={query} onChange={(e) => setQuery(e.target.value)} />
          {query && <button className="icon small" aria-label="Clear search" onClick={() => setQuery("")}><X /></button>}
        </div>
        {!q && <div className="segmented tabs" role="radiogroup" aria-label="Show">
          <button role="radio" aria-checked={!strangers} onClick={() => setStrangers(false)}>Known</button>
          <button role="radio" aria-checked={strangers} onClick={() => setStrangers(true)}>Unknown senders{unknownUnread > 0 && <i className="count" aria-label={`${unknownUnread} unread`}>{unknownUnread > 99 ? "99+" : unknownUnread}</i>}</button>
        </div>}
        <div className="list">
          {q && chats.length > 0 && <h2>Conversations</h2>}
          {chats.map((c) => (
            <button key={c.id} className="row" aria-current={view?.kind === "chat" && view.id === c.id ? "true" : undefined} onClick={() => open(c.id)}>
              <Avatar chat={c} people={people} />
              <span className="row-main">
                <span className="row-top"><b>{people.title(c)}</b><time>{listDate(c.lastDate)}</time></span>
                <span className="row-sub">
                  <span>{c.last && <>{c.last.fromMe ? "You: " : c.isGroup && c.last.sender ? `${people.first(c.last.sender)}: ` : ""}{preview(c.last)}</>}</span>
                  {c.unread > 0 && <i className="count" aria-label={`${c.unread} unread`}>{c.unread > 99 ? "99+" : c.unread}</i>}
                </span>
              </span>
            </button>
          ))}
          {hits && hits.length > 0 && <h2>Messages</h2>}
          {hits?.map((h) => {
            const c = data.chats.find((x) => x.id === h.chatId);
            return c && (
              <button key={h.guid} className="row hit" onClick={() => open(c.id, h.date)}>
                <span className="row-main">
                  <span className="row-top"><b>{people.title(c)}</b><time>{listDate(h.date)}</time></span>
                  <span className="row-sub"><span>{h.fromMe ? "You: " : ""}{snippet(h.text, q)}</span></span>
                </span>
              </button>
            );
          })}
          {q.length > 1 && !chats.length && hits?.length === 0 && <p className="empty">Nothing matches “{query.trim()}”.</p>}
          {!q && !chats.length && <p className="empty">{strangers ? "No one here. People who aren't in your contacts, and who you haven't written back to, show up here." : data.mac ? "Your conversations will show up here as your Mac sends them." : "No conversations yet."}</p>}
        </div>
        <button className="status" onClick={() => setSettings(true)}>
          <i className={!connected ? "dot warn" : data.mac?.online ? "dot on" : "dot"} />
          {!connected ? "Reconnecting…" : !data.mac ? "No Mac linked" : syncing ? `Copying recent messages, ${Math.round(data.progress * 100)}%` : data.mac.online ? `${data.mac.name} is connected` : `Mac offline, last seen ${ago(data.mac.lastSeen)}`}
          {syncing && <span className="bar"><span style={{ transform: `scaleX(${data.progress})` }} /></span>}
        </button>
      </nav>

      <main className="glass pane">
        {chat ? (
          <Thread key={`${chat.id}:${view?.kind === "chat" ? view.at ?? "" : ""}`} ref={thread} chat={chat} at={view?.kind === "chat" ? view.at : undefined} people={people}
            outbox={data.outbox.filter((o) => o.chatId === chat.id || (!o.chatId && chat.id === `dm:${o.recipient}`))} macOnline={!!data.mac?.online}
            onBack={() => setView(null)} onLatest={() => open(chat.id)} />
        ) : view?.kind === "new" ? (
          <Compose people={people} chats={data.chats} outbox={data.outbox.filter((o) => !o.chatId)} onBack={() => setView(null)} onOpen={open} />
        ) : !data.mac ? (
          <div className="blank">
            <div className="badge"><Laptop /></div>
            <h2>Link your Mac</h2>
            <p>AirMessage reads your iMessages from a Mac that's signed in to Messages. Install the app there, open it, and press Connect.</p>
            <a className="btn primary" href={MAC_APP_URL}>Download the Mac app</a>
          </div>
        ) : (
          <div className="blank"><img src="/icon.svg" alt="" className="logo" /><p>Pick a conversation, or start a new one.</p></div>
        )}
      </main>
      {settings && <Settings data={data} prefs={prefs} onPrefs={(p) => { savePrefs(p); applyPrefs(p); setPrefs(p); }} onClose={() => setSettings(false)} onSignedOut={onSignedOut} />}
    </div>
  );
}

function snippet(text: string, q: string) {
  const i = text.toLowerCase().indexOf(q);
  const from = Math.max(0, i - 24);
  return i < 0 ? text : <>{from > 0 && "…"}{text.slice(from, i)}<mark>{text.slice(i, i + q.length)}</mark>{text.slice(i + q.length, i + 120)}</>;
}
