/** Zona donde caería el archivo y qué hacer al soltarlo. */
export type DropZone = { left: number; top: number; width: number; height: number; drop: () => void };

const THRESHOLD = 5;

/**
 * Permite arrastrar `el` hasta un editor e ilumina la zona donde quedará.
 * Usa eventos de puntero: Tauri captura el arrastre nativo de HTML5.
 */
export function makeDraggable(el: HTMLElement, name: string, locate: (x: number, y: number) => DropZone | null): void {
  el.addEventListener("pointerdown", (start) => {
    if (start.button !== 0 || start.pointerType === "touch" || (start.target as Element).closest(".tab-close")) return;
    let label: HTMLElement | null = null;
    let marker: HTMLElement | null = null;
    let zone: DropZone | null = null;

    const move = (e: PointerEvent) => {
      if (!label || !marker) {
        if (Math.hypot(e.clientX - start.clientX, e.clientY - start.clientY) < THRESHOLD) return;
        label = document.createElement("div");
        label.className = "drag-label";
        label.textContent = name;
        marker = document.createElement("div");
        marker.className = "drop-zone hidden";
        document.body.append(marker, label);
        document.body.classList.add("is-dragging-file");
        getSelection()?.removeAllRanges();
      }
      label.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 12}px)`;
      zone = locate(e.clientX, e.clientY);
      marker.classList.toggle("hidden", !zone);
      if (zone) for (const side of ["left", "top", "width", "height"] as const) marker.style[side] = `${zone[side]}px`;
    };
    const finish = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", finish);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", finish);
      label?.remove();
      marker?.remove();
      document.body.classList.remove("is-dragging-file");
    };
    const swallowClick = (e: Event) => { e.preventDefault(); e.stopPropagation(); };
    const up = () => {
      const dragged = label !== null;
      finish();
      if (!dragged) return;
      // Soltar sobre la propia pestaña no cuenta como un clic.
      document.addEventListener("click", swallowClick, true);
      setTimeout(() => document.removeEventListener("click", swallowClick, true));
      zone?.drop();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !label) return;
      e.preventDefault();
      e.stopPropagation();
      finish();
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", finish);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", finish);
  });
}
