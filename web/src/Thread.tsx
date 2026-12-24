import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronLeft, Download, FileText, Paperclip, Reply, X } from "lucide-react";
import { api, clock, dayLabel, fileSize, formatAddress, sendFile, sendText, type Attachment, type Chat, type Message, type Outgoing, type People, type Target } from "./lib";
import { Avatar, Face } from "./Avatar";
import { cachedPage, savePage, type Page } from "./cache";

export interface ThreadHandle { receive: (m: Message[]) => void; reload: () => void; history: (done: boolean, error?: string) => void }
interface Props { chat: Chat; at?: number; people: People; outbox: Outgoing[]; macOnline: boolean; onBack: () => void; onLatest: () => void }

const REACTIONS: Record<string, string> = { love: "❤️", like: "👍", dislike: "👎", laugh: "😂", emphasize: "‼️", question: "❓" };
const HOUR = 3600_000;

export const Thread = forwardRef<ThreadHandle, Props>(function Thread({ chat, at, people, outbox, macOnline, onBack, onLatest }, ref) {
  const [saved] = useState(() => (at ? undefined : cachedPage(chat.id)));
  const [messages, setMessages] = useState<Message[] | null>(saved?.messages ?? null);
  const [more, setMore] = useState(false);
  const [filling, setFilling] = useState(false);
  const shown = useRef(messages);
  shown.current = messages;
  const [error, setError] = useState("");
  const [zoom, setZoom] = useState<Attachment | null>(null);
  const [away, setAway] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastTop = useRef(0);
  const loading = useRef(false);
  const keep = useRef<number | null>(null);
  const url = `/api/messages?chat=${encodeURIComponent(chat.id)}`;

  const load = useCallback(() => {
    api<Page & { loading: boolean }>(at ? `${url}&before=${at + 1}` : url).then((p) => {
      setMessages((old) => {
        // Keeps anything older that's already on screen, as long as the two join up without a gap.
        const joins = !at && old?.length && p.messages.length && old.at(-1)!.date >= p.messages[0]!.date;
        const from = p.messages[0]?.date ?? 0;
        return joins ? [...old.filter((m) => m.date < from), ...p.messages] : p.messages;
      });
      setMore(p.more);
      setFilling(p.loading);
      setError("");
    }, (e) => setError(e.message));
  }, [url, at]);
  useEffect(() => { if (!at && messages?.length) savePage(chat.id, { messages, more }); }, [messages, more, chat.id, at]);
  useEffect(load, [load]);

  useImperativeHandle(ref, () => ({
    reload: load,
    history(done, problem) {
      setFilling(!done);
      if (problem) setError(problem);
      const now = shown.current;
      if (at) {
        // A search result can be anywhere in the conversation, so wait for its part to arrive.
        if (now?.at(-1)?.date !== at) load();
      } else if (!now || now.length < 60) load();
      else {
        setMore(true);
        if (scroller.current!.scrollTop < 500) void latest.current.older();
      }
    },
    receive(incoming) {
      setMessages((old) => {
        if (!old) return old;
        const map = new Map(old.map((m) => [m.guid, m]));
        const oldest = old[0]?.date ?? 0;
        for (const m of incoming) if (m.chatId === chat.id && (map.has(m.guid) || (!at && m.date >= oldest))) map.set(m.guid, m);
        return [...map.values()].sort((a, b) => a.date - b.date);
      });
    },
  }), [load, chat.id, at]);

  const latest = useRef({ older });
  latest.current = { older };
  async function older(): Promise<void> {
    if (loading.current || !messages?.length) return;
    loading.current = true;
    try {
      const p = await api<Page>(`${url}&before=${messages[0]!.date}`);
      keep.current = scroller.current!.scrollHeight - scroller.current!.scrollTop;
      setMessages((old) => {
        const have = new Set(old?.map((m) => m.guid));
        return [...p.messages.filter((m) => !have.has(m.guid)), ...(old ?? [])];
      });
      setMore(p.more);
    } catch (e) {
      setError((e as Error).message);
    }
    loading.current = false;
  }
  useLayoutEffect(() => {
    const el = scroller.current!;
    if (keep.current !== null) el.scrollTop = el.scrollHeight - keep.current;
    else if (stick.current) el.scrollTop = el.scrollHeight;
    keep.current = null;
  }, [messages, outbox.length]);
  useEffect(() => {
    const ro = new ResizeObserver(() => { if (stick.current && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight; });
    ro.observe(content.current!);
    ro.observe(scroller.current!);
    return () => ro.disconnect();
  }, []);
  function onScroll() {
    const el = scroller.current!;
    // Content growing under us isn't the reader scrolling away. Only an upward move lets go of the bottom.
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 80) stick.current = true;
    else if (el.scrollTop < lastTop.current - 1) stick.current = false;
    lastTop.current = el.scrollTop;
    setAway(!stick.current);
    if (el.scrollTop < 500 && more) void older();
  }

  const lastMine = messages?.findLast((m) => m.fromMe && !m.itemType)?.guid;
  const items = useMemo(() => {
    const out: ReactNode[] = [];
    messages?.forEach((m, i) => {
      const prev = messages[i - 1], next = messages[i + 1];
      if (!prev || m.date - prev.date > HOUR || dayLabel(prev.date) !== dayLabel(m.date))
        out.push(<p key={`t${m.guid}`} className="when"><b>{dayLabel(m.date)}</b> {clock(m.date)}</p>);
      if (m.itemType) {
        const line = eventLine(m, people);
        if (line) out.push(<p key={m.guid} className="when">{line}</p>);
        return;
      }
      const joins = (a?: Message) => !!a && !a.itemType && a.fromMe === m.fromMe && a.sender === m.sender && Math.abs(a.date - m.date) < HOUR;
      out.push(<Bubble key={m.guid} m={m} group={chat.isGroup} first={!joins(prev)} last={!joins(next)} people={people} showReceipt={m.guid === lastMine} onZoom={setZoom} />);
    });
    return out;
  }, [messages, people, chat.isGroup, lastMine]);

  const sms = chat.service !== "iMessage" && chat.service !== "any";
  return (
    <>
      <header className="thread-head">
        <button className="icon back" onClick={onBack} aria-label="Back to conversations"><ChevronLeft /></button>
        <Avatar chat={chat} people={people} />
        <div><h2>{people.title(chat)}</h2><p>{chat.isGroup ? `${chat.participants.length + 1} people` : people.name(chat.identifier) !== formatAddress(chat.identifier) ? formatAddress(chat.identifier) : sms ? "Text message" : "iMessage"}</p></div>
      </header>
      <div className="scroll" ref={scroller} onScroll={onScroll} tabIndex={0} aria-label="Messages">
        <div className="messages" ref={content}>
          {error && <p className="alert" role="alert">{error}. <button className="link" onClick={load}>Try again</button></p>}
          {filling && <p className="when" role="status">Loading earlier messages from your Mac…</p>}
          {messages?.length === 0 && !filling && <p className="when">No messages here yet.</p>}
          {items}
          {!at && outbox.map((o) => <Pending key={o.id} o={o} macOnline={macOnline} sms={sms} />)}
        </div>
      </div>
      {(away || at) && <button className="latest icon" aria-label="Jump to latest" onClick={() => at ? onLatest() : scroller.current!.scrollTo({ top: scroller.current!.scrollHeight, behavior: "smooth" })}><ArrowDown /></button>}
      <Composer key={chat.id} target={{ chat: chat.id }} placeholder={sms ? "Text message" : "iMessage"} onSent={() => { stick.current = true; if (at) onLatest(); }} />
      {zoom && <Lightbox a={zoom} onClose={() => setZoom(null)} />}
    </>
  );
});

