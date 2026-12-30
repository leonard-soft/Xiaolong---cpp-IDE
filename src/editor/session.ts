const SESSION_STORAGE_KEY = "cpp-ide.session.v1";
const AGENT_PANEL_KEY = "cpp-ide.agent-panel.v1";
const PANEL_HEIGHT_KEY = "cpp-ide.panel-height.v1";

export type Session = { root: string | null; files: string[]; active: string | null; /** Archivo del segundo editor con la vista dividida. */ split: string | null; /** Markdown de la vista previa. */ preview: string | null };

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
      preview: typeof parsed.preview === "string" ? parsed.preview : null,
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

/** Si el panel de agentes estaba abierto y su ancho, o 0 si nunca se cambió. */
export function loadAgentPanel(): { open: boolean; width: number } {
  try {
    const parsed = JSON.parse(localStorage.getItem(AGENT_PANEL_KEY) ?? "null") as { open?: unknown; width?: unknown } | null;
    return { open: parsed?.open === true, width: Number(parsed?.width) || 0 };
  } catch {
    return { open: false, width: 0 };
  }
}

export function saveAgentPanel(panel: { open: boolean; width: number }): void {
  try {
    localStorage.setItem(AGENT_PANEL_KEY, JSON.stringify(panel));
  } catch {
    // Sin localStorage el panel simplemente no se recuerda.
  }
}

/** Altura del panel inferior, o 0 si nunca se cambió. */
export function loadPanelHeight(): number {
  try {
    return Number(localStorage.getItem(PANEL_HEIGHT_KEY)) || 0;
  } catch {
    return 0;
  }
}

export function savePanelHeight(height: number): void {
  try {
    localStorage.setItem(PANEL_HEIGHT_KEY, String(height));
  } catch {
    // Sin localStorage la altura simplemente no se recuerda.
  }
}
