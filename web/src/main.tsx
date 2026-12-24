import { createRoot } from "react-dom/client";
import "@fontsource-variable/figtree";
import "./style.css";
import { App } from "./App";
import { applyPrefs, loadPrefs } from "./prefs";

applyPrefs(loadPrefs());
createRoot(document.getElementById("root")!).render(<App />);
