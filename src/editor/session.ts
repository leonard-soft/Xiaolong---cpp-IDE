const SESSION_STORAGE_KEY = "cpp-ide.session.v1";

export type Session = { root: string | null; files: string[]; active: string | null; /** Archivo del segundo editor con la vista dividida. */ split: string | null };

export function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Session> | null;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      root: typeof parsed.root === "string" ? parsed.root : null,
      files: Array.isArray(parsed.files) ? parsed.files.filter((f) => typeof f === "string") : [],
      active: typeof parsed.active === "string" ? parsed.active : null,
      split: typeof parsed.split === "string" ? parsed.split : null,
    };
  } catch {
    return null;
  }
}

export function saveSession(session: Session): void {
  try {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Sin localStorage la sesión simplemente no se recuerda.
  }
}
