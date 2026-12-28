import type { ChangeSet, Text } from "@codemirror/state";

import type { OutlineHeading } from "./types";

export interface Fence {
  /** Line number of the opening fence. */
  openLine: number;
  /** Line number of the closing fence, or -1 while it is not closed. */
  closeLine: number;
  /** language in the info string, lowercased; "" when there is none. */
  lang: string;
  /** title="..." of the info string, if any. */
  title: string;
  /** the code lines, excluding the fences. */
  code: string;
  /** true when the cursor was inside the block when it was parsed. */
  firstLine: number;
  lastLine: number;
}

const FENCE_RE = /^(\s{0,3})(`{3,}|~{3,})(.*)$/;

/** infoString returns the language and title of a fence's info string. */
export function infoString(rest: string): { lang: string; title: string } {
  const text = rest.trim();
  if (!text) return { lang: "", title: "" };
  let lang = text.split(/\s+/)[0] ?? "";
  lang = lang.replace(/^\{?\.?/, "").replace(/\}$/, "").toLowerCase();
  if (lang === "mmd") lang = "mermaid";
  let title = "";
  const m = /(?:^|\s)title\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/i.exec(text);
  if (m) title = m[1] ?? m[2] ?? m[3] ?? "";
  return { lang, title };
}

/** displayLang is the label Obsidian shows for a fence's language. */
export function displayLang(lang: string): string {
  const names: Record<string, string> = {
    go: "Go",
    golang: "Go",
    js: "JavaScript",
    javascript: "JavaScript",
    ts: "TypeScript",
    typescript: "TypeScript",
    jsx: "JSX",
    tsx: "TSX",
    py: "Python",
    python: "Python",
    sh: "Shell",
    shell: "Shell",
    bash: "Bash",
    zsh: "Zsh",
    sql: "SQL",
    json: "JSON",
    yaml: "YAML",
    yml: "YAML",
    toml: "TOML",
    html: "HTML",
    css: "CSS",
    scss: "SCSS",
    rust: "Rust",
    rs: "Rust",
    java: "Java",
    c: "C",
    cpp: "C++",
    "c++": "C++",
    csharp: "C#",
    md: "Markdown",
    markdown: "Markdown",
    mermaid: "Mermaid",
    text: "Text",
    txt: "Text",
  };
  return names[lang] ?? (lang ? lang.charAt(0).toUpperCase() + lang.slice(1) : "");
}

/** parseFences returns the fenced code blocks of lines. */
export function parseFences(lines: string[]): Fence[] {
  const out: Fence[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE_RE.exec(lines[i]);
    if (!m) continue;
    const marker = m[2][0];
    const size = m[2].length;
    const { lang, title } = infoString(m[3]);
    let close = -1;
    for (let j = i + 1; j < lines.length; j++) {
      const c = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]);
      if (c && c[1][0] === marker && c[1].length >= size) {
        close = j;
        break;
      }
    }
    const code = lines.slice(i + 1, close === -1 ? lines.length : close).join("\n");
    out.push({
      openLine: i,
      closeLine: close,
      lang,
      title,
      code,
      firstLine: i + 1,
      lastLine: close === -1 ? lines.length - 1 : close - 1,
    });
    i = close === -1 ? lines.length : close;
  }
  return out;
}

export interface TextRange {
  from: number;
  to: number;
}

/** codeFenceDeletionRanges expands a deletion that would split a closed
 * fenced block, so both fence lines go together. Keeping one side would
 * make Markdown treat all following text as code. */
export function codeFenceDeletionRanges(
  text: string,
  from: number,
  to: number,
  forward: boolean,
): TextRange[] | null {
  const length = text.length;
  from = Math.max(0, Math.min(from, length));
  to = Math.max(from, Math.min(to, length));
  let deleteFrom = from;
  let deleteTo = to;
  if (from === to) {
    if (forward) deleteTo = Math.min(length, to + 1);
    else deleteFrom = Math.max(0, from - 1);
  }
  if (deleteFrom === deleteTo) return null;

  const touchedText = text.slice(deleteFrom, deleteTo);
  if (!touchedText.includes("`") && !touchedText.includes("~")) return null;

  const lines = text.split("\n");
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const overlaps = (a: TextRange, b: TextRange) =>
    a.from < b.to && a.to > b.from;
  const contains = (outer: TextRange, inner: TextRange) =>
    outer.from <= inner.from && outer.to >= inner.to;
  const deletion = { from: deleteFrom, to: deleteTo };

  let ranges: TextRange[] | null = null;
  for (const fence of parseFences(lines)) {
    if (fence.closeLine === -1) continue;
    const openMatch = FENCE_RE.exec(lines[fence.openLine]);
    const closeMatch = FENCE_RE.exec(lines[fence.closeLine]);
    if (!openMatch || !closeMatch) continue;
    const open = {
      from: lineStarts[fence.openLine] + openMatch[1].length,
      to: lineStarts[fence.openLine] + openMatch[1].length + openMatch[2].length,
    };
    const close = {
      from: lineStarts[fence.closeLine] + closeMatch[1].length,
      to: lineStarts[fence.closeLine] + closeMatch[1].length + closeMatch[2].length,
    };
    if (!overlaps(deletion, open) && !overlaps(deletion, close)) continue;
    if (contains(deletion, open) && contains(deletion, close)) continue;

    ranges ??= [];
    ranges.push(
      {
        from: lineStarts[fence.openLine],
        to: lineStarts[fence.openLine] + lines[fence.openLine].length,
      },
      {
        from: lineStarts[fence.closeLine],
        to: lineStarts[fence.closeLine] + lines[fence.closeLine].length,
      },
      deletion,
    );
  }
  if (!ranges) return null;

  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const merged: TextRange[] = [];
  for (const range of ranges) {
    const previous = merged[merged.length - 1];
    if (previous && range.from <= previous.to) {
      previous.to = Math.max(previous.to, range.to);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/** fenceAt returns the fence holding line, if any. */
export function fenceAt(fences: Fence[], line: number): Fence | undefined {
  for (const f of fences) {
    if (line >= f.openLine && (f.closeLine === -1 || line <= f.closeLine)) return f;
  }
  return undefined;
}

/** fencedCodeBlock wraps code in a fence long enough to hold any backtick
 * run of the code, so pasted code is not cut short by its own lines. */
export function fencedCodeBlock(code: string, lang: string): string {
  const body = code.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  let longest = 0;
  const runs = body.match(/`+/g) ?? [];
  for (const run of runs) longest = Math.max(longest, run.length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  const info = lang.trim().toLowerCase().replace(/[^a-z0-9_+#.-]/g, "");
  return `${fence}${info}\n${body}\n${fence}`;
}

export interface TableBlock {
  fromLine: number;
  toLine: number;
  header: string[];
  align: Array<"left" | "center" | "right" | "default">;
  rows: string[][];
  /** Column widths in pixels; 0 or missing means automatic. */
  widths?: number[];
  /** Row heights in pixels, the header first; 0 or missing means automatic. */
  heights?: number[];
  /** Display toggles, as the table's 表格设置 menu sets them. */
  opts?: TableOpts;
  /** Per-cell background colour, header row first; "" means none. */
  bg?: string[][];
}

export interface TableOpts {
  /** Show the first row as a header (行标题). */
  headerRow: boolean;
  /** Show the first column as a header (列标题). */
  headerCol: boolean;
  /** Zebra stripes on alternate rows (条纹样式). */
  stripes: boolean;
  /** Hide the grid lines (隐藏表格线). */
  hideLines: boolean;
}

export const DEFAULT_TABLE_OPTS: TableOpts = {
  headerRow: true,
  headerCol: false,
  stripes: true,
  hideLines: false,
};

/** The cell background palette, in the order the picker shows it: a row
 * of tints then a row of solids; "" is "no colour". */
export const TABLE_PALETTE: Array<{ value: string; label: string }> = [
  { value: "", label: "无" },
  { value: "#f2f3f5", label: "浅灰" },
  { value: "#fbdce0", label: "浅粉" },
  { value: "#fbe3d5", label: "浅橙" },
  { value: "#fdf3d0", label: "浅黄" },
  { value: "#d9f2e5", label: "浅绿" },
  { value: "#d8e9fb", label: "浅蓝" },
  { value: "#e6e0f8", label: "浅紫" },
  { value: "#dcdfe3", label: "灰" },
  { value: "#a8abb2", label: "深灰" },
  { value: "#f07676", label: "红" },
  { value: "#f59a4a", label: "橙" },
  { value: "#f7c04a", label: "黄" },
  { value: "#4cc38a", label: "绿" },
  { value: "#5aa2f7", label: "蓝" },
  { value: "#a06bf5", label: "紫" },
];

/** The line a sized table carries right after its last row, so the sizes
 * stay with the document and every other Markdown tool ignores it. */
const TABLE_SIZE_RE = /^\s*<!--\s*swift-table:\s*(.*?)\s*-->\s*$/;

/** parseTableSizes reads the `cols=…; rows=…; opts=…; bg=…` comment of a
 * sized table, or null when the line is not one. */
function parseTableSizes(line: string): {
  widths: number[];
  heights: number[];
  opts?: TableOpts;
  bg?: string[][];
} | null {
  const m = TABLE_SIZE_RE.exec(line);
  if (!m) return null;
  let widths: number[] = [];
  let heights: number[] = [];
  let opts: TableOpts | undefined;
  let bg: string[][] | undefined;
  for (const part of m[1].split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    const raw = part.slice(eq + 1);
    if (key === "cols" || key === "rows") {
      const values = raw.split(",").map((v) => {
        const n = Number.parseInt(v.trim(), 10);
        return Number.isFinite(n) && n > 0 ? n : 0;
      });
      if (key === "cols") widths = values;
      else heights = values;
    } else if (key === "opts") {
      const flags = new Set(raw.split(",").map((v) => v.trim()));
      opts = {
        headerRow: flags.has("hr"),
        headerCol: flags.has("hc"),
        stripes: flags.has("st"),
        hideLines: flags.has("hl"),
      };
    } else if (key === "bg") {
      bg = raw.split("/").map((row) =>
        row.split(",").map((v) => {
          const i = Number.parseInt(v.trim(), 10);
          return TABLE_PALETTE[i]?.value ?? "";
        }),
      );
    }
  }
  return { widths, heights, opts, bg };
}

/** isTableDelim reports a table's delimiter row without a regex that
 * backtracks over every pipe in a long row. */
function isTableDelim(line: string): boolean {
  const text = line.trim();
  if (!text.includes("|") || !text.includes("-") || !/^[\s|:-]+$/.test(text)) return false;
  const cells = splitRow(text);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

function splitRow(line: string): string[] {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|")) text = text.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  let escaped = false;
  for (const ch of text) {
    if (escaped) {
      cell += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

/** parseTables returns GitHub-style pipe tables outside fenced code. */
export function parseTables(lines: string[], fences: Fence[]): TableBlock[] {
  const out: TableBlock[] = [];
  const inFence = new Set<number>();
  for (const f of fences) {
    for (let i = f.openLine; i <= (f.closeLine === -1 ? lines.length - 1 : f.closeLine); i++) {
      inFence.add(i);
    }
  }
  for (let i = 0; i + 1 < lines.length; i++) {
    if (inFence.has(i) || inFence.has(i + 1)) continue;
    if (!/\|/.test(lines[i]) || !isTableDelim(lines[i + 1])) continue;
    const header = splitRow(lines[i]);
    const delims = splitRow(lines[i + 1]);
    if (header.length < 1 || delims.length !== header.length) continue;
    const align = delims.map((d) => {
      const t = d.trim();
      const left = t.startsWith(":");
      const right = t.endsWith(":");
      if (left && right) return "center" as const;
      if (right) return "right" as const;
      if (left) return "left" as const;
      return "default" as const;
    });
    let j = i + 2;
    const rows: string[][] = [];
    while (j < lines.length && /\|/.test(lines[j]) && lines[j].trim() !== "") {
      rows.push(splitRow(lines[j]));
      j++;
    }
    const block: TableBlock = { fromLine: i, toLine: j - 1, header, align, rows };
    const sizes = j < lines.length ? parseTableSizes(lines[j]) : null;
    if (sizes) {
      let width = Math.max(header.length, align.length);
      for (const row of rows) width = Math.max(width, row.length);
      block.widths = Array.from({ length: width }, (_, c) => sizes.widths[c] ?? 0);
      block.heights = Array.from({ length: rows.length + 1 }, (_, r) => sizes.heights[r] ?? 0);
      if (sizes.opts) block.opts = sizes.opts;
      if (sizes.bg) block.bg = sizes.bg;
      // The size line belongs to the block: the table widget hides it
      // along with the pipe source, and edits rewrite it in place.
      block.toLine = j;
      j++;
    }
    out.push(block);
    i = j - 1;
  }
  return out;
}

/** tableMarkdown writes a table back in GitHub's pipe syntax, escaping
 * the characters a cell cannot hold literally. */
export function tableMarkdown(table: TableBlock, indent = ""): string {
  const cell = (value: string) =>
    value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
  const header = table.header.map(cell);
  let width = Math.max(header.length, table.align.length);
  for (const row of table.rows) width = Math.max(width, row.length);
  while (header.length < width) header.push("");
  const align = (value: TableBlock["align"][number]) =>
    value === "left" ? ":---" : value === "center" ? ":---:" : value === "right" ? "---:" : "---";
  const delimiter = Array.from({ length: width }, (_, i) => align(table.align[i] ?? "default"));
  const lines = [
    `${indent}| ${header.join(" | ")} |`,
    `${indent}| ${delimiter.join(" | ")} |`,
  ];
  for (const row of table.rows) {
    const cells = Array.from({ length: width }, (_, i) => cell(row[i] ?? ""));
    lines.push(`${indent}| ${cells.join(" | ")} |`);
  }
  const widths = Array.from({ length: width }, (_, i) => Math.max(0, Math.round(table.widths?.[i] ?? 0)));
  const heights = Array.from({ length: table.rows.length + 1 }, (_, i) =>
    Math.max(0, Math.round(table.heights?.[i] ?? 0)),
  );
  const opts = table.opts ?? DEFAULT_TABLE_OPTS;
  const flags = [
    opts.headerRow ? "hr" : "",
    opts.headerCol ? "hc" : "",
    opts.stripes ? "st" : "",
    opts.hideLines ? "hl" : "",
  ].filter(Boolean);
  const optsChanged =
    opts.headerRow !== DEFAULT_TABLE_OPTS.headerRow ||
    opts.headerCol !== DEFAULT_TABLE_OPTS.headerCol ||
    opts.stripes !== DEFAULT_TABLE_OPTS.stripes ||
    opts.hideLines !== DEFAULT_TABLE_OPTS.hideLines;
  const bgRows = table.rows.length + 1;
  const bg = Array.from({ length: bgRows }, (_, r) =>
    Array.from({ length: width }, (_, c) => {
      const v = table.bg?.[r]?.[c] ?? "";
      const i = TABLE_PALETTE.findIndex((p) => p.value === v);
      return i > 0 ? String(i) : "0";
    }).join(","),
  );
  const bgChanged = bg.some((row) => row.split(",").some((v) => v !== "0"));
  if (widths.some((v) => v > 0) || heights.some((v) => v > 0) || optsChanged || bgChanged) {
    const parts = [`cols=${widths.join(",")}`, `rows=${heights.join(",")}`];
    if (optsChanged) parts.push(`opts=${flags.join(",")}`);
    if (bgChanged) parts.push(`bg=${bg.join("/")}`);
    lines.push(`${indent}<!-- swift-table: ${parts.join("; ")} -->`);
  }
  return lines.join("\n");
}

/** tableOnly returns the table when a document holds nothing else, so
 * its page can open with the caret after it and the table rendered. */
export function tableOnly(lines: string[], fences: Fence[]): TableBlock | null {
  const tables = parseTables(lines, fences);
  if (tables.length !== 1) return null;
  const first = lines.findIndex((line) => line.trim() !== "");
  let last = lines.length - 1;
  while (last >= 0 && lines[last].trim() === "") last--;
  if (first < 0 || last < 0) return null;
  return tables[0].fromLine === first && tables[0].toLine === last ? tables[0] : null;
}

/** imageSize splits the part of an image reference after `|` into a
 * caption and a width: `![[a.png|300]]` is 300 pixels wide,
 * `![[a.png|50%]]` half the page, and `![[a.png|图注]]` a caption. */
export function imageSize(alias: string): { alt: string; width: string } {
  const value = alias.trim();
  if (/^\d{1,5}%$/.test(value) || /^\d{1,5}$/.test(value)) {
    return { alt: "", width: value };
  }
  return { alt: value, width: "" };
}

/** outlineHeadings lists ATX headings outside code blocks. */
export function outlineHeadings(lines: string[], fences: Fence[]): OutlineHeading[] {
  const out: OutlineHeading[] = [];
  const inFence = new Set<number>();
  for (const f of fences) {
    for (let i = f.openLine; i <= (f.closeLine === -1 ? lines.length - 1 : f.closeLine); i++) {
      inFence.add(i);
    }
  }
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!inFence.has(i)) {
      const m = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
      if (m) {
        const text = m[2].replace(/\s+#+\s*$/, "").trim();
        if (text) out.push({ level: m[1].length, text, line: i, offset });
      }
    }
    offset += lines[i].length + 1;
  }
  return out;
}

/** mapOutlineHeadings moves the headings of the last outline build through
 * document edits until the debounced outline rebuild replaces them. */
export function mapOutlineHeadings(
  headings: OutlineHeading[],
  changes: ChangeSet,
  doc: Text,
): OutlineHeading[] {
  return headings.map((heading) => {
    const offset = changes.mapPos(heading.offset, 1);
    return { ...heading, offset, line: doc.lineAt(offset).number - 1 };
  });
}

/** outlineIndexAt is the heading the position is in: the last one that
 * starts at or before it, or -1 for a page without headings. */
export function outlineIndexAt(headings: OutlineHeading[], pos: number): number {
  if (headings.length === 0) return -1;
  let active = 0;
  for (let i = 0; i < headings.length; i++) {
    if (headings[i].offset <= pos) active = i;
    else break;
  }
  return active;
}

/** countWords counts Han characters and runs of Latin letters or digits. */
export function countWords(text: string): number {
  let count = 0;
  let inWord = false;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const han =
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af);
    if (han) {
      count++;
      inWord = false;
    } else if (/\s/.test(ch) || /[，。！？、；：“”‘’（）【】《》,.!?;:'"()[\]{}<>/\\|`~@#$%^&*+=_-]/.test(ch)) {
      inWord = false;
    } else if (!inWord) {
      count++;
      inWord = true;
    }
  }
  return count;
}

/** countCharacters is Obsidian's character count: every code point. */
export function countCharacters(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    // A surrogate pair is one character; count it once.
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}