function eventLine(m: Message, people: People): string | null {
  const who = m.fromMe ? "You" : people.first(m.sender);
  if (m.itemType === 1) return "The people in this group changed";
  if (m.itemType === 2) return m.groupTitle ? `${who} named the conversation “${m.groupTitle}”` : `${who} removed the conversation's name`;
  if (m.itemType === 3) return `${who} updated the group`;
  return null;
}

function Bubble({ m, group, first, last, people, showReceipt, onZoom }: { m: Message; group: boolean; first: boolean; last: boolean; people: People; showReceipt: boolean; onZoom: (a: Attachment) => void }) {
  const text = m.text?.trim();
  const emoji = !!text && text.length < 24 && !m.subject && /^(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*\s*){1,3}$/u.test(text);
  const isApp = !!m.balloon && !m.balloon.includes("URLBalloonProvider");
  const receipt = m.error ? "Not delivered. Open Messages on your Mac to see why" : showReceipt ? (m.readAt ? `Read ${clock(m.readAt)}` : m.deliveredAt ? "Delivered" : m.service === "iMessage" ? "Sent" : "Sent as a text") : "";
  return (
    <article className={`msg ${m.fromMe ? "me" : "them"} ${m.service === "iMessage" ? "" : "sms"} ${first ? "first" : ""} ${last ? "last" : ""} ${group ? "group" : ""}`} title={clock(m.date)}>
      {group && !m.fromMe && first && <span className="who">{people.name(m.sender)}</span>}
      {m.replyPreview && !m.retracted && (
        <span className="quote"><Reply aria-hidden="true" />{m.replyPreview.fromMe ? "You" : people.first(m.replyPreview.sender)}: {m.replyPreview.text || (m.replyPreview.attachments ? "Attachment" : "Message")}</span>
      )}
      <div className="line">
        {group && !m.fromMe && <span className="gutter">{last && m.sender && <Face id={m.sender} people={people} />}</span>}
        <div className="stack">
          {m.retracted ? <div className="bubble ghost">{m.fromMe ? "You" : people.first(m.sender)} unsent a message</div> : <>
            {m.attachments.map((a) => <Media key={a.guid} a={a} onZoom={onZoom} />)}
            {text ? <div className={emoji ? "jumbo" : "bubble"}>{m.subject && <b>{m.subject}<br /></b>}{linkify(text)}</div>
              : isApp && !m.attachments.length ? <div className="bubble ghost">App message. Open it on your Mac or iPhone</div>
              : !m.attachments.length && <div className="bubble ghost">This message can't be shown here</div>}
          </>}
          {m.reactions.length > 0 && (
            <span className="tapbacks" title={m.reactions.map((r) => `${r.sender === "me" ? "You" : people.name(r.sender)}: ${r.emoji ?? r.type}`).join("\n")}>
              {[...new Set(m.reactions.map((r) => r.emoji ?? REACTIONS[r.type] ?? "💬"))].join("")}{m.reactions.length > 1 && <small>{m.reactions.length}</small>}
            </span>
          )}
        </div>
      </div>
      {(receipt || (m.editedAt && !m.retracted)) && <span className={`receipt ${m.error ? "bad" : ""}`}>{[m.editedAt && !m.retracted ? "Edited" : "", receipt].filter(Boolean).join(" · ")}</span>}
    </article>
  );
}

function linkify(text: string): ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]}'’])/g).map((s, i) => (i % 2 ? <a key={i} href={s} target="_blank" rel="noreferrer">{s}</a> : s));
}

