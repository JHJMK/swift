/** context-menu.ts draws the document's own right-click menu in the page.
 * The system menu of the web view is not made of the app's parts, so the
 * editor shows its own, as it shows the slash menu, and cancels the system
 * one. Entries may carry a submenu (children) or a colour palette, as the
 * table's cell menu does. */

export interface ContextMenuAction {
  label: string;
  /** SVG markup of a stroked 24×24 icon. */
  icon?: string;
  shortcut?: string;
  disabled?: boolean;
  /** A tick drawn before the label for a toggle that is on. */
  checked?: boolean;
  /** A colour box drawn at the right, before the submenu arrow. */
  swatch?: string;
  /** A submenu opened to the right of this item. */
  children?: ContextMenuEntry[];
  run?(): void;
}

export interface ContextMenuSeparator {
  separator: true;
}

/** A colour grid with a reset button, as the cell background picker. */
export interface ContextMenuPalette {
  palette: true;
  colors: Array<{ value: string; label: string }>;
  current: string;
  pick(value: string): void;
  reset(): void;
}

export type ContextMenuEntry = ContextMenuAction | ContextMenuSeparator | ContextMenuPalette;

/** SEPARATOR draws a rule between groups of actions. */
export const SEPARATOR: ContextMenuSeparator = { separator: true };

interface OpenMenu {
  el: HTMLDivElement;
  buttons: HTMLButtonElement[];
  parent: OpenMenu | null;
}

let root: OpenMenu | null = null;
let open: OpenMenu[] = [];

/** showContextMenu opens the menu at a position of the page. */
export function showContextMenu(x: number, y: number, entries: ContextMenuEntry[]): void {
  closeContextMenu();
  root = buildMenu(entries, null);
  open = [root];
  document.body.appendChild(root.el);
  place(root.el, x, y);
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("blur", closeContextMenu);
  window.addEventListener("resize", closeContextMenu);
  window.addEventListener("scroll", onScroll, true);
}

function buildMenu(entries: ContextMenuEntry[], parent: OpenMenu | null): OpenMenu {
  const el = document.createElement("div");
  el.className = "editor-menu";
  el.setAttribute("role", "menu");
  const buttons: HTMLButtonElement[] = [];
  const m: OpenMenu = { el, buttons, parent };
  for (const entry of entries) {
    if ("separator" in entry) {
      const line = document.createElement("div");
      line.className = "editor-menu-sep";
      line.setAttribute("role", "separator");
      el.appendChild(line);
      continue;
    }
    if ("palette" in entry) {
      el.appendChild(buildPalette(entry, m));
      continue;
    }
    const item = document.createElement("button");
    item.type = "button";
    item.className = "editor-menu-item";
    item.setAttribute("role", "menuitem");
    item.disabled = Boolean(entry.disabled);
    if (entry.checked) {
      const tick = document.createElement("span");
      tick.className = "editor-menu-tick";
      tick.textContent = "✓";
      item.appendChild(tick);
    }
    if (entry.icon) {
      const icon = document.createElement("span");
      icon.className = "editor-menu-icon";
      icon.innerHTML = entry.icon;
      item.appendChild(icon);
    }
    const label = document.createElement("span");
    label.className = "editor-menu-label";
    label.textContent = entry.label;
    item.appendChild(label);
    if (entry.swatch !== undefined) {
      const sw = document.createElement("span");
      sw.className = "editor-menu-swatch";
      if (entry.swatch) sw.style.background = entry.swatch;
      else sw.classList.add("is-none");
      item.appendChild(sw);
    }
    if (entry.shortcut) {
      const shortcut = document.createElement("span");
      shortcut.className = "editor-menu-shortcut";
      shortcut.textContent = entry.shortcut;
      item.appendChild(shortcut);
    }
    if (entry.children) {
      const arrow = document.createElement("span");
      arrow.className = "editor-menu-arrow";
      arrow.textContent = "›";
      item.appendChild(arrow);
      item.addEventListener("mouseenter", () => openSubmenu(m, item, entry.children!));
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        openSubmenu(m, item, entry.children!);
      });
    } else {
      // Keep the editor's selection, and its focus, while the menu is up:
      // copy and cut act on it once one of them is chosen.
      item.addEventListener("mousedown", (event) => event.preventDefault());
      item.addEventListener("click", () => {
        closeContextMenu();
        entry.run?.();
      });
      item.addEventListener("mouseenter", () => closeSubmenusBelow(m));
    }
    el.appendChild(item);
    buttons.push(item);
  }
  return m;
}

