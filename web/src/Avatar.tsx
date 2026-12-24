import { Users } from "lucide-react";
import type { Chat, People } from "./lib";

const hue = (s: string) => [212, 168, 28, 342, 262, 96][[...s].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % 6];

export function Face({ id, people }: { id: string; people: People }) {
  const photo = people.photo(id);
  if (photo) return <img className="face" src={photo} alt="" loading="lazy" />;
  const name = people.name(id);
  const initials = /^[\p{L}]/u.test(name) && !name.includes("@") ? name.split(/\s+/).slice(0, 2).map((w) => [...w][0]).join("").toUpperCase() : "#";
  return <span className="face" style={{ "--h": hue(id) } as React.CSSProperties} aria-hidden="true">{initials}</span>;
}
export function Avatar({ chat, people }: { chat: Chat; people: People }) {
  if (!chat.isGroup) return <Face id={chat.identifier} people={people} />;
  const two = chat.participants.slice(0, 2);
  if (two.length < 2) return <span className="face" style={{ "--h": hue(chat.id) } as React.CSSProperties} aria-hidden="true"><Users /></span>;
  return <span className="face pair" aria-hidden="true">{two.map((p) => <Face key={p} id={p} people={people} />)}</span>;
}
