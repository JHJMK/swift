import { WidgetType } from "@codemirror/view";
import {
  DEFAULT_TABLE_OPTS,
  TABLE_PALETTE,
  type TableBlock,
  type TableOpts,
} from "./markdown";
import { SEPARATOR, showContextMenu, type ContextMenuEntry } from "./context-menu";

// A table keeps its cell edits in the DOM until focus leaves the table.
// These hooks let a window blur or close write them back before the page
// goes away.
const tableCommitHooks = new Map<HTMLElement, () => void>();
const tableSelectionHooks = new Map<HTMLElement, () => void>();
const tableLayoutHooks = new Map<HTMLElement, () => void>();
const gutterLayouts = new Map<HTMLElement, () => void>();
let tableCommitWatching = false;

function watchTableCommit(dom: HTMLElement, commit: () => void): void {
  tableCommitHooks.set(dom, commit);
  if (tableCommitWatching) return;
  tableCommitWatching = true;
  const commitAll = () => {
    for (const fn of Array.from(tableCommitHooks.values())) fn();
  };
  window.addEventListener("blur", commitAll);
  window.addEventListener("pagehide", commitAll);
  window.addEventListener("beforeunload", commitAll);
}

export interface WidgetContext {
  docId: string;
  assetUrl(ref: string): string;
  copy(text: string): void;
  /** copyImage puts the picture itself on the clipboard, not its path. */
  copyImage(src: string, ref: string): void;
  /** imageMenu opens the picture's own menu: copy it, or size it. */
  imageMenu(x: number, y: number, pos: number, src: string, ref: string): void;
  /** remeasure tells the editor a widget changed height, as a picture
   * loading does, so the text below it stays in step with the caret. */
  remeasure(): void;
  /** openLink opens a link inside a rendered HTML block. */
  openLink(url: string): void;
  toggleTask(pos: number): void;
  renumberList(pos: number, start: number): void;
  enter(pos: number): void;
  /** commitTable rewrites a table's Markdown after its cells are edited. */
  commitTable(pos: number, table: TableBlock): void;
  /** deleteTable removes the whole table block. */
  deleteTable(pos: number, table: TableBlock): void;
  /** focusEditor returns the keyboard to the text after a table edit. */
  focusEditor(): void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function restoreInlineTags(html: string): string {
  return html.replace(/&lt;(\/?)(u|strong|b|em|i|del|s|strike|ins)&gt;/gi, (_tag, closing: string, name: string) => {
    const canonical =
      name === "b" ? "strong" :
      name === "i" ? "em" :
      name === "s" || name === "strike" ? "del" :
      name === "ins" ? "u" :
      name;
    return `<${closing}${canonical}>`;
  }).replace(/&lt;br\s*\/?&gt;/gi, "<br>");
}

/** inlineHtml renders the small amount of inline Markdown a table cell uses. */
export function inlineHtml(text: string): string {
  let out = restoreInlineTags(escapeHtml(text));
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  out = out.replace(/(^|[^*])\*([^*]+)\*/g, "$1<em>$2</em>");
  out = out.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  out = out.replace(
    /\[([^\]]+)\]\(([^)]+)\)/g,
    '<a href="$2" target="_blank" rel="noreferrer">$1</a>',
  );
  return out;
}

