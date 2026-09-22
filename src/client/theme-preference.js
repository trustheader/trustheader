export const THEME_STORAGE_KEY = "trustheader-theme";

const supportedThemes = new Set(["system", "light", "dark"]);

export function readThemePreference(storage = browserStorage()) {
  if (storage === null) return "system";
  try {
    const value = storage.getItem(THEME_STORAGE_KEY);
    return supportedThemes.has(value) ? value : "system";
  } catch {
    return "system";
  }
}

export function writeThemePreference(storage = browserStorage(), theme) {
  if (storage === null || !supportedThemes.has(theme)) return;
  try {
    storage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // A disabled storage backend should not make the application unusable.
  }
}

export function resolveThemePreference(theme, media = browserThemeMedia()) {
  if (theme === "dark" || theme === "light") return theme;
  return media?.matches ? "dark" : "light";
}

export function applyThemePreference(root = browserRoot(), theme, media = browserThemeMedia()) {
  if (root === null || !supportedThemes.has(theme)) return;
  root.setAttribute("data-theme", resolveThemePreference(theme, media));
}

function browserStorage() {
  if (typeof globalThis.window === "undefined") return null;
  try {
    return globalThis.window.localStorage ?? null;
  } catch {
    return null;
  }
}

function browserRoot() {
  if (typeof globalThis.document === "undefined") return null;
  return globalThis.document.documentElement ?? null;
}

function browserThemeMedia() {
  if (typeof globalThis.window?.matchMedia !== "function") return null;
  return globalThis.window.matchMedia("(prefers-color-scheme: dark)");
}