function Media({ a, onZoom }: { a: Attachment; onZoom: (a: Attachment) => void }) {
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [play, setPlay] = useState(false);
  const src = `/api/attachments/${encodeURIComponent(a.guid)}`;
  const kind = a.mime.split("/")[0];
  if (failed) return <button className="file" onClick={() => setFailed(false)}><FileText /><span><b>{a.name}</b><small>Couldn't load it from your Mac. Press to retry</small></span></button>;
  if (kind === "image")
    return <button className={`photo ${a.sticker ? "sticker" : ""} ${ready ? "" : "wait"}`} onClick={() => onZoom(a)}><img src={src} alt={a.name} loading="lazy" onLoad={() => setReady(true)} onError={() => setFailed(true)} /></button>;
  if (kind === "video")
    return play ? <video className="photo" src={src} controls autoPlay playsInline onError={() => setFailed(true)} />
      : <button className="file" onClick={() => setPlay(true)}><span className="play" aria-hidden="true">▶</span><span><b>Play video</b><small>{fileSize(a.size)}</small></span></button>;
  if (kind === "audio") return <audio controls preload="none" src={src} onError={() => setFailed(true)} />;
  return <a className="file" href={src} download={a.name}><Download /><span><b>{a.name}</b><small>{fileSize(a.size)}</small></span></a>;
}