/** LineBreakWidget shows a DOCX line break without exposing its HTML tag. */
export class LineBreakWidget extends WidgetType {
  toDOM(): HTMLElement {
    return el("br", "swift-line-break");
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** ListMarkerWidget draws the bullet or number Obsidian shows for a list. */
export class ListMarkerWidget extends WidgetType {
  constructor(
    readonly kind: "bullet" | "number",
    readonly text: string,
    readonly depth: number,
    readonly pos: number,
    readonly ctx: WidgetContext,
  ) {
    super();
  }

  eq(other: ListMarkerWidget): boolean {
    return other.kind === this.kind && other.text === this.text &&
      other.depth === this.depth && other.pos === this.pos &&
      other.ctx.docId === this.ctx.docId;
  }

  toDOM(): HTMLElement {
    const span = el("span", `swift-list-marker swift-list-${this.kind}`);
    if (this.kind === "number") {
      span.textContent = this.text;
      span.setAttribute("role", "button");
      span.tabIndex = 0;
      span.title = "点击修改编号，后面的项会一起重新编号";
      span.style.minWidth = `${this.text.length + 0.5}ch`;
      const edit = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        this.edit(span);
      };
      span.addEventListener("mousedown", (event) => {
        if ((event.target as HTMLElement | null)?.tagName !== "INPUT") event.preventDefault();
      });
      span.addEventListener("click", edit);
      span.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") edit(event);
      });
    } else {
      span.setAttribute("aria-hidden", "true");
    }
    return span;
  }

  /** edit turns the number into a field; Enter renumbers this item and
   * the ordered items after it at the same indentation. A lettered list
   * takes a letter, and counts it as its place in the alphabet. */
  private edit(marker: HTMLElement): void {
    if (marker.querySelector("input")) return;
    const original = this.text;
    const label = original.replace(/[.)]$/, "");
    const alpha = /^[a-z]$/.test(label);
    const value = alpha ? label : String(Number.parseInt(label, 10) || 1);
    const input = document.createElement("input");
    input.type = "text";
    input.inputMode = alpha ? "text" : "numeric";
    input.pattern = alpha ? "[a-zA-Z]" : "[0-9]*";
    input.value = value;
    input.className = "swift-list-number-input";
    input.style.width = `${Math.max(1.5, value.length + 0.5)}ch`;
    input.setAttribute("aria-label", "列表编号");
    marker.textContent = "";
    marker.classList.add("is-editing");
    marker.appendChild(input);
    const delimiter = document.createElement("span");
    delimiter.className = "swift-list-number-delimiter";
    delimiter.textContent = original.endsWith(")") ? ")" : ".";
    marker.appendChild(delimiter);

    let done = false;
    const restore = () => {
      marker.classList.remove("is-editing");
      marker.textContent = original;
      marker.focus();
    };
    const finish = (apply: boolean) => {
      if (done) return;
      done = true;
      marker.classList.remove("is-editing");
      const typed = input.value.trim().toLowerCase();
      const next = alpha
        ? (typed.length === 1 && typed >= "a" && typed <= "z" ? typed.charCodeAt(0) - 96 : 0)
        : Number.parseInt(typed, 10);
      const shown = alpha && next > 0 ? String.fromCharCode(96 + ((next - 1) % 26) + 1) : next;
      if (!apply || !Number.isFinite(next) || next < 1) {
        restore();
        return;
      }
      marker.textContent = `${shown}${original.endsWith(")") ? ")" : "."}`;
      this.ctx.renumberList(this.pos, Math.min(999999999, Math.trunc(next)));
    };
    input.addEventListener("mousedown", (event) => event.stopPropagation());
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") {
        event.preventDefault();
        finish(false);
      }
    });
    input.addEventListener("blur", () => finish(true));
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** TaskWidget is the clickable checkbox of a task list item. */
export class TaskWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly pos: number,
    readonly ctx: WidgetContext,
  ) {
    super();
  }

  eq(other: TaskWidget): boolean {
    return other.checked === this.checked && other.pos === this.pos && other.ctx.docId === this.ctx.docId;
  }

  toDOM(): HTMLElement {
    const wrap = el("span", "swift-task");
    const box = el("button", `swift-checkbox${this.checked ? " is-checked" : ""}`);
    box.type = "button";
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", String(this.checked));
    box.title = this.checked ? "标记为未完成" : "标记为完成";
    box.addEventListener("mousedown", (e) => e.preventDefault());
    box.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.ctx.toggleTask(this.pos);
    });
    wrap.appendChild(box);
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** CodeFlairWidget is the language label and copy button at a block's top right. */
export class CodeFlairWidget extends WidgetType {
  constructor(
    readonly lang: string,
    readonly title: string,
    readonly code: string,
    readonly ctx: WidgetContext,
  ) {
    super();
  }

  eq(other: CodeFlairWidget): boolean {
    return other.lang === this.lang && other.title === this.title && other.code === this.code;
  }

  toDOM(): HTMLElement {
    const wrap = el("span", "code-block-flair");
    if (this.title || this.lang) {
      const label = el("span", "code-block-lang", this.title || this.lang);
      if (this.title && this.lang) label.title = this.lang;
      wrap.appendChild(label);
    }
    const copy = el("button", "code-block-copy");
    copy.type = "button";
    copy.title = "复制代码";
    copy.setAttribute("aria-label", "复制代码");
    copy.innerHTML =
      '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>';
    copy.addEventListener("mousedown", (e) => e.preventDefault());
    copy.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.ctx.copy(this.code);
      copy.classList.add("is-copied");
      window.setTimeout(() => copy.classList.remove("is-copied"), 900);
    });
    wrap.appendChild(copy);
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** ImageWidget shows a Markdown image that is not being edited. */
export class ImageWidget extends WidgetType {
  constructor(
    readonly src: string,
    readonly alt: string,
    readonly pos: number,
    readonly block: boolean,
    readonly ref: string,
    readonly ctx: WidgetContext,
    /** The indentation of a block image's line, kept as its offset. */
    readonly indent = "",
    /** width is `300` for 300 pixels or `50%` of the page; "" is natural. */
    readonly width = "",
  ) {
    super();
  }

  eq(other: ImageWidget): boolean {
    return other.src === this.src && other.alt === this.alt && other.block === this.block &&
      other.ref === this.ref && other.indent === this.indent && other.width === this.width;
  }

