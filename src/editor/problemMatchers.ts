export type ProblemSeverity = "error" | "warning" | "note";

export type Problem = {
  severity: ProblemSeverity;
  path: string;
  line: number;
  column: number;
  message: string;
  raw: string;
};

/** `ruta:línea[:columna]: error|warning|note: mensaje` (GCC y Clang); admite rutas `C:\...`. */
const GCC_CLANG = /^((?:[A-Za-z]:)?[^:]+):(\d+):(?:(\d+):)?\s*(fatal error|error|warning|note):\s*(.*)$/;
const ANSI_COLORS = /\x1b\[[0-9;]*[mK]/g;

function parseLine(line: string): Problem | null {
  const raw = line.replace(ANSI_COLORS, "").trimEnd();
  const match = GCC_CLANG.exec(raw);
  if (!match) return null;
  const kind = match[4]!;
  return {
    severity: kind === "warning" || kind === "note" ? kind : "error",
    path: match[1]!.trim(),
    line: Number(match[2]),
    column: Number(match[3] ?? 1),
    message: match[5]!,
    raw,
  };
}

export class ProblemCollector {
  private problems = new Map<string, Problem>();

  reset(): void {
    this.problems.clear();
  }

  /** Procesa una línea y devuelve los problemas nuevos (sin repetir los ya vistos). */
  add(line: string): Problem[] {
    const problem = parseLine(line);
    if (!problem || this.problems.has(problem.raw)) return [];
    this.problems.set(problem.raw, problem);
    return [problem];
  }

  parseText(text: string): Problem[] {
    return text.split(/\r?\n/).flatMap((line) => this.add(line));
  }

  all(): Problem[] {
    return [...this.problems.values()];
  }
}

export function resolveProblemPath(path: string, root: string | null): string {
  const normalized = path.replace(/\\/g, "/");
  if (!root || /^(\/|[A-Za-z]:\/)/.test(normalized)) return normalized;
  return `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/${normalized.replace(/^(\.\/)+/, "")}`;
}