function Lightbox({ a, onClose }: { a: Attachment; onClose: () => void }) {
  const d = useRef<HTMLDialogElement>(null);
  useEffect(() => d.current!.showModal(), []);
  const src = `/api/attachments/${encodeURIComponent(a.guid)}`;
  return (
    <dialog ref={d} className="lightbox" onClose={onClose} onClick={(e) => { if (e.target === e.currentTarget) d.current!.close(); }} aria-label={a.name}>
      <img src={src} alt={a.name} />
      <div className="lightbox-tools"><a className="icon" href={src} download={a.name} aria-label="Download"><Download /></a><button className="icon" onClick={() => d.current!.close()} aria-label="Close"><X /></button></div>
    </dialog>
  );
}

function Pending({ o, macOnline, sms }: { o: Outgoing; macOnline: boolean; sms: boolean }) {
  const [error, setError] = useState("");
  const act = (p: Promise<unknown>) => p.catch((e) => setError(e.message));
  const label = o.status === "failed" ? `Didn't send: ${o.error ?? "unknown problem"}` : o.status === "queued" && !macOnline ? "Waiting for your Mac" : o.status === "sent" ? "Sent" : "Sending…";
  return (
    <article className={`msg me first last pending ${sms ? "sms" : ""}`}>
      <div className="line"><div className="stack">{o.fileName ? <div className="file"><Paperclip /><span><b>{o.fileName}</b></span></div> : <div className="bubble">{o.text}</div>}</div></div>
      <span className={`receipt ${o.status === "failed" ? "bad" : ""}`} role="status">
        {error || label}
        {o.status === "failed" && <button className="link" onClick={() => act(api(`/api/outbox/${o.id}/retry`, "POST", {}))}>Try again</button>}
        {(o.status === "failed" || (o.status === "queued" && !macOnline)) && <button className="link" onClick={() => act(api(`/api/outbox/${o.id}`, "DELETE"))}>Delete</button>}
      </span>
    </article>
  );
}

