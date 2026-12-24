import { useState, type FormEvent, type ReactNode } from "react";
import { Check, Copy, Database, FileJson, KeyRound, Mail } from "lucide-react";
import { api, type ServerState } from "./lib";

export function Setup({ state, onDone }: { state: ServerState; onDone: () => void }) {
  const [pin, setPin] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [builtin, setBuiltin] = useState(!!state.builtinDatabase);
  const [f, setF] = useState({ databaseUrl: "", googleClientId: "", googleClientSecret: "", ownerEmail: "" });
  const [copied, setCopied] = useState(false);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });

  async function run(e: FormEvent, job: () => Promise<unknown>, then: () => void) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await job();
      then();
    } catch (err) {
      setError((err as Error).message);
    }
    setBusy(false);
  }
  async function readJson(file?: File) {
    if (!file) return;
    try {
      const j = JSON.parse(await file.text());
      const c = j.web ?? j;
      if (!c.client_id || !c.client_secret) throw new Error();
      setF((x) => ({ ...x, googleClientId: c.client_id, googleClientSecret: c.client_secret }));
      setError("");
    } catch {
      setError("That isn't a Google web client file. Download the JSON from your OAuth client's page");
    }
  }

  if (!unlocked)
    return (
      <main className="entry">
        <form className="glass card center" onSubmit={(e) => run(e, () => api("/api/setup/pin", "POST", { pin }), () => setUnlocked(true))}>
          <img src="/icon.svg" alt="" className="logo" />
          <h1>Set up AirMessage</h1>
          <label htmlFor="pin">Enter your setup PIN</label>
          <input id="pin" className="pin" inputMode="numeric" autoComplete="off" autoFocus maxLength={8} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} />
          {error && <p className="alert" role="alert">{error}.</p>}
          <button className="btn primary wide" disabled={busy || !pin}>Continue</button>
        </form>
      </main>
    );

  return (
    <main className="entry top">
      <form className="glass card setup" onSubmit={(e) => run(e, () => api("/api/setup", "POST", { pin, useBuiltinDatabase: builtin, ...f }), onDone)}>
        <h1>Set up AirMessage</h1>
        <Section icon={<Database />} title="Database">
          {state.builtinDatabase && (
            <div className="segmented" role="radiogroup" aria-label="Database">
              <button type="button" role="radio" aria-checked={builtin} onClick={() => setBuiltin(true)}>Built in</button>
              <button type="button" role="radio" aria-checked={!builtin} onClick={() => setBuiltin(false)}>My own Postgres</button>
            </div>
          )}
          {builtin ? <p className="hint">A private Postgres is already running next to AirMessage on your server.</p> : (
            <label>Connection URL
              <input type="password" autoComplete="off" required placeholder="postgres://user:password@host:5432/airmessage" value={f.databaseUrl} onChange={set("databaseUrl")} />
            </label>
          )}
        </Section>
        <Section icon={<KeyRound />} title="Google login">
          <p className="hint">In <a href="https://console.cloud.google.com/auth/clients" target="_blank" rel="noreferrer">Google Cloud</a>, create an OAuth client of type Web application. Add this as its authorized redirect URI:</p>
          <button type="button" className="copy" onClick={() => navigator.clipboard.writeText(state.redirectUri!).then(() => setCopied(true))}>
            <code>{state.redirectUri}</code>{copied ? <Check /> : <Copy />}<span className="sr" role="status">{copied ? "Copied" : "Copy"}</span>
          </button>
          <label className="drop" onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); void readJson(e.dataTransfer.files[0]); }}>
            <FileJson /> Drop in the JSON file Google gives you, or choose it
            <input type="file" accept=".json,application/json" className="sr" onChange={(e) => void readJson(e.target.files?.[0])} />
          </label>
          <label>Client ID<input required autoComplete="off" spellCheck={false} value={f.googleClientId} onChange={set("googleClientId")} /></label>
          <label>Client secret<input required type="password" autoComplete="off" value={f.googleClientSecret} onChange={set("googleClientSecret")} /></label>
        </Section>
        <Section icon={<Mail />} title="Owner">
          <label>Your Google email<input required type="email" autoComplete="email" value={f.ownerEmail} onChange={set("ownerEmail")} /></label>
          <p className="hint">The only account that can ever sign in here.</p>
        </Section>
        {error && <p className="alert" role="alert">{error}.</p>}
        <button className="btn primary wide" disabled={busy}>{busy ? "Checking everything…" : "Finish setup"}</button>
      </form>
    </main>
  );
}

const Section = ({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) => (
  <section><h2>{icon}{title}</h2>{children}</section>
);
