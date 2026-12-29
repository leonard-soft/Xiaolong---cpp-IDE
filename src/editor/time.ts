const RELATIVE = new Intl.RelativeTimeFormat("es", { numeric: "auto" });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [["year", 31_536_000], ["month", 2_592_000], ["week", 604_800], ["day", 86_400], ["hour", 3_600], ["minute", 60]];

/** Tiempo transcurrido desde `time` (en milisegundos), como "hace 3 días". */
export function timeAgo(time: number): string {
  const seconds = Math.round((Date.now() - time) / 1000);
  for (const [unit, size] of UNITS) if (seconds >= size) return RELATIVE.format(-Math.floor(seconds / size), unit);
  return "ahora mismo";
}