function Composer({ target, placeholder, onSent, disabled }: { target: Target; placeholder: string; onSent: () => void; disabled?: boolean }) {
  const key = "chat" in target ? `am-draft:${target.chat}` : "";
  const [text, setText] = useState(() => (key && sessionStorage.getItem(key)) || "");
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const el = input.current!;
    el.style.height = "0";
    el.style.height = `${el.scrollHeight}px`;
    if (key) sessionStorage.setItem(key, text);
  }, [text, key]);
  useEffect(() => { if (matchMedia("(min-width: 800px)").matches && key) input.current!.focus(); }, [key]);
  const add = (list: Iterable<File>) => {
    const all = [...list];
    if (all.some((f) => f.size > 100 * 1024 ** 2)) setError("Files can be up to 100 MB");
    setFiles((x) => [...x, ...all.filter((f) => f.size > 0 && f.size <= 100 * 1024 ** 2)]);
  };
  async function send() {
    const body = text.trim();
    if (busy || disabled || (!body && !files.length)) return;
    setBusy(true);
    setError("");
    try {
      for (const f of files) {
        await sendFile(target, f);
        setFiles((x) => x.filter((y) => y !== f));
      }
      if (body) await sendText(target, body);
      setText("");
      onSent();
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
    input.current?.focus();
  }
  return (
    <div className="composer-wrap" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); add(e.dataTransfer.files); }}>
      {error && <p className="alert" role="alert">{error}.</p>}
      {files.length > 0 && <div className="chips">{files.map((f, i) => <span key={i} className="chip">{f.name}<button aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((x) => x !== f))}><X /></button></span>)}</div>}
      <form className="composer" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <button type="button" className="icon" aria-label="Attach files" onClick={() => picker.current!.click()}><Paperclip /></button>
        <input ref={picker} type="file" multiple hidden onChange={(e) => { add(e.target.files ?? []); e.target.value = ""; }} />
        <textarea ref={input} rows={1} value={text} placeholder={placeholder} aria-label="Message" onChange={(e) => setText(e.target.value)}
          onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); add(e.clipboardData.files); } }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
        <button className="icon send" aria-label="Send" disabled={busy || disabled || (!text.trim() && !files.length)}><ArrowUp /></button>
      </form>
    </div>
  );
}

export function Compose({ people, chats, outbox, onBack, onOpen }: { people: People; chats: Chat[]; outbox: Outgoing[]; onBack: () => void; onOpen: (id: string) => void }) {
  const [to, setTo] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [service, setService] = useState("iMessage");
  const q = to.trim().toLowerCase();
  const matches = q && !picked ? people.all.filter((h) => h.name?.toLowerCase().includes(q) || h.id.includes(q.replace(/[()\s-]/g, "") || q)).slice(0, 8) : [];
  const recipient = picked ?? to.trim();
  const valid = recipient.includes("@") ? /.@.+\../.test(recipient) : recipient.replace(/\D/g, "").length >= 3;
  // Once the Mac reports the new conversation, move into it.
  const [sent, setSent] = useState(false);
  const waiting = useRef<string | null>(null);
  if (sent) waiting.current = outbox.at(-1)?.recipient ?? waiting.current;
  const arrived = waiting.current && chats.find((c) => c.id === `dm:${waiting.current}`)?.id;
  useEffect(() => { if (arrived) onOpen(arrived); }, [arrived]);
  function pick(id: string) {
    const existing = chats.find((c) => c.id === `dm:${id}`);
    if (existing) return onOpen(existing.id);
    setPicked(id);
    setTo(people.name(id));
  }
  return (
    <>
      <header className="thread-head"><button className="icon back" onClick={onBack} aria-label="Back to conversations"><ChevronLeft /></button><h2>New message</h2></header>
      <div className="to">
        <label htmlFor="to">To</label>
        <input id="to" autoFocus autoComplete="off" placeholder="Name, phone number, or email" value={to} onChange={(e) => { setTo(e.target.value); setPicked(null); }} />
        <div className="segmented" role="radiogroup" aria-label="Send as">{["iMessage", "SMS"].map((s) => <button key={s} type="button" role="radio" aria-checked={service === s} onClick={() => setService(s)}>{s === "SMS" ? "Text" : s}</button>)}</div>
      </div>
      <div className="scroll">
        <div className="messages">
          {matches.map((h) => <button key={h.id} className="row" onClick={() => pick(h.id)}><Face id={h.id} people={people} /><span className="row-main"><b>{people.name(h.id)}</b><span className="row-sub">{formatAddress(h.id)}</span></span></button>)}
          {outbox.map((o) => <Pending key={o.id} o={o} macOnline sms={service === "SMS"} />)}
        </div>
      </div>
      <Composer target={{ to: recipient, service }} placeholder={service === "SMS" ? "Text message" : "iMessage"} disabled={!valid} onSent={() => setSent(true)} />
    </>
  );
}
