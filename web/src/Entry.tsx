import { useEffect, useState } from "react";
import { Check, Laptop } from "lucide-react";
import { api } from "./lib";

const REASONS: Record<string, string> = {
  denied: "That Google account isn't the owner of this AirMessage. Pick the one you entered during setup.",
  expired: "That sign-in took too long. Try it again.",
  cancelled: "Sign-in was cancelled.",
  failed: "Google sign-in didn't work. If it keeps happening, check the client secret and redirect address in Google Cloud.",
};

export function SignIn() {
  const reason = REASONS[new URLSearchParams(location.search).get("signin") ?? ""];
  return (
    <main className="entry">
      <div className="glass card center">
        <img src="/icon.svg" alt="" className="logo" />
        <h1>AirMessage</h1>
        <p>Your iMessages, anywhere you can open a browser.</p>
        {reason && <p className="alert" role="alert">{reason}</p>}
        <a className="btn primary wide" href="/auth/google"><GoogleMark /> Sign in with Google</a>
      </div>
    </main>
  );
}

export function Authorize({ grant }: { grant: string }) {
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [redirect, setRedirect] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ name: string }>(`/api/grants/${grant}`).then((r) => setName(r.name), (e) => setError(e.message));
  }, [grant]);
  async function approve() {
    setBusy(true);
    try {
      const r = await api<{ redirect: string }>(`/api/grants/${grant}/approve`, "POST", {});
      setRedirect(r.redirect);
      location.href = r.redirect;
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  }
  return (
    <main className="entry">
      <div className="glass card center">
        <div className="badge">{redirect ? <Check /> : <Laptop />}</div>
        {redirect ? (
          <><h1>{name} is authorized</h1><p>Head back to the Mac app. If nothing happened there, <a href={redirect}>open AirMessage</a>.</p></>
        ) : error ? (
          <><h1>Couldn't authorize</h1><p className="alert" role="alert">{error}.</p><a className="btn" href="/">Go to messages</a></>
        ) : (
          <>
            <h1>Authorize {name || "this Mac"}?</h1>
            <p>It will send your iMessages to this server and send messages you write here. Any Mac you linked before gets disconnected.</p>
            <button className="btn primary wide" onClick={approve} disabled={!name || busy}>Authorize</button>
            <a className="btn quiet wide" href="/">Cancel</a>
          </>
        )}
      </div>
    </main>
  );
}

export const GoogleMark = () => (
  <svg viewBox="0 0 24 24" width="1.25em" height="1.25em" aria-hidden="true" className="gmark">
    <path fill="#4285F4" d="M22.5 12.3c0-.8-.1-1.5-.2-2.3H12v4.3h5.9a5 5 0 0 1-2.2 3.3v2.8h3.5c2.1-1.900 3.300-4.800 3.300-8.100z" />
    <path fill="#34A853" d="M12 23c3 0 5.500-1 7.300-2.600l-3.600-2.800c-1 .7-2.200 1.100-3.700 1.100-2.900 0-5.300-1.900-6.200-4.500H2.200v2.800A11 11 0 0 0 12 23z" />
    <path fill="#FBBC05" d="M5.800 14.200a6.600 6.600 0 0 1 0-4.300V7H2.200a11 11 0 0 0 0 9.900z" />
    <path fill="#EA4335" d="M12 5.400c1.600 0 3.100.6 4.200 1.600l3.200-3.100A11 11 0 0 0 2.200 7l3.600 2.900C6.700 7.300 9.100 5.400 12 5.400z" />
  </svg>
);
