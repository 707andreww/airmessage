import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { MAC_APP_URL, ago, api, type Bootstrap } from "./lib";
import type { Prefs, Size, Theme } from "./prefs";

const THEMES: [Theme, string][] = [["dusk", "Dusk"], ["lagoon", "Lagoon"], ["daylight", "Daylight"]];
const SIZES: [Size, string][] = [["regular", "Regular"], ["large", "Large"], ["headset", "Headset"]];

export function Settings({ data, prefs, onPrefs, onClose, onSignedOut }: { data: Bootstrap; prefs: Prefs; onPrefs: (p: Prefs) => void; onClose: () => void; onSignedOut: () => void }) {
  const d = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState("");
  const [unlinking, setUnlinking] = useState(false);
  useEffect(() => d.current!.showModal(), []);
  const act = (p: Promise<unknown>, then?: () => void) => p.then(then, (e) => setError(e.message));
  async function notify(on: boolean) {
    if (on && (!("Notification" in window) || (await Notification.requestPermission()) !== "granted")) return setError("This browser is blocking notifications. Allow them for this site first");
    onPrefs({ ...prefs, notify: on });
  }
  return (
    <dialog ref={d} className="glass sheet" onClose={onClose} onClick={(e) => { if (e.target === e.currentTarget) d.current!.close(); }} aria-labelledby="settings">
      <div className="sheet-body">
        <header><h1 id="settings">Settings</h1><button className="icon" onClick={() => d.current!.close()} aria-label="Close"><X /></button></header>
        {error && <p className="alert" role="alert">{error}.</p>}
        <section>
          <h2>Scene</h2>
          <div className="scenes" role="radiogroup" aria-label="Scene">{THEMES.map(([id, n]) => <button key={id} role="radio" aria-checked={prefs.theme === id} data-theme={id} onClick={() => onPrefs({ ...prefs, theme: id })}><span className="swatch" />{n}</button>)}</div>
        </section>
        <section>
          <h2>Size</h2>
          <div className="segmented" role="radiogroup" aria-label="Size">{SIZES.map(([id, n]) => <button key={id} role="radio" aria-checked={prefs.size === id} onClick={() => onPrefs({ ...prefs, size: id })}>{n}</button>)}</div>
        </section>
        <section>
          <h2>Alerts</h2>
          <label className="switch">Play a sound<input type="checkbox" role="switch" checked={prefs.sound} onChange={(e) => onPrefs({ ...prefs, sound: e.target.checked })} /></label>
          <label className="switch">Browser notifications<input type="checkbox" role="switch" checked={prefs.notify} onChange={(e) => void notify(e.target.checked)} /></label>
        </section>
        <section>
          <h2>Mac</h2>
          {data.mac ? <>
            <p className="pairline"><i className={data.mac.online ? "dot on" : "dot"} /><b>{data.mac.name}</b> {data.mac.online ? "Connected" : `Last seen ${ago(data.mac.lastSeen)}`}{data.mac.info.macos && ` · macOS ${data.mac.info.macos}`}</p>
            {unlinking ? <div className="confirm"><p>Your Mac stops syncing until you connect it again. Messages already here stay.</p><button className="btn danger" onClick={() => act(api("/api/mac", "DELETE"), () => setUnlinking(false))}>Unlink Mac</button><button className="btn quiet" onClick={() => setUnlinking(false)}>Keep it</button></div>
              : <button className="btn" onClick={() => setUnlinking(true)}>Unlink Mac</button>}
            <p className="hint">Using {(data.storage.bytes / 1024 ** 2).toFixed(1)} of {Math.round(data.storage.limit / 1024 ** 2)} MB. You can clear it from the Mac app.</p>
          </> : <a className="btn" href={MAC_APP_URL}>Download the Mac app</a>}
        </section>
        <section>
          <h2>Account</h2>
          <p className="hint">{data.owner}</p>
          <div className="buttons"><button className="btn" onClick={() => act(api("/api/signout", "POST", {}), onSignedOut)}>Sign out</button><button className="btn" onClick={() => act(api("/api/signout-everywhere", "POST", {}), onSignedOut)}>Sign out everywhere</button></div>
        </section>
      </div>
    </dialog>
  );
}
