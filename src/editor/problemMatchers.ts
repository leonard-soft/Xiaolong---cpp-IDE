import { pathFromUri } from "./workspace";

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

/** Una llamada en la traza de Python y su última línea: `ValueError: mensaje`. */
const PYTHON_FRAME = /^\s+File "([^"]+)", line (\d+)/;
const PYTHON_ERROR = /^[A-Za-z_][\w.]*(?::\s.*)?$/;
const PYTHON_LIBRARY = /^<|[\\/](?:site-packages|lib(?:64)?[\\/]python[\d.]*|Lib)[\\/]/;
/** Node: `ruta.js:línea` antes del código, `TypeError: mensaje` y las llamadas `at f (ruta:línea:columna)`. */
const NODE_PLACE = /^((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/]).*\.[cm]?[jt]s):(\d+)$/;
const NODE_ERROR = /^(?:Uncaught )?([A-Z]\w*Error(?: \[\w+\])?: .*)$/;
const NODE_CALL = /^\s+at .*?((?:file:\/\/)?(?:\/|[A-Za-z]:[\\/])[^()]*):(\d+):(\d+)\)?$/;

/** Compilador de TypeScript: `ruta.ts(línea,columna): error TS2322: mensaje`, o con dos puntos y guion en colores. */
const TSC = /^(.+\.[cm]?tsx?)(?:\((\d+),(\d+)\):|:(\d+):(\d+) -) (error|warning) (TS\d+: .*)$/;

type Place = { path: string; line: number };

function parseCompiler(raw: string): Problem | null {
  const tsc = TSC.exec(raw);
  if (tsc) return { severity: tsc[6] as ProblemSeverity, path: tsc[1]!, line: Number(tsc[2] ?? tsc[4]), column: Number(tsc[3] ?? tsc[5]), message: tsc[7]!, raw };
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
  private pythonPlace: Place | null = null;
  private nodePlace: Place | null = null;
  /** Error de Node cuyo lugar se conoce en la línea siguiente. */
  private nodeError: string | null = null;

  reset(): void {
    this.problems.clear();
    this.pythonPlace = this.nodePlace = this.nodeError = null;
  }

  private parse(raw: string): Problem | null {
    const error = (place: Place, message: string, column = 1): Problem =>
      ({ severity: "error", path: pathFromUri(place.path), line: place.line, column, message, raw: `${place.path}:${place.line}: ${message}` });

    const frame = PYTHON_FRAME.exec(raw);
    if (frame) {
      // Interesa la última línea del usuario, no la de la biblioteca que falló.
      if (!this.pythonPlace || !PYTHON_LIBRARY.test(frame[1]!)) this.pythonPlace = { path: frame[1]!, line: Number(frame[2]) };
      return null;
    }
    if (this.pythonPlace && PYTHON_ERROR.test(raw)) {
      const place = this.pythonPlace;
      this.pythonPlace = null;
      return error(place, raw);
    }

    const nodePlace = NODE_PLACE.exec(raw);
    if (nodePlace) { this.nodePlace = { path: nodePlace[1]!, line: Number(nodePlace[2]) }; return null; }
    const nodeError = NODE_ERROR.exec(raw)?.[1];
    if (nodeError) {
      const place = this.nodePlace;
      this.nodePlace = null;
      if (place) return error(place, nodeError);
      this.nodeError = nodeError;
      return null;
    }
    const call = this.nodeError && NODE_CALL.exec(raw);
    if (call) {
      const message = this.nodeError!;
      this.nodeError = null;
      return error({ path: call[1]!, line: Number(call[2]) }, message, Number(call[3]));
    }
    return parseCompiler(raw);
  }

  /** Procesa una línea y devuelve los problemas nuevos (sin repetir los ya vistos). */
  add(line: string): Problem[] {
    const problem = this.parse(line.replace(ANSI_COLORS, "").trimEnd());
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
