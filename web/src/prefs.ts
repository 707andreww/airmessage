export type Theme = "dusk" | "lagoon" | "daylight";
export type Size = "regular" | "large" | "headset";
export interface Prefs { theme: Theme; size: Size; sound: boolean; notify: boolean }

const isHeadset = /OculusBrowser|Quest|Wolvic|PicoBrowser|VR/i.test(navigator.userAgent);
const defaults: Prefs = { theme: "dusk", size: isHeadset ? "headset" : "regular", sound: true, notify: false };

export function loadPrefs(): Prefs {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem("am-prefs") ?? "{}") };
  } catch {
    return defaults;
  }
}
export function applyPrefs(p: Prefs) {
  document.documentElement.dataset.theme = p.theme;
  document.documentElement.dataset.size = p.size;
}
export function savePrefs(p: Prefs) {
  localStorage.setItem("am-prefs", JSON.stringify(p));
  applyPrefs(p);
}