function buildPalette(entry: ContextMenuPalette, m: OpenMenu): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "editor-menu-palette";
  const grid = document.createElement("div");
  grid.className = "editor-menu-palette-grid";
  for (const c of entry.colors) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "editor-menu-color";
    b.title = c.label;
    b.setAttribute("aria-label", c.label);
    if (c.value) b.style.background = c.value;
    else b.classList.add("is-none");
    if (entry.current === c.value) b.classList.add("is-current");
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", () => {
      closeContextMenu();
      entry.pick(c.value);
    });
    grid.appendChild(b);
  }
  wrap.appendChild(grid);
  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "editor-menu-palette-reset";
  reset.textContent = "恢复默认";
  reset.addEventListener("mousedown", (e) => e.preventDefault());
  reset.addEventListener("click", () => {
    closeContextMenu();
    entry.reset();
  });
  wrap.appendChild(reset);
  void m;
  return wrap;
}

function openSubmenu(parent: OpenMenu, item: HTMLButtonElement, entries: ContextMenuEntry[]): void {
  closeSubmenusBelow(parent);
  const sub = buildMenu(entries, parent);
  open.push(sub);
  document.body.appendChild(sub.el);
  const r = item.getBoundingClientRect();
  place(sub.el, r.right - 4, r.top - 6);
  item.classList.add("is-open");
}

function closeSubmenusBelow(m: OpenMenu): void {
  while (open.length && open[open.length - 1] !== m) {
    const top = open.pop()!;
    top.el.remove();
  }
  for (const om of open) {
    for (const b of om.buttons) b.classList.remove("is-open");
  }
}

function place(el: HTMLElement, x: number, y: number): void {
  const margin = 8;
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  const rect = el.getBoundingClientRect();
  let left = x;
  let top = y;
  if (left + rect.width > window.innerWidth - margin) {
    // flip to the left of the anchor when there is no room on the right
    left = Math.max(margin, x - rect.width - 8);
  }
  if (top + rect.height > window.innerHeight - margin) {
    top = Math.max(margin, window.innerHeight - rect.height - margin);
  }
  el.style.left = `${Math.max(margin, left)}px`;
  el.style.top = `${Math.max(margin, top)}px`;
}

// heldScrolls are page scrolls the editor makes itself, which must not
// close a menu that is about to be shown over the text.
let heldScrolls = 0;

/** holdScrollClose lets the next scroll move the page without closing the
 * menu, as when the editor scrolls to keep a clicked line in place. */
export function holdScrollClose(): void {
  heldScrolls++;
}

function onScroll(): void {
  if (heldScrolls > 0) {
    heldScrolls--;
    return;
  }
  closeContextMenu();
}

/** closeContextMenu hides the menu and drops its listeners. */
export function closeContextMenu(): void {
  if (!root) return;
  for (const m of open) m.el.remove();
  root = null;
  open = [];
  window.removeEventListener("pointerdown", onPointerDown, true);
  window.removeEventListener("keydown", onKeyDown, true);
  window.removeEventListener("blur", closeContextMenu);
  window.removeEventListener("resize", closeContextMenu);
  window.removeEventListener("scroll", onScroll, true);
}

/** moveFocus puts the keyboard on an enabled action of the deepest menu. */
function moveFocus(step: number): void {
  const m = open[open.length - 1];
  if (!m) return;
  const current = m.buttons.indexOf(document.activeElement as HTMLButtonElement);
  for (let n = 1; n <= m.buttons.length; n++) {
    const index = current + step * n;
    if (index < 0 || index >= m.buttons.length) break;
    const next = m.buttons[index];
    if (!next.disabled) {
      next.focus({ preventScroll: true });
      return;
    }
  }
}

function moveEdge(last: boolean): void {
  const m = open[open.length - 1];
  if (!m) return;
  const order = last ? [...m.buttons].reverse() : m.buttons;
  order.find((button) => !button.disabled)?.focus({ preventScroll: true });
}

function onPointerDown(event: PointerEvent): void {
  const target = event.target;
  if (target instanceof Node && open.some((m) => m.el.contains(target))) return;
  closeContextMenu();
}

function onKeyDown(event: KeyboardEvent): void {
  if (!root) return;
  switch (event.key) {
    case "Escape":
      event.preventDefault();
      event.stopPropagation();
      if (open.length > 1) closeSubmenusBelow(open[open.length - 2]);
      else closeContextMenu();
      break;
    case "ArrowDown":
      event.preventDefault();
      moveFocus(1);
      break;
    case "ArrowUp":
      event.preventDefault();
      moveFocus(-1);
      break;
    case "Home":
      event.preventDefault();
      moveEdge(false);
      break;
    case "End":
      event.preventDefault();
      moveEdge(true);
      break;
    case "Tab":
      closeContextMenu();
      break;
  }
}