  toDOM(): HTMLElement {
    const wrap = el("span", this.block ? "swift-image-block" : "swift-image");
    if (this.block && this.indent) {
      // A block widget takes the whole line, leading spaces included. Draw
      // them again so an indented picture keeps its offset.
      wrap.appendChild(el("span", "swift-image-indent", this.indent));
    }
    const img = el("img", "swift-image-el");
    img.alt = this.alt;
    img.loading = "lazy";
    if (this.width) {
      img.style.width = /%$/.test(this.width) ? this.width : `${this.width}px`;
    }
    img.title = this.alt ? `${this.alt}（点击编辑）` : "点击编辑图片";
    // Vault pictures come from the app's asset scheme, another origin.
    // Ask for them in CORS mode (MyGo serves the headers) so a copy can
    // read their pixels into a data URL.
    if (/^(swiftassets:|https?:\/\/swiftassets\.localhost\/)/i.test(this.src)) {
      img.crossOrigin = "anonymous";
    }
    img.addEventListener("error", () => {
      wrap.classList.add("is-missing");
      wrap.setAttribute("title", "图片无法加载");
      this.ctx.remeasure();
    });
    // The height of the picture is only known once it loads; without a new
    // measure the lines below it keep the caret and clicks of the old
    // layout, offset from the text.
    img.addEventListener("load", () => this.ctx.remeasure());
    img.addEventListener("mousedown", (e) => e.preventDefault());
    img.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.ctx.enter(this.pos);
    });
    // A right click opens the picture's own menu, which copies the
    // picture itself and sets how wide it draws.
    wrap.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.ctx.imageMenu(e.clientX, e.clientY, this.pos, this.src, this.ref);
    });
    // Attach the listeners before the source, so a cached picture that is
    // complete at once still triggers a measure.
    img.src = this.src;
    if (img.complete) this.ctx.remeasure();
    wrap.appendChild(img);
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** MermaidWidget shows a rendered diagram; clicking edits its source. */
export class MermaidWidget extends WidgetType {
  constructor(
    readonly svg: string,
    readonly source: string,
    readonly pos: number,
    readonly ctx: WidgetContext,
  ) {
    super();
  }

  eq(other: MermaidWidget): boolean {
    return other.svg === this.svg && other.pos === this.pos;
  }

  toDOM(): HTMLElement {
    const wrap = el("div", "swift-mermaid");
    const body = el("div", "swift-mermaid-body");
    body.innerHTML = this.svg;
    body.addEventListener("mousedown", (e) => e.preventDefault());
    body.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.ctx.enter(this.pos);
    });
    wrap.appendChild(body);
    const hint = el("div", "swift-embed-hint", "Mermaid · 点击编辑源码");
    wrap.appendChild(hint);
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** TableWidget shows a pipe table in its rendered form. Clicking a cell
 * overlays a plain input on it; leaving the table writes the Markdown back,
 * so the pipe source is never shown. */
export class TableWidget extends WidgetType {
  constructor(
    readonly table: TableBlock,
    readonly pos: number,
    readonly ctx: WidgetContext,
    readonly editable: boolean,
  ) {
    super();
  }

  eq(other: TableWidget): boolean {
    return (
      other.pos === this.pos &&
      other.editable === this.editable &&
      JSON.stringify(other.table) === JSON.stringify(this.table)
    );
  }

