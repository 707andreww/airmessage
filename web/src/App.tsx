import { useCallback, useEffect, useState } from "react";
import { api, type ServerState } from "./lib";
import { Setup } from "./Setup";
import { Authorize, SignIn } from "./Entry";
import { Messages } from "./Messages";
import { clearCache } from "./cache";

export function App() {
  const [state, setState] = useState<ServerState | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    setError("");
    api<ServerState>("/api/state").then(setState, (e) => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const signedOut = useCallback(() => { void clearCache().then(load); }, [load]);

  const grant = new URLSearchParams(location.search).get("authorize");
  return (
    <>
      <div className="sky" aria-hidden="true" />
      {error ? (
        <main className="entry"><div className="glass card"><h1>No connection</h1><p>{error}.</p><button className="btn primary" onClick={load}>Try again</button></div></main>
      ) : !state ? null
        : !state.ready ? <Setup state={state} onDone={load} />
        : !state.signedIn ? <SignIn />
        : grant ? <Authorize grant={grant} />
        : <Messages onSignedOut={signedOut} />}
    </>
  );
}
