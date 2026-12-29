export type DiffLine = { kind: "add" | "del" | "same" | "gap"; text: string };

/** Por encima de este tamaño se da por cambiado todo el tramo distinto. */
const MAX_CELLS = 400_000;
const CONTEXT = 2;

function compareLines(before: string, after: string): DiffLine[] {
  const a = before ? before.replace(/\n$/, "").split("\n") : [];
  const b = after ? after.replace(/\n$/, "").split("\n") : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(start, a.length - end);
  const y = b.slice(start, b.length - end);

  const lines: DiffLine[] = a.slice(0, start).map((text) => ({ kind: "same", text }));
  if (x.length * y.length > MAX_CELLS) {
    lines.push(...x.map((text): DiffLine => ({ kind: "del", text })), ...y.map((text): DiffLine => ({ kind: "add", text })));
  } else {
    // lcs[i][j]: líneas comunes entre x desde i e y desde j.
    const width = y.length + 1;
    const lcs = new Uint32Array((x.length + 1) * width);
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        lcs[i * width + j] = x[i] === y[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { lines.push({ kind: "same", text: x[i]! }); i++; j++; }
      else if (i < x.length && (j >= y.length || lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!)) lines.push({ kind: "del", text: x[i++]! });
      else lines.push({ kind: "add", text: y[j++]! });
    }
  }
  lines.push(...a.slice(a.length - end).map((text): DiffLine => ({ kind: "same", text })));
  return lines;
}

/** Tramo distinto: `added` líneas de `after` desde `line` (la primera es 1) sustituyen a `removed`. */
export type LineChange = { line: number; added: number; removed: string[] };

export function lineChanges(before: string, after: string): LineChange[] {
  const changes: LineChange[] = [];
  let line = 1;
  let open: LineChange | null = null;
  for (const { kind, text } of compareLines(before, after)) {
    if (kind === "same") { open = null; line++; continue; }
    if (!open) { open = { line, added: 0, removed: [] }; changes.push(open); }
    if (kind === "del") open.removed.push(text); else { open.added++; line++; }
  }
  return changes;
}

/** Diferencias por líneas, con un poco de contexto alrededor de cada cambio. */
export function lineDiff(before: string, after: string): DiffLine[] {
  const lines = compareLines(before, after);
  const near = lines.map(() => false);
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let k = Math.max(0, index - CONTEXT); k <= Math.min(lines.length - 1, index + CONTEXT); k++) near[k] = true;
  });
  const shown: DiffLine[] = [];
  lines.forEach((line, index) => {
    if (near[index]) shown.push(line);
    else if (shown.length && shown[shown.length - 1]!.kind !== "gap") shown.push({ kind: "gap", text: "" });
  });
  if (shown[shown.length - 1]?.kind === "gap") shown.pop();
  return shown;
}