  toDOM(): HTMLElement {
    const wrap = el("div", "swift-table-wrap");
    wrap.dataset.tableLine = String(this.table.fromLine);
    const tableEl = el("table", "swift-table");
    const cells: Array<{ cell: HTMLTableCellElement; row: number; col: number }> = [];
    let dirty = false;
    let editor: {
      cell: HTMLTableCellElement;
      input: HTMLInputElement;
      row: number;
      col: number;
      original: string;
    } | null = null;
    let commitTimer = 0;
    let width = Math.max(this.table.header.length, this.table.align.length);
    for (const row of this.table.rows) width = Math.max(width, row.length);
    const widths = this.table.widths ?? [];
    const heights = this.table.heights ?? [];

    const valueAt = (row: number, col: number) =>
      row < 0 ? (this.table.header[col] ?? "") : (this.table.rows[row]?.[col] ?? "");

    const setValue = (row: number, col: number, value: string) => {
      if (row < 0) {
        this.table.header[col] = value;
        return;
      }
      const target = this.table.rows[row] ?? (this.table.rows[row] = []);
      while (target.length <= col) target.push("");
      target[col] = value;
    };

    const renderCell = (cell: HTMLTableCellElement, row: number, col: number) => {
      // Keep the cell's controls (chevron, resize edges) out of the body
      // span so re-rendering the text after an edit does not remove them.
      let body = cell.querySelector<HTMLElement>(".swift-table-cell-body");
      if (!body) {
        body = document.createElement("span");
        body.className = "swift-table-cell-body";
        cell.insertBefore(body, cell.firstChild);
      }
      body.innerHTML = inlineHtml(valueAt(row, col));
    };

    const commit = () => {
      window.clearTimeout(commitTimer);
      if (!dirty) return;
      dirty = false;
      this.ctx.commitTable(this.pos, this.table);
    };

    const closeEditor = () => {
      if (!editor) return;
      const current = editor;
      editor = null;
      setValue(current.row, current.col, current.input.value);
      current.cell.classList.remove("is-editing");
      current.input.remove();
      renderCell(current.cell, current.row, current.col);
    };

    const openEditor = (cell: HTMLTableCellElement, row: number, col: number) => {
      if (!this.editable || editor?.cell === cell) return;
      window.clearTimeout(commitTimer);
      closeEditor();
      const input = document.createElement("input");
      input.className = "swift-table-input";
      input.type = "text";
      input.spellcheck = false;
      input.autocomplete = "off";
      input.value = valueAt(row, col);
      cell.classList.add("is-editing");
      cell.appendChild(input);
      editor = { cell, input, row, col, original: input.value };
      input.addEventListener("input", () => {
        setValue(row, col, input.value);
        dirty = true;
        this.ctx.remeasure();
      });
      input.addEventListener("blur", () => {
        if (editor?.input !== input) return;
        closeEditor();
        this.ctx.remeasure();
        if (!wrap.contains(document.activeElement)) {
          commitTimer = window.setTimeout(commit, 0);
        }
      });
      input.addEventListener("keydown", (e) => {
        // The editor's shortcuts must not act on a cell being edited.
        e.stopPropagation();
        if (e.isComposing) return;
        if (e.key === "Enter") {
          e.preventDefault();
          closeEditor();
          commit();
          this.ctx.focusEditor();
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          input.value = editor?.original ?? input.value;
          input.blur();
          return;
        }
        if (e.key === "Tab") {
          e.preventDefault();
          const index = cells.findIndex((entry) => entry.cell === cell);
          if (!e.shiftKey && index === cells.length - 1) {
            // Tab past the last cell adds a row, as a table editor does.
            closeEditor();
            const rowIndex = this.table.rows.length;
            this.table.rows.push(Array.from({ length: width }, () => ""));
            dirty = true;
            const tr = el("tr");
            for (let col = 0; col < width; col++) tr.appendChild(makeCell("td", rowIndex, col));
            tbody.appendChild(tr);
            const first = cells[cells.length - width];
            if (first) openEditor(first.cell, rowIndex, 0);
            this.ctx.remeasure();
            return;
          }
          const step = e.shiftKey ? -1 : 1;
          const next = cells[(index + step + cells.length) % cells.length];
          closeEditor();
          if (next) openEditor(next.cell, next.row, next.col);
        }
      });
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    };

    // Clone before a structural change: the rendered widget compares its
    // table by value, and mutating this one would make the replacement
    // look equal and reuse the old columns.
    const copyTable = (): TableBlock => ({
      ...this.table,
      header: [...this.table.header],
      align: [...this.table.align],
      rows: this.table.rows.map((row) => [...row]),
      widths: [...widths],
      heights: [...heights],
    });

    const removeRow = (row: number) => {
      if (row < 0 || row >= this.table.rows.length) return;
      const next = copyTable();
      next.rows.splice(row, 1);
      next.heights?.splice(row + 1, 1);
      this.ctx.commitTable(this.pos, next);
      this.ctx.remeasure();
    };

    const removeColumn = (col: number) => {
      let columns = Math.max(this.table.header.length, this.table.align.length);
      for (const r of this.table.rows) columns = Math.max(columns, r.length);
      if (columns <= 1 || col < 0 || col >= columns) return;
      const next = copyTable();
      next.header.splice(col, 1);
      next.align.splice(col, 1);
      for (const r of next.rows) r.splice(col, 1);
      next.widths?.splice(col, 1);
      this.ctx.commitTable(this.pos, next);
      this.ctx.remeasure();
    };

    const opts = (): TableOpts => this.table.opts ?? DEFAULT_TABLE_OPTS;
    const bgFor = (row: number, col: number): string =>
      this.table.bg?.[row + 1]?.[col] ?? "";

    const insertRow = (at: number) => {
      const next = copyTable();
      const rowWidth = Math.max(next.header.length, next.align.length);
      next.rows.splice(at, 0, Array.from({ length: rowWidth }, () => ""));
      next.heights?.splice(at + 1, 0, 0);
      next.bg?.splice(at + 1, 0, []);
      this.ctx.commitTable(this.pos, next);
      this.ctx.remeasure();
    };
    const insertColumn = (at: number) => {
      const next = copyTable();
      next.header.splice(at, 0, "");
      next.align.splice(at, 0, "default");
      for (const r of next.rows) r.splice(at, 0, "");
      next.widths?.splice(at, 0, 0);
      for (const r of next.bg ?? []) r.splice(at, 0, "");
      this.ctx.commitTable(this.pos, next);
      this.ctx.remeasure();
    };
    const setOpt = (key: keyof TableOpts, value: boolean) => {
      const next = copyTable();
      next.opts = { ...opts(), [key]: value };
      this.ctx.commitTable(this.pos, next);
      this.ctx.remeasure();
    };
    const setBg = (row: number, col: number, value: string) => {
      const next = copyTable();
      const rows = next.rows.length + 1;
      const cols = Math.max(next.header.length, next.align.length);
      const bg = Array.from({ length: rows }, (_, r) =>
        Array.from({ length: cols }, (_, c) => next.bg?.[r]?.[c] ?? ""),
      );
      bg[row + 1][col] = value;
      next.bg = bg;
      this.ctx.commitTable(this.pos, next);
      this.ctx.remeasure();
    };
    const resetBg = () => {
      const next = copyTable();
      next.bg = [];
      this.ctx.commitTable(this.pos, next);
      this.ctx.remeasure();
    };

    /** cellMenuEntries is the cell's ⌄ menu, as ONES shows it. */
    const cellMenuEntries = (row: number, col: number): ContextMenuEntry[] => {
      const o = opts();
      return [
        {
          label: "单元格背景色",
          swatch: bgFor(row, col),
          children: [
            {
              palette: true,
              colors: TABLE_PALETTE,
              current: bgFor(row, col),
              pick: (v) => setBg(row, col, v),
              reset: resetBg,
            },
          ],
        },
        // Markdown tables cannot merge or split cells; show them greyed,
        // as ONES does when they do not apply.
        { label: "合并单元格", disabled: true },
        { label: "拆分单元格", disabled: true },
        SEPARATOR,
        { label: "删除所选行", disabled: row < 0, run: () => removeRow(row) },
        { label: "删除所选列", run: () => removeColumn(col) },
        SEPARATOR,
        {
          label: "表格设置",
          children: [
            { label: "行标题", checked: o.headerRow, run: () => setOpt("headerRow", !o.headerRow) },
            { label: "列标题", checked: o.headerCol, run: () => setOpt("headerCol", !o.headerCol) },
            { label: "条纹样式", checked: o.stripes, run: () => setOpt("stripes", !o.stripes) },
            { label: "隐藏表格线", checked: o.hideLines, run: () => setOpt("hideLines", !o.hideLines) },
            { label: "显示图表", disabled: true },
          ],
        },
      ];
    };
    const rowMenuEntries = (row: number): ContextMenuEntry[] => [
      { label: "上方插入行", disabled: row < 0, run: () => insertRow(row) },
      { label: "下方插入行", run: () => insertRow(row + 1) },
      SEPARATOR,
      { label: "删除所选行", disabled: row < 0, run: () => removeRow(row) },
    ];
    const colMenuEntries = (col: number): ContextMenuEntry[] => [
      { label: "左侧插入列", run: () => insertColumn(col) },
      { label: "右侧插入列", run: () => insertColumn(col + 1) },
      SEPARATOR,
      { label: "删除所选列", run: () => removeColumn(col) },
    ];

    // A drag across cells selects them as a block; a click (no drag) opens
    // the cell for editing as before.
    let selection: { r1: number; c1: number; r2: number; c2: number } | null = null;

    const paintSelection = () => {
      for (const { cell, row, col } of cells) {
        const on =
          selection !== null &&
          row >= selection.r1 &&
          row <= selection.r2 &&
          col >= selection.c1 &&
          col <= selection.c2;
        cell.classList.toggle("swift-table-cell-selected", on);
      }
    };

    const selectedText = () => {
      if (!selection) return "";
      const lines: string[] = [];
      for (let r = selection.r1; r <= selection.r2; r++) {
        const parts: string[] = [];
        for (let c = selection.c1; c <= selection.c2; c++) parts.push(valueAt(r, c));
        lines.push(parts.join("\t"));
      }
      return lines.join("\n");
    };

    function copySelection(event: ClipboardEvent) {
      if (!selection || !event.clipboardData) return;
      event.preventDefault();
      event.clipboardData.setData("text/plain", selectedText());
    }

    const clearSelection = () => {
      if (selection === null) return;
      selection = null;
      paintSelection();
      document.removeEventListener("copy", copySelection, true);
    };

    const selectCells = (r1: number, c1: number, r2: number, c2: number) => {
      selection = {
        r1: Math.min(r1, r2),
        c1: Math.min(c1, c2),
        r2: Math.max(r1, r2),
        c2: Math.max(c1, c2),
      };
      paintSelection();
      document.addEventListener("copy", copySelection, true);
    };

    const startCellSelect = (
      cell: HTMLTableCellElement,
      row: number,
      col: number,
      event: MouseEvent,
    ) => {
      clearSelection();
      const startX = event.clientX;
      const startY = event.clientY;
      let dragging = false;
      const move = (ev: MouseEvent) => {
        if (!dragging && Math.abs(ev.clientX - startX) < 4 && Math.abs(ev.clientY - startY) < 4) return;
        dragging = true;
        const under = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
        const over = under?.closest<HTMLElement>("[data-table-col]");
        if (!over || !wrap.contains(over)) return;
        selectCells(row, col, Number(over.dataset.tableRow), Number(over.dataset.tableCol));
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        if (!dragging) {
          clearSelection();
          openEditor(cell, row, col);
        }
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    };

    /** beginResize starts dragging a cell's right (column width) or bottom
     * (row height) edge. */
    const beginResize = (event: MouseEvent, kind: "col" | "row", row: number, col: number) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const start = kind === "col" ? event.clientX : event.clientY;
      const head = cells.find((c) => c.row === -1 && c.col === col)?.cell;
      let startSize = Math.round(
        kind === "col"
          ? (head?.getBoundingClientRect().width ?? 0)
          : (row < 0 ? headRow : (tbody.children[row] as HTMLElement)).getBoundingClientRect().height,
      );
      let size = startSize;
      // Every column is snapshotted before the drag, so dragging one
      // divider changes only that column and the others keep their width.
      const columnSizes = Array.from({ length: width }, (_, c) =>
        Math.round(
          cells.find((x) => x.row === -1 && x.col === c)?.cell.getBoundingClientRect().width ?? 0,
        ),
      );
      let colEls = Array.from(tableEl.querySelectorAll<HTMLTableColElement>("col"));
      // Columns are laid out as shares of the table width, so the table
      // always fits its container (a small screen scales every column
      // down together) while keeping the proportions the drag sets.
      const normalizeCols = () => {
        const total = columnSizes.reduce((a, b) => a + b, 0);
        if (total <= 0) return;
        tableEl.style.tableLayout = "fixed";
        tableEl.style.width = "100%";
        colEls.forEach((c, i) => {
          c.style.width = `${((columnSizes[i] ?? 0) / total) * 100}%`;
        });
      };
      const ensureCols = () => {
        if (colEls.length === width) return;
        const group = document.createElement("colgroup");
        for (let c = 0; c < width; c++) {
          const element = document.createElement("col");
          group.appendChild(element);
        }
        tableEl.insertBefore(group, tableEl.firstChild);
        colEls = Array.from(group.querySelectorAll<HTMLTableColElement>("col"));
        normalizeCols();
      };
      let frame = 0;
      let pointerX = event.clientX;
      let pointerY = event.clientY;
      const apply = () => {
        frame = 0;
        const delta = (kind === "col" ? pointerX : pointerY) - start;
        size = Math.min(2000, Math.max(kind === "col" ? 40 : 24, Math.round(startSize + delta)));
        if (kind === "col") {
          ensureCols();
          columnSizes[col] = size;
          normalizeCols();
        } else {
          const tr = row < 0 ? headRow : (tbody.children[row] as HTMLElement);
          tr.style.height = `${size}px`;
        }
        gutterLayouts.get(wrap)?.();
      };
      const move = (ev: MouseEvent) => {
        pointerX = ev.clientX;
        pointerY = ev.clientY;
        // One style change per frame: applying every mousemove made the
        // page lay the table out as fast as the mouse reported.
        if (frame === 0) frame = window.requestAnimationFrame(apply);
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        document.body.classList.remove("swift-table-resizing");
        if (frame) {
          window.cancelAnimationFrame(frame);
          frame = 0;
          apply();
        }
        // A click on the divider without dragging leaves the width alone.
        if (size === startSize) return;
        const next = copyTable();
        if (kind === "col") {
          next.widths = columnSizes;
        } else {
          const nextHeights = [...(next.heights ?? [])];
          while (nextHeights.length < this.table.rows.length + 1) nextHeights.push(0);
          nextHeights[row + 1] = size;
          next.heights = nextHeights;
        }
        this.ctx.commitTable(this.pos, next);
        this.ctx.remeasure();
      };
      document.body.classList.add("swift-table-resizing");
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    };

    const makeCell = (tag: "th" | "td", row: number, col: number) => {
      const cell = el(tag);
      cell.dataset.tableRow = String(row);
      cell.dataset.tableCol = String(col);
      renderCell(cell, row, col);
      const align = this.table.align[col];
      if (align && align !== "default") cell.style.textAlign = align;
      const bg = bgFor(row, col);
      if (bg) cell.style.background = bg;
      if (opts().headerCol && col === 0) cell.classList.add("swift-table-colhead");
      cells.push({ cell, row, col });
      if (this.editable) {
        cell.addEventListener("mousedown", (e) => {
          if (e.button !== 0 || e.target instanceof HTMLInputElement) return;
          e.preventDefault();
          e.stopPropagation();
          startCellSelect(cell, row, col, e);
        });
        const colHandle = el("div", "swift-table-resize swift-table-resize-col");
        colHandle.addEventListener("mousedown", (e) => beginResize(e, "col", row, col));
        cell.appendChild(colHandle);
        const rowHandle = el("div", "swift-table-resize swift-table-resize-row");
        rowHandle.addEventListener("mousedown", (e) => beginResize(e, "row", row, col));
        cell.appendChild(rowHandle);
        // The ⌄ at the cell's right opens its menu, as ONES does.
        const chevron = el("button", "swift-table-chevron");
        chevron.type = "button";
        chevron.title = "单元格菜单";
        chevron.setAttribute("aria-label", "单元格菜单");
        chevron.innerHTML =
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
        chevron.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        chevron.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const r = chevron.getBoundingClientRect();
          showContextMenu(r.left, r.bottom + 4, cellMenuEntries(row, col));
        });
        cell.appendChild(chevron);
      }
      return cell;
    };

    if (widths.some((w) => w > 0)) {
      const colgroup = document.createElement("colgroup");
      const total = Array.from({ length: width }, (_, col) => widths[col] ?? 0).reduce((a, b) => a + b, 0);
      const allSet = Array.from({ length: width }, (_, col) => widths[col] ?? 0).every((w) => w > 0);
      for (let col = 0; col < width; col++) {
        const column = document.createElement("col");
        const w = widths[col] ?? 0;
        // With every column sized, use shares of the table width so the
        // table fits a narrow page instead of overflowing it.
        if (allSet && total > 0) column.style.width = `${(w / total) * 100}%`;
        else if (w > 0) column.style.width = `${w}px`;
        colgroup.appendChild(column);
      }
      tableEl.appendChild(colgroup);
      if (allSet) {
        tableEl.style.tableLayout = "fixed";
        tableEl.style.width = "100%";
      }
    }
    const thead = el("thead");
    const headRow = el("tr");
    if ((heights[0] ?? 0) > 0) headRow.style.height = `${heights[0]}px`;
    for (let col = 0; col < width; col++) headRow.appendChild(makeCell("th", -1, col));
    thead.appendChild(headRow);
    tableEl.appendChild(thead);
    const tbody = el("tbody");
    this.table.rows.forEach((_, row) => {
      const tr = el("tr");
      const h = heights[row + 1] ?? 0;
      if (h > 0) tr.style.height = `${h}px`;
      for (let col = 0; col < width; col++) tr.appendChild(makeCell("td", row, col));
      tbody.appendChild(tr);
    });
    tableEl.appendChild(tbody);
    wrap.classList.toggle("swift-table-editable", this.editable);
    const o = opts();
    tableEl.classList.toggle("swift-table-no-hr", !o.headerRow);
    tableEl.classList.toggle("swift-table-hc", o.headerCol);
    tableEl.classList.toggle("swift-table-no-st", !o.stripes);
    tableEl.classList.toggle("swift-table-hl", o.hideLines);
    wrap.appendChild(tableEl);
    wrap.addEventListener("mousedown", (e) => e.stopPropagation());
    if (this.editable) {
      // ONES-style gutters: a column handle strip above the table and a
      // row handle strip to its left, with drag grips on the borders.
      const colGutter = el("div", "swift-table-gutter swift-table-colgutter");
      const rowGutter = el("div", "swift-table-gutter swift-table-rowgutter");
      const colSegs: HTMLButtonElement[] = [];
      const colGrips: HTMLElement[] = [];
      const rowSegs: HTMLButtonElement[] = [];
      const rowGrips: HTMLElement[] = [];
      for (let col = 0; col < width; col++) {
        const seg = el("button", "swift-table-handle swift-table-colhandle");
        seg.type = "button";
        seg.title = "列操作";
        seg.setAttribute("aria-label", "列操作");
        seg.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        seg.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          selectCells(-1, col, this.table.rows.length - 1, col);
          const r = seg.getBoundingClientRect();
          showContextMenu(r.left, r.bottom + 4, colMenuEntries(col));
        });
        colGutter.appendChild(seg);
        colSegs.push(seg);
        if (col > 0) {
          const grip = el("div", "swift-table-grip swift-table-colgrip");
          grip.addEventListener("mousedown", (e) => beginResize(e, "col", -1, col - 1));
          colGutter.appendChild(grip);
          colGrips.push(grip);
        }
      }
      for (let row = -1; row < this.table.rows.length; row++) {
        const seg = el("button", "swift-table-handle swift-table-rowhandle");
        seg.type = "button";
        seg.title = "行操作";
        seg.setAttribute("aria-label", "行操作");
        seg.addEventListener("mousedown", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        seg.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          selectCells(row, 0, row, width - 1);
          const r = seg.getBoundingClientRect();
          showContextMenu(r.right + 4, r.top, rowMenuEntries(row));
        });
        rowGutter.appendChild(seg);
        rowSegs.push(seg);
        if (row > -1) {
          const grip = el("div", "swift-table-grip swift-table-rowgrip");
          grip.addEventListener("mousedown", (e) => beginResize(e, "row", row - 1, 0));
          rowGutter.appendChild(grip);
          rowGrips.push(grip);
        }
      }
      wrap.appendChild(colGutter);
      wrap.appendChild(rowGutter);

      const layoutGutters = () => {
        // Measure against the table's own box: offsetLeft of a cell is
        // relative to a different ancestor and misplaces the handles.
        const base = tableEl.getBoundingClientRect();
        const strip = 6;
        const gap = 4;
        const inset = 4;
        const grip = 12;
        colGutter.style.left = `${tableEl.offsetLeft}px`;
        colGutter.style.top = `${tableEl.offsetTop - strip - gap}px`;
        colGutter.style.width = `${tableEl.offsetWidth}px`;
        rowGutter.style.left = `${tableEl.offsetLeft - strip - gap}px`;
        rowGutter.style.top = `${tableEl.offsetTop}px`;
        rowGutter.style.height = `${tableEl.offsetHeight}px`;
        const headCells = Array.from(thead.querySelectorAll<HTMLElement>("th"));
        headCells.forEach((c, i) => {
          const seg = colSegs[i];
          if (!seg) return;
          const r = c.getBoundingClientRect();
          seg.style.left = `${r.left - base.left + inset}px`;
          seg.style.width = `${Math.max(0, r.width - inset * 2)}px`;
        });
        colGrips.forEach((g, i) => {
          const c = headCells[i + 1];
          if (!c) return;
          g.style.left = `${c.getBoundingClientRect().left - base.left - grip / 2}px`;
        });
        const rows = [headRow, ...Array.from(tbody.querySelectorAll<HTMLElement>("tr"))];
        rows.forEach((r, i) => {
          const seg = rowSegs[i];
          if (!seg) return;
          const b = r.getBoundingClientRect();
          seg.style.top = `${b.top - base.top + inset}px`;
          seg.style.height = `${Math.max(0, b.height - inset * 2)}px`;
        });
        rowGrips.forEach((g, i) => {
          const r = rows[i + 1];
          if (!r) return;
          g.style.top = `${r.getBoundingClientRect().top - base.top - grip / 2}px`;
        });
      };
      window.requestAnimationFrame(layoutGutters);
      // The table reflows after mount (fonts, column resize, pane width),
      // so re-measure the handles whenever its box changes, not just on
      // window resize.
      const ro = new ResizeObserver(() => layoutGutters());
      ro.observe(tableEl);
      tableLayoutHooks.set(wrap, () => ro.disconnect());
      gutterLayouts.set(wrap, layoutGutters);
    }
    if (this.editable) {
      const clearOutside = (event: MouseEvent) => {
        if (selection === null) return;
        const target = event.target as Node | null;
        if (target && wrap.contains(target)) return;
        clearSelection();
      };
      document.addEventListener("mousedown", clearOutside, true);
      tableSelectionHooks.set(wrap, () => {
        document.removeEventListener("mousedown", clearOutside, true);
        clearSelection();
      });
      watchTableCommit(wrap, commit);
      wrap.addEventListener("focusout", (e) => {
        const next = e.relatedTarget as Node | null;
        if (next && wrap.contains(next)) return;
        window.clearTimeout(commitTimer);
        commitTimer = window.setTimeout(() => {
          if (!wrap.contains(document.activeElement)) commit();
        }, 0);
      });
    }
    return wrap;
  }

  destroy(dom: HTMLElement): void {
    tableCommitHooks.delete(dom);
    tableSelectionHooks.get(dom)?.();
    tableSelectionHooks.delete(dom);
    tableLayoutHooks.get(dom)?.();
    tableLayoutHooks.delete(dom);
    gutterLayouts.delete(dom);
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** HrWidget renders a horizontal rule. */
export class HrWidget extends WidgetType {
  constructor(
    readonly pos: number,
    readonly ctx: WidgetContext,
  ) {
    super();
  }

  eq(other: HrWidget): boolean {
    return other.pos === this.pos;
  }

  toDOM(): HTMLElement {
    const wrap = el("div", "swift-hr");
    const hr = el("hr");
    wrap.appendChild(hr);
    wrap.addEventListener("mousedown", (e) => e.preventDefault());
    wrap.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.ctx.enter(this.pos);
    });
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** HtmlBlockWidget shows sanitized block HTML; clicking it reveals the
 * source again so the note stays editable. */
export class HtmlBlockWidget extends WidgetType {
  constructor(
    readonly html: string,
    readonly pos: number,
    readonly ctx: WidgetContext,
  ) {
    super();
  }

  eq(other: HtmlBlockWidget): boolean {
    return other.html === this.html && other.pos === this.pos;
  }

  toDOM(): HTMLElement {
    const wrap = el("div", "swift-html-block");
    // The caller sanitized this HTML before constructing the widget.
    wrap.innerHTML = this.html;
    for (const img of Array.from(wrap.querySelectorAll("img"))) {
      img.addEventListener("load", () => this.ctx.remeasure());
      img.addEventListener("error", () => this.ctx.remeasure());
    }
    wrap.addEventListener("mousedown", (event) => {
      if ((event.target as Element | null)?.closest("summary")) return;
      event.preventDefault();
    });
    wrap.addEventListener("click", (event) => {
      const target = event.target as HTMLElement | null;
      // The browser owns <details>; clicking its summary should collapse or
      // expand the content rather than jump to the source.
      if (target?.closest("summary")) return;
      event.preventDefault();
      event.stopPropagation();
      const link = target?.closest<HTMLAnchorElement>("a[href]");
      if (link && (event.metaKey || event.ctrlKey)) {
        const href = link.getAttribute("href") ?? "";
        if (href) this.ctx.openLink(href);
        return;
      }
      this.ctx.enter(this.pos);
    });
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}
