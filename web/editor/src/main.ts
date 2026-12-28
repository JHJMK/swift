import "./obsidian.css";

import { EditorState, Compartment, Prec, StateEffect, type Extension } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightSpecialChars,
  keymap,
  placeholder,
  rectangularSelection,
  crosshairCursor,
  type ViewUpdate,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  redo as redoCommand,
  undo as undoCommand,
} from "@codemirror/commands";
import {
  HighlightStyle,
  bracketMatching,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import {
  closeSearchPanel,
  getSearchQuery,
  openSearchPanel,
  search,
  searchKeymap,
  searchPanelOpen,
  type SearchQuery,
} from "@codemirror/search";
import { tags as t } from "@lezer/highlight";
import TurndownService from "turndown";
import { cachedMermaidSvg, renderMermaidSvg } from "./mermaid";
import { installDiagnostics } from "./diagnostics";

import {
  codeFenceDeletionRanges,
  countCharacters,
  countWords,
  fenceAt,
  fencedCodeBlock,
  outlineHeadings,
  outlineIndexAt,
  parseFences,
  parseTables,
  tableMarkdown,
  tableOnly,
  type TableBlock,
} from "./markdown";
import { assetUrl, clipboardFiles, isImageFile } from "./runtime";
import {
  SEPARATOR,
  closeContextMenu,
  holdScrollClose,
  showContextMenu,
  type ContextMenuEntry,
} from "./context-menu";
import {
  alphaLabel,
  parseOrderedLine,
  readBlockLine,
  renumberOrderedFrom,
  transformBlockLines,
  type BlockKind,
  type OrderedStyle,
} from "./lists";
import {
  attachView,
  holdPreview,
  livePreview,
  refreshPreview,
  reloadMermaid,
} from "./live-preview";
import { alignedSelection } from "./selection-layer";
import type {
  AttachmentResult,
  CommandPayload,
  MyGoBridge,
  OpenPayload,
  OutlineHeading,
  ReloadPayload,
  RenameResult,
  SettingsPayload,
  StatusPayload,
  TextPayload,
  ClipboardResult,
} from "./types";

const EVENT_OPEN = "web-editor:open";
const EVENT_STATUS = "web-editor:status";
const EVENT_SETTINGS = "web-editor:settings";
const EVENT_COMMAND = "web-editor:command";
const EVENT_INSERT = "web-editor:insert-text";
const EVENT_TITLE = "web-editor:title";
const EVENT_RELOAD = "web-editor:reload";

const SERVICE = "SwiftEditor";

const $ = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`missing #${id}`);
  return node as T;
};

const els = {
  app: $("app"),
  toolbar: $("toolbar"),
  main: $("main"),
  scroller: $("scroller"),
  page: $("page"),
  title: $("title"),
  editor: $("editor"),
  outline: $("outline"),
  outlineResizer: $("outline-resizer"),
  outlineList: $("outline-list"),
  status: $("status"),
  statusState: $("status-state"),
  statusCount: $("status-count"),
  statusMode: $("status-mode"),
  toast: $("toast"),
};

let current: OpenPayload | null = null;
let docId = "";
let currentMarkdown = "";
let readOnly = false;
let previewMode = false;
let loading = false;
let dirty = false;
let previousTitle = "";
let saveStateTimer = 0;
let countTimer = 0;
let outlineTimer = 0;
let scrollTimer = 0;
let scrollRestoreRaf = 0;
let toastTimer = 0;
let outlineWidth = 240;
let outlineResizePointer: number | null = null;
let outlineResizeStartX = 0;
let outlineResizeStartWidth = 0;
let slashOpen = false;
let slashStart = 0;
let slashItems: SlashItem[] = [];
let slashIndex = 0;
let blockMenu: HTMLElement | null = null;
// The title's own state of an input method and of the keyboard, which
// decides whether Enter commits the composition or leaves the title.
let titleComposing = false;
let titleComposedAt = 0;
let toolbarTimer = 0;
const toolbarButtons: Record<string, HTMLButtonElement> = {};
let blockLabel: HTMLElement | null = null;

const settings = {
  fontSize: 16,
  lineHeight: 1.75,
  readableLineWidth: false,
  indentMarks: true,
  tabSize: 2,
};

/** clampTabSize keeps Tab width within the range the settings offer. */
function clampTabSize(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 2;
  return Math.min(Math.max(Math.round(value), 2), 8);
}

/** indentExtensions make Tab indent by the settings' number of spaces, and
 * draw a literal tab that wide, as the app's 文档显示 settings say. */
function indentExtensions(): Extension[] {
  return [EditorState.tabSize.of(settings.tabSize), indentUnit.of(" ".repeat(settings.tabSize))];
}

const bridge: MyGoBridge = window.mygo ?? createMockBridge();
installDiagnostics(bridge, SERVICE);

const turndown = new TurndownService({
  headingStyle: "atx",
  bulletListMarker: "-",
  codeBlockStyle: "fenced",
  emDelimiter: "*",
  strongDelimiter: "**",
});
// Turndown escapes `_` because CommonMark reads it as emphasis. This
// editor does not, so a pasted name such as
// `lake_autovacuum_stale_partition_threshold` would otherwise enter the
// note as `lake\_autovacuum\_...`, and the backslashes come back out
// whenever the text is copied again.
const escapeMarkdown = turndown.escape.bind(turndown);
turndown.escape = (text: string) => escapeMarkdown(text).replace(/\\_/g, "_");
turndown.addRule("strikethrough", {
  filter: ["del", "s"],
  replacement: (content) => `~~${content}~~`,
});
// Turndown leaves tables out of its Markdown by default. A table copied
// from a rendered page should arrive as a GitHub-style pipe table.
turndown.addRule("table", {
  filter: "table",
  replacement: (_content, node) => {
    const table = node as HTMLTableElement;
    const rows: string[][] = [];
    for (const row of Array.from(table.rows)) {
      const cells: string[] = [];
      for (const cell of Array.from(row.cells)) {
        cells.push((cell.textContent ?? "").replace(/\s+/g, " ").trim().replace(/\|/g, "\\|"));
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length === 0) return "";
    const width = Math.max(...rows.map((row) => row.length));
    for (const row of rows) {
      while (row.length < width) row.push("");
    }
    const lines = [
      `| ${rows[0].join(" | ")} |`,
      `| ${rows[0].map(() => "---").join(" | ")} |`,
      ...rows.slice(1).map((row) => `| ${row.join(" | ")} |`),
    ];
    return "\n\n" + lines.join("\n") + "\n\n";
  },
});

const saveCompartment = new Compartment();
const indentCompartment = new Compartment();

function copyText(text: string) {
  void (async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      try {
        await bridge.call<void>(`${SERVICE}.CopyText`, text);
      } catch {
        // ignored
      }
    }
    toast("已复制");
  })();
}

/** imageAsPngBlob rasterizes a picture the page can load into PNG. */
function imageAsPngBlob(src: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth;
        canvas.height = img.naturalHeight;
        const ctx2d = canvas.getContext("2d");
        if (!ctx2d || !canvas.width || !canvas.height) {
          reject(new Error("canvas unavailable"));
          return;
        }
        ctx2d.drawImage(img, 0, 0);
        canvas.toBlob(
          (blob) => (blob ? resolve(blob) : reject(new Error("encode failed"))),
          "image/png",
        );
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    };
    img.onerror = () => reject(new Error("image failed"));
    img.src = src;
  });
}

/** copyImage puts the picture itself on the clipboard, not its path. The
 * page rasterizes the pictures it can load; the app reads the vault's
 * own files and writes them as PNG. */
function copyImage(src: string, ref: string) {
  void (async () => {
    try {
      const blob = await imageAsPngBlob(src);
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
      toast("已复制图片");
      return;
    } catch {
      // The page could not copy it; let the app read the file.
    }
    try {
      await bridge.call<void>(`${SERVICE}.CopyImage`, docId, ref || src);
      toast("已复制图片");
    } catch {
      toast("复制图片失败");
    }
  })();
}

/** imageDataURL returns a loaded picture as a portable data URL. */
function imageDataURL(img: HTMLImageElement): string | null {
  const src = img.currentSrc || img.src;
  if (!src) return null;
  // These formats are portable in HTML as they are; SVG is rasterized
  // below so apps that do not read SVG can still paste the picture.
  if (/^data:image\/(png|jpe?g|gif|webp);/i.test(src)) return src;
  if (!img.complete || !img.naturalWidth || !img.naturalHeight) return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    return canvas.toDataURL("image/png");
  } catch {
    // A picture the page may not read across origins stays as it is.
    return null;
  }
}

/** copyMixedSelection puts text and pictures on the clipboard together.
 * A browser copy of a page gives the receiving app the pictures' URLs,
 * which point at the vault's private scheme and cannot be shown there.
 * Replacing them with data URLs makes the pictures travel with the text. */
function copyMixedSelection(event: ClipboardEvent) {
  if (!event.clipboardData) return;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  if (!view.contentDOM.contains(range.commonAncestorContainer)) return;
  const fragment = range.cloneContents();
  if (!fragment.querySelector("img.swift-image-el")) return;

  const dataBySrc = new Map<string, string>();
  for (const img of Array.from(view.contentDOM.querySelectorAll<HTMLImageElement>("img.swift-image-el"))) {
    if (!range.intersectsNode(img)) continue;
    const data = imageDataURL(img);
    if (data) dataBySrc.set(img.src, data);
  }
  if (dataBySrc.size === 0) return;

  const holder = document.createElement("div");
  holder.appendChild(fragment);
  holder.querySelectorAll("img.cm-widgetBuffer, .code-block-flair, .swift-embed-hint").forEach((el) => el.remove());
  // The Markdown markers are visible while a line is edited; a copy
  // should carry the rendered text, not "**" around bold words.
  holder.querySelectorAll(".swift-formatting").forEach((el) => el.remove());

  let converted = 0;
  for (const img of Array.from(holder.querySelectorAll<HTMLImageElement>("img.swift-image-el"))) {
    const data = dataBySrc.get(img.src);
    if (data) {
      img.src = data;
      converted++;
    }
    img.removeAttribute("srcset");
    img.removeAttribute("loading");
    img.removeAttribute("title");
    img.setAttribute("alt", img.alt || "图片");
  }
  if (converted === 0) return;

  for (const el of Array.from(holder.querySelectorAll<HTMLElement>("*"))) {
    const classes = el.classList;
    if (classes.contains("swift-strong")) el.style.fontWeight = "700";
    if (classes.contains("swift-em")) el.style.fontStyle = "italic";
    if (classes.contains("swift-strike")) el.style.textDecoration = "line-through";
    if (classes.contains("swift-inline-code")) {
      el.style.fontFamily = "monospace";
      el.style.background = "#fafafa";
    }
    el.removeAttribute("class");
    el.removeAttribute("contenteditable");
    el.removeAttribute("data-href");
    el.removeAttribute("aria-hidden");
  }

  const pictures = Array.from(holder.querySelectorAll("img"))
    .map((img) => img.getAttribute("alt") || "")
    .filter(Boolean);
  const selectedText = selection.toString();
  const plain = selectedText.trim() ? selectedText : pictures.join("\n");
  try {
    event.clipboardData.setData("text/html", `<meta charset="utf-8">${holder.innerHTML}`);
    event.clipboardData.setData("text/plain", plain);
  } catch {
    // Leave the copy to the browser if this web view refuses the data.
    return;
  }
  event.preventDefault();
}

function openLink(url: string) {
  void bridge.call<void>(`${SERVICE}.OpenLink`, url).catch(() => undefined);
}

/** obsidianHighlightStyle maps syntax tokens to Obsidian's light palette.
 * The colors stay darker than Obsidian's faint tokens so code on the
 * near-white block background keeps a comfortable contrast; Bash in
 * particular shows many comments, strings and builtins at once. */
const obsidianHighlightStyle = HighlightStyle.define([
  { tag: t.comment, color: "#6b6b6b" },
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: "#b02060" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#0b7a38" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "#5b3fc4" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#8a5a00" },
  { tag: [t.typeName, t.className, t.namespace], color: "#00706e" },
  { tag: [t.propertyName, t.attributeName], color: "#00706e" },
  { tag: [t.standard(t.variableName), t.definition(t.variableName)], color: "#1f5fbf" },
  { tag: [t.operator, t.compareOperator, t.arithmeticOperator, t.logicOperator], color: "#c41f36" },
  { tag: [t.punctuation, t.separator, t.bracket], color: "#4f4f4f" },
  { tag: [t.tagName, t.angleBracket], color: "#c41f36" },
  { tag: t.link, color: "#6d3fd4", textDecoration: "underline" },
  { tag: t.url, color: "#6d3fd4" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: t.heading, color: "var(--text-normal)", fontWeight: "inherit" },
  { tag: t.monospace, color: "var(--text-normal)" },
  { tag: t.invalid, color: "#c41f36" },
]);

/** alphaListEnter continues a lettered list on Enter, and ends it on an
 * empty item, as CodeMirror does for a numbered one. */
function alphaListEnter(view: EditorView): boolean {
  if (isReadOnly()) return false;
  const sel = view.state.selection.main;
  if (!sel.empty || sel.head !== view.state.doc.lineAt(sel.head).to) return false;
  const line = view.state.doc.lineAt(sel.head);
  const match = /^(\s*)([a-z])([.)])(\s+)(.*)$/.exec(line.text);
  if (!match) return false;
  const content = match[5];
  // An empty item ends the list: the marker goes and the caret stays.
  if (content.trim() === "") {
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: match[1] },
      selection: { anchor: line.from + match[1].length },
    });
    return true;
  }
  const ordinal = match[2].charCodeAt(0) - 96 + 1;
  const next = alphaLabel(ordinal);
  const insert = `\n${match[1]}${next}${match[3]} `;
  view.dispatch({
    changes: { from: sel.head, insert },
    selection: { anchor: sel.head + insert.length },
    scrollIntoView: true,
    userEvent: "input",
  });
  // The items below now follow the new one.
  renumberListFrom(line.number + 1, ordinal);
  return true;
}

/** tabAtCaret inserts the tab width of spaces at the caret, so the text
 * after it moves over as in a text field. In a list item Tab still
 * indents the item (nesting it), and with a selection the default
 * command indents whole lines. */
function tabAtCaret(view: EditorView): boolean {
  if (isReadOnly()) return false;
  const state = view.state;
  const sel = state.selection.main;
  if (!sel.empty) return false;
  const line = state.doc.lineAt(sel.head);
  if (!inFencedCode()) {
    const info = readBlockLine(line.text);
    if (info.kind === "bullet" || info.kind === "ordered" || info.kind === "task") return false;
  }
  view.dispatch(state.replaceSelection(" ".repeat(settings.tabSize)));
  return true;
}

/** listEnterAtStart adds a new item of the same kind above a list item
 * when Enter comes at its start, as Obsidian does. CodeMirror's own
 * command leaves a blank line there instead, which is not a list item. */
function listEnterAtStart(view: EditorView): boolean {
  if (isReadOnly()) return false;
  const sel = view.state.selection.main;
  if (!sel.empty) return false;
  const line = view.state.doc.lineAt(sel.head);
  const info = readBlockLine(line.text);
  if (info.kind !== "bullet" && info.kind !== "task") return false;
  // An empty item is the way out of a list: let the default command drop
  // its marker instead of adding another empty one.
  if (info.content.trim() === "") return false;
  const contentStart = line.from + info.indent.length + info.prefix.length;
  if (sel.head > contentStart) return false;
  const insert = `${info.indent}${info.prefix}\n`;
  view.dispatch({
    changes: { from: line.from, insert },
    selection: { anchor: line.from + insert.length - 1 },
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

function makeEditorState(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      highlightSpecialChars(),
      history(),
      drawSelection(),
      alignedSelection,
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      // Cmd+click on macOS adds a caret by default, but here it is the
      // gesture that opens a link, as in Obsidian: clicking plain text
      // must leave the one caret where the pointer landed. Option+drag
      // still draws a rectangular selection.
      EditorView.clickAddsSelectionRange.of(() => false),
      indentOnInput(),
      bracketMatching(),
      rectangularSelection(),
      crosshairCursor(),
      EditorView.lineWrapping,
      indentCompartment.of(indentExtensions()),
      EditorState.phrases.of({
        Find: "查找",
        Replace: "替换",
        next: "下一个",
        previous: "上一个",
        all: "全部",
        "match case": "区分大小写",
        regexp: "正则",
        "by word": "全词",
        replace: "替换",
        "replace all": "全部替换",
        close: "关闭",
        "current match": "当前匹配",
        "on line": "位于第",
      }),
      EditorView.contentAttributes.of({
        spellcheck: "false",
        autocorrect: "off",
        autocapitalize: "off",
      }),
      placeholder("开始书写…"),
      markdown({
        base: markdownLanguage,
        codeLanguages: languages,
        addKeymap: true,
      }),
      syntaxHighlighting(obsidianHighlightStyle),
      saveCompartment.of(EditorView.editable.of(true)),
      EditorView.inputHandler.of((view, from, to, text) => fenceInput(view, from, to, text)),
      Prec.high(keymap.of([
        { key: "Backspace", run: (view) => deleteFencePair(view, false) },
        { key: "Delete", run: (view) => deleteFencePair(view, true) },
        { key: "Enter", run: fenceEnter },
        { key: "Enter", run: alphaListEnter },
        { key: "Enter", run: listEnterAtStart },
        { key: "Tab", run: tabAtCaret },
        { key: "Mod-a", run: selectCodeBlock },
        {
          key: "Shift-Mod-v",
          run: () => {
            void pasteFromClipboard(true);
            return true;
          },
        },
      ])),
      livePreview({
        get docId() {
          return docId;
        },
        assetUrl: (ref) => assetUrl(ref, docId, bridge.platform ?? "web"),
        copy: copyText,
        copyImage,
        openLink,
        reveal: revealPosition,
        preview: () => previewMode,
        editing: () => !isReadOnly(),
        indentMarks: () => settings.indentMarks,
        imageMenu: (x, y, pos, src, ref) => {
          showContextMenu(x, y, imageMenuEntries(pos, src, ref));
        },
      }),
      search({ top: true }),
      keymap.of([
        indentWithTab,
        ...buildFormattingKeymap(),
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !loading) {
          closeContextMenu();
          currentMarkdown = update.state.doc.toString();
          markDirty();
          queueCount();
          queueOutline();
          scheduleMermaid();
          syncChanged();
        }
        if (update.selectionSet) {
          // A caret move does not change the outline's headings; only the
          // marked heading may change with the scroll, which the scroll
          // listener syncs. Rebuilding the list re-parsed the whole
          // document on every click.
          if (!loading && !keepViewportOnInsert) revealCursorSoon();
        }
        if (update.docChanged || update.selectionSet) {
          scheduleToolbarRefresh();
        }
        // The Edit > Select All menu uses the web view's own command,
        // which bypasses the editor's keymap. When it jumps from a caret
        // in a block of code straight to the whole document, keep the
        // selection inside that block instead.
        if (update.selectionSet && !update.docChanged && update.state.doc.length > 0) {
          const next = update.state.selection.main;
          if (next.from === 0 && next.to === update.state.doc.length) {
            const previous = update.startState.selection.main;
            const block = codeBlockSelection(update.startState, previous.head);
            if (block && (block.from !== 0 || block.to !== update.state.doc.length)) {
              const editor = update.view;
              queueMicrotask(() => {
                const now = editor.state.selection.main;
                if (now.from === 0 && now.to === editor.state.doc.length) {
                  editor.dispatch({ selection: { anchor: block.from, head: block.to }, scrollIntoView: true });
                }
              });
            }
          }
        }
        updateSlashMenu(update);
        updateSearch(update);
      }),
      EditorView.theme(
        {
          "&": {
            backgroundColor: "transparent",
            color: "var(--text-normal)",
            fontSize: "var(--font-text-size)",
            height: "auto",
          },
          "&.cm-focused": { outline: "none" },
          ".cm-scroller": {
            overflow: "visible",
            fontFamily: "var(--font-text)",
            lineHeight: "var(--line-height-normal)",
          },
          ".cm-content": {
            padding: "0",
            caretColor: "var(--caret-color)",
            fontFamily: "var(--font-text)",
            minHeight: "40vh",
          },
          ".cm-cursor, .cm-dropCursor": {
            borderLeftColor: "var(--caret-color)",
            borderLeftWidth: "1.5px",
          },
          "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
            {
              backgroundColor: "var(--text-selection)",
            },
          ".cm-selectionMatch": { backgroundColor: "rgba(138, 92, 246, 0.12)" },
          ".cm-searchMatch": { backgroundColor: "rgba(255, 208, 0, 0.35)" },
          ".cm-searchMatch.cm-searchMatch-selected": {
            backgroundColor: "var(--text-selection)",
          },
          ".cm-tooltip": {
            border: "1px solid var(--background-modifier-border)",
            backgroundColor: "var(--background-primary)",
            borderRadius: "6px",
            boxShadow: "0 4px 16px rgba(0, 0, 0, 0.1)",
          },
        },
        { dark: false },
      ),
    ],
  });
}

/** searchMatches lists every match of a query, up to a cap; null when
 * there are more than that. */
type SearchMatch = { from: number; to: number };

function searchMatches(
  state: EditorState,
  query: SearchQuery,
): SearchMatch[] | null {
  const out: SearchMatch[] = [];
  const cursor = query.getCursor(state);
  for (let m = cursor.next(); !m.done; m = cursor.next()) {
    if (out.length >= 10000) return null;
    out.push({ from: m.value.from, to: m.value.to });
  }
  return out;
}

// The counter is written on every update, but its matches only change
// with the document or the query. Keep the last list instead of scanning
// the whole document again for a selection move.
let searchCache: { doc: EditorState["doc"]; key: string; matches: SearchMatch[] | null } | null = null;

function searchMatchesCached(state: EditorState, query: SearchQuery): SearchMatch[] | null {
  const key = `${query.search}\u0000${query.caseSensitive}\u0000${query.regexp}\u0000${query.wholeWord}\u0000${query.literal}`;
  if (searchCache && searchCache.doc === state.doc && searchCache.key === key) return searchCache.matches;
  const matches = searchMatches(state, query);
  searchCache = { doc: state.doc, key, matches };
  return matches;
}

/** updateSearch keeps the find bar's counter current and, when the query
 * changes, selects the first match from the caret so the page shows it
 * as a selected range rather than just a marked one. */
function updateSearch(update: ViewUpdate): void {
  const state = update.state;
  if (!searchPanelOpen(state)) return;
  const query = getSearchQuery(state);
  const before = getSearchQuery(update.startState);
  const opened = !searchPanelOpen(update.startState);
  const sameQuery =
    query.search === before.search &&
    query.caseSensitive === before.caseSensitive &&
    query.regexp === before.regexp &&
    query.wholeWord === before.wholeWord &&
    query.literal === before.literal;
  if ((opened || !sameQuery) && query.valid && query.search) {
    const matches = searchMatchesCached(state, query);
    if (matches && matches.length > 0) {
      const pos = state.selection.main.from;
      const match = matches.find((m) => m.from >= pos) ?? matches[0];
      const doc = state.doc;
      queueMicrotask(() => {
        if (view.state.doc !== doc) return;
        view.dispatch({
          selection: { anchor: match.from, head: match.to },
          effects: EditorView.scrollIntoView(match.from),
        });
      });
    }
  }
  updateSearchCount(state);
}

/** updateSearchCount writes "1/13" — the current match and the total —
 * into the find panel. */
function updateSearchCount(state: EditorState): void {
  const panel = document.querySelector<HTMLElement>(".cm-panel.cm-search");
  if (!panel) return;
  let count = panel.querySelector<HTMLElement>(".swift-search-count");
  if (!count) {
    count = document.createElement("span");
    count.className = "swift-search-count";
    panel.querySelector<HTMLElement>('input[name="search"]')?.after(count);
  }
  const query = getSearchQuery(state);
  if (!query.search || !query.valid) {
    count.textContent = "";
    return;
  }
  const matches = searchMatchesCached(state, query);
  if (!matches) {
    count.textContent = "10000+";
    return;
  }
  if (matches.length === 0) {
    count.textContent = "无结果";
    return;
  }
  const selection = state.selection.main;
  const index = matches.findIndex((m) => m.from === selection.from && m.to === selection.to);
  count.textContent = index >= 0 ? `${index + 1}/${matches.length}` : `–/${matches.length}`;
}

const view = new EditorView({
  state: makeEditorState(""),
  parent: els.editor,
});
attachView(view);

// CodeMirror puts its search panel inside the scrolling editor, whose
// position: fixed is then relative to the document and scrolls away. The
// note's page scrolls in the outer scroller, so float the panel at the top
// of the view instead. The panel's own listeners travel with it.
const searchPanels = new MutationObserver(() => {
  const panels = els.editor.querySelector<HTMLElement>(".cm-panels");
  if (!panels) return;
  const panel = panels.querySelector<HTMLElement>(".cm-panel.cm-search");
  if (panel) arrangeSearchPanel(panel);
  if (panels.parentElement === document.body) return;
  for (const old of document.querySelectorAll<HTMLElement>("body > .cm-panels")) {
    if (old !== panels) old.remove();
  }
  document.body.appendChild(panels);
  panels.querySelector<HTMLInputElement>('input[name="search"]')?.focus();
});

/** arrangeSearchPanel lays the find panel out as two rows: the field
 * with its counter and arrows, then the options. CodeMirror creates all
 * its parts flat; the row wrappers let the panel read as a small form. */
function arrangeSearchPanel(panel: HTMLElement): void {
  if (panel.dataset.arranged === "1") return;
  panel.dataset.arranged = "1";
  const field = panel.querySelector<HTMLInputElement>('input[name="search"]');
  const next = panel.querySelector<HTMLButtonElement>('button[name="next"]');
  const prev = panel.querySelector<HTMLButtonElement>('button[name="prev"]');
  const all = panel.querySelector<HTMLButtonElement>('button[name="select"]');
  const close = panel.querySelector<HTMLButtonElement>('button[name="close"]');
  if (!field || !next || !prev) return;

  const main = document.createElement("div");
  main.className = "swift-search-row swift-search-main";
  main.append(field);
  const count = panel.querySelector<HTMLElement>(".swift-search-count");
  if (count) main.append(count);

  const nav = document.createElement("div");
  nav.className = "swift-search-nav";
  const chevron = (d: string) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
  prev.innerHTML = chevron("m18 15-6-6-6 6");
  prev.title = "上一个";
  next.innerHTML = chevron("m6 9 6 6 6-6");
  next.title = "下一个";
  nav.append(prev, next);
  main.append(nav);
  if (close) main.append(close);

  const options = document.createElement("div");
  options.className = "swift-search-row swift-search-options";
  options.append(...Array.from(panel.querySelectorAll<HTMLElement>("label")));
  if (all) {
    all.classList.add("swift-search-all");
    options.append(all);
  }
  panel.append(main, options);
}
searchPanels.observe(els.editor, { childList: true, subtree: true });

// The find bar is a page field, so Edit > Paste has to stay available
// even in reading mode: the page fills the field and drops the text when
// no field has the focus.
let searchOpen = false;
const searchFocus = new MutationObserver(() => {
  const open = document.querySelector("body > .cm-panels") !== null;
  if (open === searchOpen) return;
  searchOpen = open;
  const focused = open || (!previewMode && !isReadOnly());
  void bridge.call<void>(`${SERVICE}.SetFocused`, focused).catch(() => undefined);
});
searchFocus.observe(document.body, { childList: true });

els.editor.addEventListener("click", (event) => {
  const target = event.target as HTMLElement | null;
  const link = target?.closest<HTMLElement>("[data-href]");
  if (!link) return;
  if (!event.metaKey && !event.ctrlKey) return;
  event.preventDefault();
  const href = link.dataset.href ?? "";
  if (href) openLink(href);
});

els.editor.addEventListener("paste", handlePaste, true);
document.addEventListener("contextmenu", openContextMenu);
document.addEventListener("copy", copyMixedSelection, true);
document.addEventListener(
  "cut",
  (event) => {
    if (!isReadOnly()) return;
    const target = event.target;
    if (!(target instanceof Node)) return;
    if (!view.contentDOM.contains(target) && !els.title.contains(target)) return;
    event.preventDefault();
    event.stopPropagation();
  },
  true,
);

/** settleAfterReflow scrolls the page so pos keeps the screen height it
 * had before the layout above it changed, as when a code block's ``` lines
 * expand under the caret. Without it the line under the pointer moves. */
function settleAfterReflow(pos: number, before: number) {
  view.requestMeasure({
    read(v) {
      const coords = v.coordsAtPos(pos);
      return coords ? coords.top - before : 0;
    },
    write(delta) {
      if (Math.abs(delta) < 0.5) return;
      const before = els.scroller.scrollTop;
      els.scroller.scrollTop = before + delta;
      // Only a page that actually scrolled sends the event, and this
      // scroll is the editor's own: a menu that is already up stays up.
      if (els.scroller.scrollTop !== before) holdScrollClose();
    },
  });
}

// WebKit selects the newline under a right click, which CodeMirror draws
// as a whole line highlighted past its end. The caret belongs where the
// menu opened, so that range is dropped as soon as the browser makes it,
// before the frame that would draw it: folding it after the click showed
// the highlight for one frame.
let contextClickPos: number | null = null;
// A right click inside an existing selection keeps that selection (so the
// menu can copy or cut it). When WebKit changes the selection on its own
// during the click, this is the range the selectionchange listener puts
// back in place of the click position.
let contextClickSelection: { anchor: number; head: number } | null = null;
document.addEventListener("selectionchange", () => {
  if (contextClickPos === null) return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return;
  const pos = contextClickPos;
  contextClickPos = null;
  const kept = contextClickSelection;
  contextClickSelection = null;
  view.dispatch({ selection: kept ?? { anchor: pos } });
});
window.addEventListener(
  "mouseup",
  (event) => {
    if (event.button !== 2) return;
    const pos = contextClickPos;
    contextClickPos = null;
    contextClickSelection = null;
    if (pos === null) return;
    const sel = view.state.selection.main;
    if (sel.from === pos && sel.to === pos + 1) {
      view.dispatch({ selection: { anchor: pos } });
    }
  },
  true,
);

// The collapsed ``` lines are part of the code block's padding. A click
// there enters the code block instead of putting the caret in the fence.
// Dragging from one still selects, so the mousedown is left to CodeMirror
// and only a click (the selection is empty when the button is released)
// moves the caret down into the code.
let fenceClickPos: number | null = null;
els.editor.addEventListener(
  "mousedown",
  (event) => {
    fenceClickPos = null;
    // A right click is the menu's, which must not move the caret into the
    // code below the fence.
    if (event.button !== 0) return;
    const target = (event.target as HTMLElement | null)?.closest(".swift-fence-spacer");
    if (!(target instanceof HTMLElement)) return;
    const isTop = target.classList.contains("swift-fence-top");
    const sibling = isTop ? target.nextElementSibling : target.previousElementSibling;
    if (!(sibling instanceof HTMLElement)) return;
    try {
      fenceClickPos = isTop
        ? view.posAtDOM(sibling, 0)
        : view.posAtDOM(sibling, sibling.textContent?.length ?? 0);
    } catch {
      fenceClickPos = null;
    }
  },
  true,
);

window.addEventListener(
  "mouseup",
  () => {
    if (fenceClickPos === null) return;
    const pos = fenceClickPos;
    fenceClickPos = null;
    // A drag leaves a selection that starts at the fence: keep it. Only a
    // click, with nothing selected, enters the code line.
    if (!view.state.selection.main.empty) return;
    view.dispatch({ selection: { anchor: pos } });
    view.focus();
  },
  true,
);

// Edit > Paste is enabled only while the page has the keyboard. The
// title field counts too: without its focus report, a paste by Cmd+V in it
// reaches the menu, and the disabled menu item drops the text.
function syncFocus(): void {
  void bridge.call<void>(`${SERVICE}.SetFocused`, !isReadOnly()).catch(() => undefined);
}

window.addEventListener("focus", () => syncFocus());
window.addEventListener("blur", () => {
  void bridge.call<void>(`${SERVICE}.SetFocused`, false).catch(() => undefined);
});
els.scroller.addEventListener("dragover", (e) => {
  if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
});
els.scroller.addEventListener("drop", (e) => {
  if (e.dataTransfer?.files.length) {
    e.preventDefault();
    void insertFiles(Array.from(e.dataTransfer.files));
  }
});

function markDirty() {
  dirty = true;
  setStatus("正在保存…", "saving");
  window.clearTimeout(saveStateTimer);
  saveStateTimer = window.setTimeout(() => {
    if (dirty) setStatus("等待保存", "dirty");
  }, 2500);
}

function syncChanged() {
  if (!docId) return;
  void bridge
    .call<void>(`${SERVICE}.Changed`, docId, currentMarkdown)
    .catch((err) => {
      console.warn("changed failed", err);
      setStatus("保存失败", "error");
    });
}

/** viewportAnchor is the document position at the top of the page. It is
 * saved with the scroll offset because block heights are only estimates
 * in a freshly opened view: restoring the offset alone can land a
 * screenful away from the text the reader was looking at. */
function viewportAnchor(): number {
  const rect = els.scroller.getBoundingClientRect();
  const y = rect.top + 80;
  const at = view.posAtCoords({ x: rect.left + 40, y });
  if (at !== null) return at;
  return view.lineBlockAtHeight(Math.max(0, y - view.documentTop)).from;
}

function flushScrollPosition() {
  window.clearTimeout(scrollTimer);
  scrollTimer = 0;
  if (!current || !docId || docId === "note" || loading) return;
  void bridge
    .call<void>(`${SERVICE}.Scroll`, docId, Math.max(0, els.scroller.scrollTop), viewportAnchor())
    .catch((err) => console.warn("scroll failed", err));
}

function queueScrollPosition() {
  if (!current || !docId || docId === "note" || loading) return;
  window.clearTimeout(scrollTimer);
  scrollTimer = window.setTimeout(flushScrollPosition, 220);
}

function restoreDocumentScroll(scrollTop: number, anchor = 0) {
  const top = Number.isFinite(scrollTop) && scrollTop > 0 ? scrollTop : 0;
  window.cancelAnimationFrame(scrollRestoreRaf);
  els.scroller.scrollTop = top;
  // CodeMirror finishes its first layout on the next frame.
  scrollRestoreRaf = window.requestAnimationFrame(() => {
    scrollRestoreRaf = 0;
    els.scroller.scrollTop = top;
    if (anchor > 0) {
      // The offset comes from the last layout, of a view that had
      // measured its blocks. Scroll the document position that was at
      // the top of the page back there instead.
      const pos = Math.min(anchor, view.state.doc.length);
      view.dispatch({
        effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 80 }),
      });
    }
  });
}

function queueCount() {
  window.clearTimeout(countTimer);
  countTimer = window.setTimeout(updateCount, 120);
}

function queueOutline() {
  window.clearTimeout(outlineTimer);
  outlineTimer = window.setTimeout(renderOutline, 90);
}

function updateCount() {
  const words = countWords(currentMarkdown);
  const chars = countCharacters(currentMarkdown);
  els.statusCount.textContent = `${formatCount(words)} 个词 ${formatCount(chars)} 个字符`;
}

function formatCount(n: number): string {
  return n.toLocaleString("zh-CN");
}

function setStatus(text: string, state: StatusPayload["state"]) {
  els.statusState.textContent = text;
  els.statusState.dataset.state = state;
}

function setTitle(title: string, focus = false) {
  previousTitle = title;
  els.title.textContent = title;
  els.title.classList.toggle("is-empty", title.length === 0);
  if (focus) {
    els.title.focus();
    const range = document.createRange();
    range.selectNodeContents(els.title);
    range.collapse(false);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  }
}

function setReadOnly(value: boolean) {
  readOnly = value;
  applyDocumentMode();
}

function isReadOnly(): boolean {
  return readOnly || previewMode;
}

function applyDocumentMode() {
  const value = isReadOnly();
  view.dispatch({
    effects: saveCompartment.reconfigure(EditorView.editable.of(!value)),
  });
  els.title.setAttribute("contenteditable", value ? "false" : "true");
  els.toolbar.hidden = previewMode;
  els.statusMode.hidden = !value;
  if (previewMode) els.statusMode.textContent = "预览";
  else if (readOnly) els.statusMode.textContent = "只读";
  refreshToolbar();
}

function setPreviewMode(value: boolean) {
  if (!current || previewMode === value) return;
  previewMode = value;
  current.previewMode = value;
  closeSlash();
  closeBlockMenu();
  applyDocumentMode();
  view.dispatch({ effects: refreshPreview.of(null) });
  if (previewMode) {
    setStatus("预览", "readonly");
    void bridge.call<void>(`${SERVICE}.SetFocused`, false).catch(() => undefined);
  } else {
    if (readOnly) {
      setStatus("只读", "readonly");
    } else if (dirty) {
      setStatus("正在保存…", "saving");
      view.focus();
      void bridge.call<void>(`${SERVICE}.SetFocused`, true).catch(() => undefined);
    } else {
      setStatus("已保存", "saved");
      view.focus();
      void bridge.call<void>(`${SERVICE}.SetFocused`, true).catch(() => undefined);
    }
  }
}

function applySettings(settingsValue: SettingsPayload) {
  settings.fontSize = settingsValue.fontSize > 0 ? settingsValue.fontSize : 16;
  settings.lineHeight = settingsValue.lineHeight > 0 ? settingsValue.lineHeight : 1.5;
  settings.readableLineWidth = settingsValue.readableLineWidth;
  const tabSize = clampTabSize(settingsValue.tabSize);
  const tabChanged = tabSize !== settings.tabSize;
  const marksChanged = settingsValue.indentMarks !== settings.indentMarks;
  settings.indentMarks = settingsValue.indentMarks;
  settings.tabSize = tabSize;
  document.documentElement.style.setProperty("--font-text-size", `${settings.fontSize}px`);
  document.documentElement.style.setProperty("--line-height-normal", String(settings.lineHeight));
  els.page.classList.toggle("is-readable-line-width", settings.readableLineWidth);
  if (typeof view === "undefined") return;
  // A new font size or line height moves every line; measure again so the
  // caret and clicks stay on the text.
  view.requestMeasure();
  // The tab and indent width are part of the state, so replace them there;
  // the indent marks are drawn by the decorations, which rebuild on
  // refreshPreview.
  const effects: StateEffect<unknown>[] = [];
  if (tabChanged) effects.push(indentCompartment.reconfigure(indentExtensions()));
  if (marksChanged) effects.push(refreshPreview.of(null));
  if (effects.length > 0) view.dispatch({ effects });
}

function clampOutlineWidth(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return 240;
  return Math.min(Math.max(width, 180), 420);
}

function applyOutlineWidth(width: number) {
  outlineWidth = clampOutlineWidth(width);
  document.documentElement.style.setProperty("--outline-width", `${outlineWidth}px`);
}

function openDocument(payload: OpenPayload) {
  if (current && payload.id !== docId) flushScrollPosition();
  loading = true;
  closeSlash();
  closeBlockMenu();
  closeContextMenu();
  closeSearchPanel(view);
  current = payload;
  previewMode = Boolean(payload.previewMode);
  // The initial decoration build reads the mode, before setReadOnly runs.
  readOnly = Boolean(payload.readOnly);
  docId = payload.id;
  currentMarkdown = payload.content;
  dirty = false;
  applySettings({
    fontSize: payload.fontSize,
    lineHeight: payload.lineHeight,
    readableLineWidth: payload.readableLineWidth,
    indentMarks: payload.indentMarks,
    tabSize: payload.tabSize,
  });
  setTitle(payload.title);
  const modeText = previewMode ? "预览" : payload.readOnly ? "只读" : "已保存";
  setStatus(modeText, previewMode || payload.readOnly ? "readonly" : "saved");
  applyOutlineWidth(payload.outlineWidth);
  els.outline.hidden = !payload.outlineOpen;
  els.outlineResizer.hidden = !payload.outlineOpen;
  view.setState(makeEditorState(payload.content));
  searchCache = null;
  // A page that is only a table opens with the caret on the blank line
  // after it, so the table is shown rendered instead of as the active
  // source block. Clicking the table still enters its source.
  if (payload.content.endsWith("\n")) {
    const lines = payload.content.split("\n");
    if (tableOnly(lines, parseFences(lines))) {
      const end = view.state.doc.length;
      view.dispatch({ selection: { anchor: end, head: end } });
    }
  }
  setReadOnly(payload.readOnly);
  loading = false;
  const focusTitle = Boolean(payload.focusTitle) && !isReadOnly();
  if (focusTitle) {
    // A new, untitled page wants its title first; its body is one Tab or
    // Down press away.
    setTitle(payload.title, true);
    void bridge.call<void>(`${SERVICE}.SetFocused`, false).catch(() => undefined);
  } else {
    view.focus();
    void bridge.call<void>(`${SERVICE}.SetFocused`, !isReadOnly()).catch(() => undefined);
  }
  restoreDocumentScroll(payload.scrollTop, payload.scrollAnchor ?? 0);
  updateCount();
  renderOutline();
  refreshToolbar();
  scheduleMermaid();
}

let mermaidTimer = 0;
function scheduleMermaid() {
  window.clearTimeout(mermaidTimer);
  mermaidTimer = window.setTimeout(prefetchMermaid, 260);
}

async function prefetchMermaid() {
  const lines = currentMarkdown.split("\n");
  const fences = parseFences(lines);
  let rendered = false;
  for (const fence of fences) {
    if (fence.lang !== "mermaid") continue;
    if (cachedMermaidSvg(fence.code)) continue;
    const svg = await renderMermaidSvg(fence.code);
    if (svg) rendered = true;
  }
  if (rendered) view.dispatch({ effects: reloadMermaid.of(null) });
}

let revealRaf = 0;
// lastPointerAt is when the page last saw a press, so a caret the reader
// clicked stays where they clicked it.
let lastPointerAt = 0;
// Pointer drags freeze live-preview reflow until release so selected rows
// stay under the pointer instead of expanding or moving mid-drag.
let selectionDragging = false;
// insertText keeps the viewport where the reader left it, even when a paste
// or block insertion extends past the current screen.
let keepViewportOnInsert = false;

function finishSelectionDrag() {
  if (!selectionDragging) return;
  selectionDragging = false;
  lastPointerAt = performance.now();
  view.dispatch({ effects: holdPreview.of(false) });
}

els.editor.addEventListener(
  "mousedown",
  (event) => {
    lastPointerAt = performance.now();
    if (event.button !== 0) return;
    selectionDragging = true;
    view.dispatch({ effects: holdPreview.of(true) });
  },
  true,
);
window.addEventListener(
  "mousemove",
  (event) => {
    if (!selectionDragging) return;
    if ((event.buttons & 1) === 0) {
      finishSelectionDrag();
      return;
    }
    lastPointerAt = performance.now();
  },
  true,
);
window.addEventListener("mouseup", () => {
  lastPointerAt = performance.now();
  finishSelectionDrag();
});
window.addEventListener("blur", finishSelectionDrag);
window.addEventListener("pointercancel", finishSelectionDrag, true);

function revealCursorSoon() {
  if (revealRaf || selectionDragging) return;
  revealRaf = window.requestAnimationFrame(() => {
    revealRaf = 0;
    // A click lands where the reader can already see it. Scrolling for it
    // would move the text right after the click, under the pointer, which
    // is what makes a line feel like it jumped. Only the caret moved by
    // the keyboard scrolls the page.
    if (selectionDragging || performance.now() - lastPointerAt < 500) return;
    const head = view.state.selection.main.head;
    revealPosition(head);
  });
}

/** revealPosition scrolls the page so pos is comfortably in view. */
function revealPosition(pos: number) {
  window.requestAnimationFrame(() => {
    const coords = view.coordsAtPos(pos);
    const rect = els.scroller.getBoundingClientRect();
    const margin = 60;
    if (!coords) {
      // In preview mode CodeMirror cannot scroll its own overflow-visible
      // scroller when the selection is outside the rendered viewport.
      const block = view.lineBlockAt(pos);
      els.scroller.scrollTop += view.documentTop + block.top - (rect.top + margin);
      return;
    }
    if (coords.top < rect.top + margin) {
      els.scroller.scrollTop -= rect.top + margin - coords.top;
    } else if (coords.bottom > rect.bottom - margin) {
      els.scroller.scrollTop += coords.bottom - (rect.bottom - margin);
    }
  });
}

/** revealAtTop scrolls the page so pos sits near the top, which is where a
 * jump from the outline should leave the heading it jumps to. */
function revealAtTop(pos: number) {
  const align = () => {
    const rect = els.scroller.getBoundingClientRect();
    const margin = 72;
    const coords = view.coordsAtPos(pos);
    if (coords) {
      els.scroller.scrollTop += coords.top - (rect.top + margin);
      return;
    }
    const block = view.lineBlockAt(pos);
    els.scroller.scrollTop += view.documentTop + block.top - (rect.top + margin);
  };
  window.requestAnimationFrame(() => {
    align();
    // The page renders more of the note once it scrolls, which can move
    // the heading; land once more after that layout pass.
    window.requestAnimationFrame(align);
  });
}

/** reloadDocument replaces the page's text after an external edit. */
function reloadDocument(payload: ReloadPayload) {
  if (!current || payload.id !== docId || loading) return;
  const selection = view.state.selection.main;
  const anchor = Math.min(selection.anchor, payload.content.length);
  const head = Math.min(selection.head, payload.content.length);
  const scrollTop = els.scroller.scrollTop;
  const hadFocus = view.hasFocus;
  loading = true;
  dirty = false;
  closeSlash();
  closeBlockMenu();
  currentMarkdown = payload.content;
  if (current) current.content = payload.content;
  view.setState(makeEditorState(payload.content));
  searchCache = null;
  setReadOnly(readOnly);
  view.dispatch({ selection: { anchor, head } });
  loading = false;
  if (hadFocus && !isReadOnly()) view.focus();
  els.scroller.scrollTop = scrollTop;
  updateCount();
  renderOutline();
  refreshToolbar();
  scheduleMermaid();
  if (previewMode) {
    setStatus("预览", "readonly");
  } else {
    setStatus(readOnly ? "只读" : "已保存", readOnly ? "readonly" : "saved");
  }
  toast("已从磁盘更新");
}

/** dispatchWithoutReveal runs an insertion without scrolling the caret into
 * view, and cancels a reveal queued by the change before it. */
function dispatchWithoutReveal(dispatch: () => void) {
  if (revealRaf) {
    window.cancelAnimationFrame(revealRaf);
    revealRaf = 0;
  }
  keepViewportOnInsert = true;
  try {
    dispatch();
  } finally {
    keepViewportOnInsert = false;
  }
}

function insertText(
  text: string,
  opts: { block?: boolean; atCursor?: boolean; cursor?: (insert: string) => number } = {},
) {
  if (isReadOnly()) return;
  const { from, to } = view.state.selection.main;
  // Windows clipboards write CRLF; the page, like every document, reads
  // lines by LF.
  let insert = text.replace(/\r\n?/g, "\n");
  if (opts.block) {
    const before = view.state.doc.sliceString(0, from);
    const after = view.state.doc.sliceString(to);
    if (before.length > 0 && !before.endsWith("\n")) insert = "\n" + insert;
    if (!after.startsWith("\n") && after.length > 0) insert = insert + "\n";
  }
  dispatchWithoutReveal(() => {
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + (opts.cursor ? opts.cursor(insert) : insert.length) },
    });
  });
  view.focus();
}

/** replaceSelectionText pastes plain text into every selection range without
 * moving the page. */
function replaceSelectionText(text: string): void {
  if (isReadOnly()) return;
  dispatchWithoutReveal(() => {
    view.dispatch({
      ...view.state.replaceSelection(text.replace(/\r\n?/g, "\n")),
      userEvent: "input.paste",
    });
  });
  view.focus();
}

/** insertCodeBlock inserts a fenced block with the caret on its empty
 * body line, ready for code. */
function insertCodeBlock(): void {
  insertText("```\n\n```", {
    block: true,
    cursor: (insert) => {
      const open = insert.indexOf("```");
      const next = insert.indexOf("\n", open);
      return next < 0 ? insert.length : next + 1;
    },
  });
}

/** insertTable inserts a two-column table and the blank line after it,
 * which keeps the caret outside: the table shows rendered at once. */
function insertTable(): void {
  insertText("| 列 1 | 列 2 |\n| --- | --- |\n| 内容 | 内容 |\n", { block: true });
}

function wrapSelection(before: string, after = before) {
  if (isReadOnly()) return;
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  if (selected.startsWith(before) && selected.endsWith(after) && selected.length >= before.length + after.length) {
    const inner = selected.slice(before.length, selected.length - after.length);
    view.dispatch({
      changes: { from, to, insert: inner },
      selection: { anchor: from, head: from + inner.length },
    });
    return;
  }
  const insert = before + selected + after;
  view.dispatch({
    changes: { from, to, insert },
    selection: selected
      ? { anchor: from + before.length, head: from + before.length + selected.length }
      : { anchor: from + before.length },
  });
  view.focus();
}

/** hasNode reports whether pos sits inside one of the Markdown nodes. */
function hasNode(pos: number, names: string[]): boolean {
  let node: any = syntaxTree(view.state).resolveInner(pos, -1);
  while (node) {
    if (names.includes(node.name)) return true;
    node = node.parent;
  }
  return false;
}

/** codeBlockSelection returns the text inside the fenced block holding
 * pos, without its opening and closing fences. It returns null outside a
 * block and for an empty block, where there is no inner text to select. */
function codeBlockSelection(state: EditorState, pos: number): { from: number; to: number } | null {
  const doc = state.doc;
  if (doc.length === 0) return null;
  const line = doc.lineAt(Math.max(0, Math.min(pos, doc.length)));
  const lines: string[] = [];
  for (let i = 1; i <= doc.lines; i++) lines.push(doc.line(i).text);
  const fence = fenceAt(parseFences(lines), line.number - 1);
  if (!fence) return null;
  // An empty block has its closing fence on the line after the opening
  // one; selecting no text would make Select All appear broken.
  if (fence.closeLine !== -1 && fence.closeLine === fence.openLine + 1) return null;
  const firstBodyLine = fence.openLine + 2;
  if (firstBodyLine > doc.lines) return null;
  const from = doc.line(firstBodyLine).from;
  const to = fence.closeLine === -1
    ? doc.length
    : Math.max(from, doc.line(fence.closeLine + 1).from - 1);
  return to > from ? { from, to } : null;
}

/** selectCodeBlock handles Mod-a inside a fenced code block: it selects
 * the block's inner text. Outside one the default Select All runs. */
function selectCodeBlock(view: EditorView): boolean {
  const block = codeBlockSelection(view.state, view.state.selection.main.head);
  if (!block) return false;
  view.dispatch({ selection: { anchor: block.from, head: block.to }, scrollIntoView: true });
  return true;
}

/** fenceInput closes the code fence when a third backtick begins one.
 * The closing fence goes two lines below, so the language can still be
 * typed after the opening fence before the caret enters the body. */
function fenceInput(view: EditorView, from: number, to: number, text: string): boolean {
  if (text !== "`" || from !== to) return false;
  const line = view.state.doc.lineAt(from);
  if (from !== line.to) return false;
  const before = view.state.doc.sliceString(line.from, from);
  const match = /^(\s{0,3})``$/.exec(before);
  if (!match) return false;
  let node: any = syntaxTree(view.state).resolveInner(from, -1);
  while (node) {
    if (node.name === "FencedCode" || node.name === "CodeBlock") return false;
    node = node.parent;
  }
  const indent = match[1];
  view.dispatch({
    changes: { from, to, insert: "`\n\n" + indent + "```" },
    // Keep the caret after the opening fence, where a language goes.
    selection: { anchor: from + 1 },
    scrollIntoView: true,
  });
  return true;
}

/** fenceEnter enters an empty auto-closed code block instead of adding
 * another blank line between its fences. */
function fenceEnter(view: EditorView): boolean {
  if (isReadOnly()) return false;
  const { from, to } = view.state.selection.main;
  if (from !== to) return false;
  const doc = view.state.doc;
  const line = doc.lineAt(from);
  if (from !== line.to) return false;
  const open = /^(\s{0,3})(`{3,}|~{3,})(.*)$/.exec(line.text);
  if (!open) return false;
  if (line.number + 2 > doc.lines) return false;
  const body = doc.line(line.number + 1);
  if (body.text.trim() !== "") return false;
  const close = doc.line(line.number + 2);
  const closing = /^(\s{0,3})(`{3,}|~{3,})\s*$/.exec(close.text);
  if (!closing || closing[2][0] !== open[2][0] || closing[2].length < open[2].length) return false;
  view.dispatch({ selection: { anchor: body.from }, scrollIntoView: true });
  return true;
}

/** deleteFencePair removes both sides of a closed fence when a normal
 * Backspace or Delete would leave only one side behind. */
function deleteFencePair(view: EditorView, forward: boolean): boolean {
  if (isReadOnly() || view.state.selection.ranges.length !== 1) return false;
  const { from, to } = view.state.selection.main;
  const ranges = codeFenceDeletionRanges(view.state.doc.toString(), from, to, forward);
  if (!ranges) return false;
  view.dispatch({
    changes: ranges,
    userEvent: from === to ? (forward ? "delete.forward" : "delete.backward") : "delete.selection",
    scrollIntoView: true,
  });
  return true;
}

/** selectedLines returns the lines a selection covers; a selection that
 * ends at a line's start does not include that line. */
function selectedLines() {
  const { from, to } = view.state.selection.main;
  const first = view.state.doc.lineAt(from);
  let last = view.state.doc.lineAt(to);
  if (to > from && last.from === to) last = view.state.doc.line(last.number - 1);
  return { first, last };
}

/** setBlockKind changes every selected line to a heading, list or quote.
 * A second press removes the style from all of them. */
function setBlockKind(kind: BlockKind, level = 0) {
  if (isReadOnly()) return;
  if (hasNode(view.state.selection.main.head, ["FencedCode", "CodeBlock"])) return;
  const { from, to } = view.state.selection.main;
  const { first, last } = selectedLines();
  const lines: string[] = [];
  for (let n = first.number; n <= last.number; n++) lines.push(view.state.doc.line(n).text);
  const nextLines = transformBlockLines(lines, kind, level);
  const newText = nextLines.join("\n");
  if (newText === view.state.doc.sliceString(first.from, last.to)) {
    view.focus();
    return;
  }

  const starts: number[] = [];
  let at = first.from;
  for (const text of nextLines) {
    starts.push(at);
    at += text.length + 1;
  }
  const mapPosition = (pos: number): number => {
    if (pos > last.to) return starts[starts.length - 1] + nextLines[nextLines.length - 1].length;
    const line = view.state.doc.lineAt(pos);
    const index = line.number - first.number;
    const oldInfo = readBlockLine(line.text);
    const newInfo = readBlockLine(nextLines[index]);
    const oldContentStart = line.from + oldInfo.indent.length + oldInfo.prefix.length;
    const newContentStart = starts[index] + newInfo.indent.length + newInfo.prefix.length;
    if (pos <= oldContentStart) return newContentStart;
    return newContentStart + Math.min(pos - oldContentStart, newInfo.content.length);
  };
  view.dispatch({
    changes: { from: first.from, to: last.to, insert: newText },
    selection: { anchor: mapPosition(from), head: mapPosition(to) },
  });
  view.focus();
}

function toggleLinePrefix(prefix: string) {
  switch (prefix) {
    case "- ":
      setBlockKind("bullet");
      return;
    case "1. ":
      setBlockKind("ordered");
      return;
    case "- [ ] ":
      setBlockKind("task");
      return;
    case "> ":
      setBlockKind("quote");
      return;
  }
  setBlockKind("paragraph");
}

function setHeading(level: number) {
  if (level <= 0) setBlockKind("paragraph");
  else setBlockKind("heading", level);
}

/** toggleInline removes the markers around the caret, or wraps the selection. */
function toggleInline(marker: string, nodeName: string) {
  if (isReadOnly()) return;
  const { from, to } = view.state.selection.main;
  const head = view.state.selection.main.head;
  let node: any = syntaxTree(view.state).resolveInner(head, -1);
  let found: { from: number; to: number } | null = null;
  while (node) {
    if (node.name === nodeName) {
      found = { from: node.from, to: node.to };
      break;
    }
    node = node.parent;
  }
  if (found) {
    const text = view.state.sliceDoc(found.from, found.to);
    if (text.startsWith(marker) && text.endsWith(marker) && text.length >= marker.length * 2) {
      const innerFrom = found.from;
      const innerTo = found.to - marker.length;
      const anchor = Math.max(innerFrom, Math.min(innerTo, from >= found.from + marker.length ? from - marker.length : from));
      const headPos = Math.max(innerFrom, Math.min(innerTo, to >= found.from + marker.length ? to - marker.length : to));
      view.dispatch({
        changes: [
          { from: found.from, to: found.from + marker.length, insert: "" },
          { from: found.to - marker.length, to: found.to, insert: "" },
        ],
        selection: { anchor, head: headPos },
      });
      view.focus();
      return;
    }
  }
  wrapSelection(marker);
}

function buildFormattingKeymap() {
  return [
  { key: "Mod-b", run: () => (toggleInline("**", "StrongEmphasis"), true) },
  { key: "Mod-i", run: () => (toggleInline("*", "Emphasis"), true) },
  { key: "Mod-Shift-x", run: () => (toggleInline("~~", "Strikethrough"), true) },
  { key: "Mod-e", run: () => (toggleInline("`", "InlineCode"), true) },
  { key: "Mod-Shift-k", run: () => (wrapLink(), true) },
  { key: "Mod-1", run: () => (setHeading(1), true) },
  { key: "Mod-2", run: () => (setHeading(2), true) },
  { key: "Mod-3", run: () => (setHeading(3), true) },
  { key: "Mod-4", run: () => (setHeading(4), true) },
  { key: "Mod-5", run: () => (setHeading(5), true) },
  { key: "Mod-6", run: () => (setHeading(6), true) },
  { key: "Mod-0", run: () => (setHeading(0), true) },
  { key: "Mod-Shift-7", run: () => (toggleLinePrefix("1. "), true) },
  { key: "Mod-Shift-8", run: () => (toggleLinePrefix("- "), true) },
  { key: "Mod-Shift-9", run: () => (toggleLinePrefix("- [ ] "), true) },
  { key: "Mod-f", run: () => (openSearchPanel(view), true) },
  { key: "Escape", run: () => escapeEditor() },
  ];
}

function wrapLink() {
  if (isReadOnly()) return;
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to) || "链接文字";
  const insert = `[${selected}](https://)`;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + selected.length + 3, head: from + selected.length + 11 },
  });
  view.focus();
}

function escapeEditor(): boolean {
  if (slashOpen) {
    closeSlash();
    return true;
  }
  const panel = document.querySelector(".cm-panel.cm-search");
  if (panel) {
    closeSearchPanel(view);
    return true;
  }
  return false;
}

/** markdownFromHTML converts copied HTML, or returns "" when the
 * clipboard's HTML cannot be read; the text then pastes as it is. */
function markdownFromHTML(html: string): string {
  try {
    return turndown.turndown(html).trim();
  } catch (err) {
    console.warn("clipboard html", err);
    return "";
  }
}

async function handlePaste(event: ClipboardEvent) {
  // Fields paste their own text: the find bar sits inside the editor's
  // element, and its input must get the clipboard, not the note.
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
  if (isReadOnly() || !event.clipboardData) return;
  const data = event.clipboardData;
  // Never leave a paste to CodeMirror's own handler: it scrolls the caret
  // to the bottom of a long insertion, which makes the page jump.
  event.preventDefault();
  const files = clipboardFiles(data);
  if (files.length) {
    await insertFiles(files);
    return;
  }
  const html = data.getData("text/html");
  // Inside a code block the text is literal: converting the clipboard's
  // HTML would escape brackets and turn each source line into a paragraph.
  // Take the code out of the HTML when it is there, otherwise insert the
  // plain text unchanged.
  if (inFencedCode()) {
    const literal = data.getData("text/plain") || data.getData("text/uri-list");
    const code = html ? pastedCodeHTML(html) : null;
    // The plain text keeps every line. When the HTML only holds one line
    // but the clipboard's text has more, the HTML markup (spans, say)
    // lost the breaks the text still has, so the text wins.
    const htmlFlat = code !== null && !code.text.includes("\n");
    if (literal && (!code || (htmlFlat && literal.includes("\n")))) {
      replaceSelectionText(literal);
      return;
    }
    if (code) insertText(code.text);
    return;
  }
  if (html && html.trim()) {
    const code = pastedCodeHTML(html);
    if (code) {
      insertText(fencedCodeBlock(code.text, code.lang), { block: true });
      return;
    }
    const markdownText = markdownFromHTML(html);
    if (markdownText) {
      insertPastedMarkdown(markdownText);
      return;
    }
    // The HTML was unreadable: use the plain text below instead.
  }
  const text = data.getData("text/plain") || data.getData("text/uri-list");
  if (!text) return;
  const body = text.replace(/\r\n?/g, "\n");
  // A plain Markdown table is inserted with a blank line after it, so
  // its page opens with the table rendered rather than as the active
  // source block.
  if (isMarkdownTable(body)) {
    insertText(body.trimEnd() + "\n", { block: true });
    return;
  }
  // A URL pasted over a selection becomes a Markdown link in Obsidian.
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  if (selected && /^https?:\/\/\S+$/.test(text.trim())) {
    insertText(`[${selected}](${text.trim()})`);
    return;
  }
  replaceSelectionText(text);
}

/** inFencedCode reports whether the caret sits in a fenced code block, so
 * a paste there must stay literal text. */
function inFencedCode(): boolean {
  const doc = view.state.doc;
  if (doc.length === 0) return false;
  const line = doc.lineAt(view.state.selection.main.head).number - 1;
  const lines: string[] = [];
  for (let i = 1; i <= doc.lines; i++) lines.push(doc.line(i).text);
  return fenceAt(parseFences(lines), line) !== undefined;
}

/** codeText reads the text of a code container, keeping the line breaks
 * its HTML draws with <br> or with block elements instead of newlines.
 * textContent alone would join such a block into one line. */
function codeText(root: HTMLElement): string {
  const blockTags = new Set(["DIV", "P", "PRE", "LI", "TR", "SECTION", "ARTICLE"]);
  let out = "";
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.textContent ?? "";
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    if (node.tagName === "BR") {
      out += "\n";
      return;
    }
    const block = blockTags.has(node.tagName);
    if (block && out.length > 0 && !out.endsWith("\n")) out += "\n";
    node.childNodes.forEach(walk);
    if (block && out.length > 0 && !out.endsWith("\n")) out += "\n";
  };
  root.childNodes.forEach(walk);
  return out.replace(/\n+$/, "");
}

/** PastedCode is the text and language a clipboard's HTML holds. */
interface PastedCode {
  text: string;
  lang: string;
}

/** pastedCodeHTML returns the code block a clipboard carries, or null when
 * the clipboard is prose. Yuque and other CodeMirror editors serialize a
 * copied highlighted block as one div per source line; reading those lines
 * back keeps indentation, single line breaks and literal punctuation. */
function pastedCodeHTML(html: string): PastedCode | null {
  if (!html.trim()) return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const container =
    doc.querySelector<HTMLElement>(".ne-codeblock .cm-content") ??
    doc.querySelector<HTMLElement>(".cm-content[data-language]") ??
    doc.querySelector<HTMLElement>("pre code") ??
    doc.querySelector<HTMLElement>("pre");
  if (!container) return null;

  const lines = container.querySelectorAll<HTMLElement>(".cm-line");
  const text =
    lines.length > 0
      ? Array.from(lines, (line) => line.textContent ?? "").join("\n")
      : codeText(container);
  if (!text.trim()) return null;

  // Convert only a clipboard that is just the code block. A selection with
  // prose around the code keeps the regular HTML conversion.
  const rest = doc.body.cloneNode(true) as HTMLElement;
  rest.querySelectorAll("script, style").forEach((el) => el.remove());
  const block = rest.querySelector<HTMLElement>(
    ".ne-codeblock, .cm-content[data-language], pre",
  );
  block?.remove();
  if ((rest.textContent ?? "").trim() !== "") return null;

  const code = container.matches("code") ? container : container.querySelector("code");
  let lang =
    code?.getAttribute("data-language") ??
    container.getAttribute("data-language") ??
    "";
  if (!lang) {
    const match = /(?:^|\s)language-([\w+#.-]+)/.exec(code?.className ?? container.className);
    if (match) lang = match[1];
  }
  return { text, lang: lang.trim().toLowerCase() };
}

/** insertIntoField fills the focused input or textarea with text, as a
 * paste into it does, and reports whether there was one. */
function insertIntoField(text: string): boolean {
  const field = document.activeElement;
  if (!(field instanceof HTMLInputElement) && !(field instanceof HTMLTextAreaElement)) {
    return false;
  }
  if (field.type === "checkbox" || field.type === "radio" || field.readOnly || field.disabled) {
    return false;
  }
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? field.value.length;
  field.setRangeText(text, start, end, "end");
  field.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

/** pasteFromClipboard pastes through the app: the page's Paste menu and
 * Shift+Cmd+V read the system clipboard, which the page's own APIs cannot.
 * Rich text becomes Markdown as a native paste does; plain text goes in
 * as it is. */
async function pasteFromClipboard(plain: boolean): Promise<void> {
  if (isReadOnly() || previewMode) return;
  let clip: ClipboardResult;
  try {
    clip = await bridge.call<ClipboardResult>(`${SERVICE}.ReadClipboard`, plain);
  } catch {
    toast("无法读取剪贴板");
    return;
  }
  if (!clip || clip.done) return;
  // The title is one line of plain text: a paste into it must not turn the
  // clipboard into Markdown for the body.
  if (document.activeElement === els.title) {
    insertTitleText(clip.text);
    return;
  }
  // A field of the page takes the text alone: the find bar's input is a
  // field, and the clipboard's Markdown belongs in the note, not in it.
  if (insertIntoField(clip.text)) return;
  // A code block takes the clipboard literally, as a paste with the mouse
  // does: no Markdown escaping and no paragraph breaks between its lines.
  if (inFencedCode()) {
    if (!plain && clip.html.trim()) {
      const code = pastedCodeHTML(clip.html);
      if (code) {
        insertText(code.text);
        return;
      }
    }
    if (clip.text) insertText(clip.text);
    return;
  }
  if (!plain && clip.html.trim()) {
    const code = pastedCodeHTML(clip.html);
    if (code) {
      insertText(fencedCodeBlock(code.text, code.lang), { block: true });
      return;
    }
    const markdown = markdownFromHTML(clip.html);
    if (markdown) {
      insertPastedMarkdown(markdown);
      return;
    }
  }
  if (!plain && clip.markdown.trim()) {
    insertPastedMarkdown(clip.markdown.trim());
    return;
  }
  if (!clip.text) return;
  if (plain) {
    insertText(clip.text);
    return;
  }
  insertFormattedText(clip.text);
}

/** insertFormattedText pastes text the way Markdown reads it: a table
 * gets the blank line that renders it, and a URL over a selection
 * becomes a link. */
function insertFormattedText(text: string): void {
  const body = text.replace(/\r\n?/g, "\n");
  if (isMarkdownTable(body)) {
    insertText(body.trimEnd() + "\n", { block: true });
    return;
  }
  const { from, to } = view.state.selection.main;
  const selected = view.state.sliceDoc(from, to);
  if (selected && /^https?:\/\/\S+$/.test(body.trim())) {
    insertText(`[${selected}](${body.trim()})`);
    return;
  }
  insertText(body);
}

/** menuIcon builds a stroked 24×24 icon, as the app's own menus draw. */
function menuIcon(shapes: string): string {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"' +
    ' stroke="currentColor" stroke-width="1.8" stroke-linecap="round"' +
    ` stroke-linejoin="round">${shapes}</svg>`
  );
}

const menuIcons = {
  cut: menuIcon('<circle cx="6" cy="6" r="3"/><path d="M8.12 8.12 12 12"/><path d="M20 4 8.12 15.88"/><circle cx="6" cy="18" r="3"/><path d="M14.8 14.8 20 20"/>'),
  copy: menuIcon('<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
  paste: menuIcon('<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/>'),
  plain: menuIcon('<path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/>'),
  selectAll: menuIcon('<path d="M5 3a2 2 0 0 0-2 2"/><path d="M19 3a2 2 0 0 1 2 2"/><path d="M21 19a2 2 0 0 1-2 2"/><path d="M5 21a2 2 0 0 1-2-2"/><path d="M9 3h1"/><path d="M9 21h1"/><path d="M14 3h1"/><path d="M14 21h1"/><path d="M3 9v1"/><path d="M21 9v1"/><path d="M3 14v1"/><path d="M21 14v1"/>'),
  link: menuIcon('<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>'),
  openLink: menuIcon('<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'),
};

const isMac = bridge.platform !== "win32" && bridge.platform !== "linux";

function commandShortcut(key: string): string {
  return isMac ? `⌘${key}` : `Ctrl+${key}`;
}

function shiftCommandShortcut(key: string): string {
  return isMac ? `⇧⌘${key}` : `Ctrl+Shift+${key}`;
}

/** openContextMenu shows the page's own menu over the document and its
 * title, which the web view's system menu does not match. Text fields of
 * the page keep the system menu, and nothing else shows one. The image
 * widget keeps its own right click, which copies the picture. */
function openContextMenu(event: MouseEvent) {
  const target = event.target as HTMLElement | null;
  if (!target) return;
  if (target.closest("#title")) {
    event.preventDefault();
    closeSlash();
    closeBlockMenu();
    showContextMenu(event.clientX, event.clientY, titleMenuEntries());
    return;
  }
  if (target.closest("#scroller")) {
    event.preventDefault();
    closeSlash();
    closeBlockMenu();
    let x = event.clientX;
    let y = event.clientY;
    let menuPos = view.state.selection.main.head;
    // A right click puts the caret where the menu opens, as a native
    // editor's does. A menu the keyboard opened has no point of the page:
    // it opens at the caret.
    if (x === 0 && y === 0) {
      const caret = view.coordsAtPos(view.state.selection.main.head);
      if (caret) {
        x = caret.left;
        y = caret.bottom + 4;
      }
    } else {
      const selection = view.state.selection.main;
      const pos = view.posAtCoords({ x, y });
      contextClickPos = pos;
      contextClickSelection = null;
      if (pos !== null) {
        menuPos = pos;
        const inside = !selection.empty && pos >= selection.from && pos <= selection.to;
        if (inside) {
          // A menu opened on selected text works on that selection:
          // keep it, so 复制 and 剪切 stay available. Should WebKit
          // replace the selection with a line of its own, the
          // selectionchange listener puts this range back.
          contextClickSelection = { anchor: selection.anchor, head: selection.head };
        } else {
          // The caret follows the click. WebKit selects a whole line of
          // its own on a right click; the selectionchange listener folds
          // that range back to this position before the frame draws it.
          // The click may also land in a code block whose ``` lines
          // expand once the caret is inside, which moves the line the
          // menu is over; scroll so it stays put.
          const before = view.coordsAtPos(pos)?.top ?? null;
          view.dispatch({ selection: { anchor: pos } });
          if (before !== null) settleAfterReflow(pos, before);
        }
      }
    }
    showContextMenu(x, y, editorMenuEntries(target, menuPos));
    return;
  }
  // Fields of the page, the find bar most of all, keep the system menu.
  if (target.closest("input, textarea")) return;
  event.preventDefault();
  closeContextMenu();
}

/** titleMenuEntries lists the title's right-click menu. The title is one
 * line of plain text, so its paste keeps no formatting. */
function titleMenuEntries(): ContextMenuEntry[] {
  const readOnly = isReadOnly();
  const selection = window.getSelection();
  const hasSelection = Boolean(
    selection && !selection.isCollapsed && selection.rangeCount > 0 &&
    selection.anchorNode && selection.focusNode &&
    els.title.contains(selection.anchorNode) && els.title.contains(selection.focusNode),
  );
  const entries: ContextMenuEntry[] = [];
  if (!readOnly) {
    entries.push({
      label: "剪切",
      icon: menuIcons.cut,
      shortcut: commandShortcut("X"),
      disabled: !hasSelection,
      run: () => runTitleCommand("cut"),
    });
  }
  entries.push({
    label: "复制",
    icon: menuIcons.copy,
    shortcut: commandShortcut("C"),
    disabled: !hasSelection,
    run: () => runTitleCommand("copy"),
  });
  if (!readOnly) {
    entries.push(SEPARATOR, {
      label: "粘贴",
      icon: menuIcons.paste,
      shortcut: commandShortcut("V"),
      run: () => void pasteIntoTitle(),
    });
  }
  entries.push(SEPARATOR, {
    label: "全选",
    icon: menuIcons.selectAll,
    shortcut: commandShortcut("A"),
    run: () => selectTitleText(),
  });
  return entries;
}

/** insertTitleText puts text in the title, on one line, at its caret. */
function insertTitleText(text: string): void {
  const line = text.replace(/\r\n?|\n/g, " ");
  if (!line) return;
  els.title.focus();
  document.execCommand("insertText", false, line);
}

/** pasteIntoTitle inserts the clipboard's text in the title, on one line. */
async function pasteIntoTitle(): Promise<void> {
  let clip: ClipboardResult;
  try {
    clip = await bridge.call<ClipboardResult>(`${SERVICE}.ReadClipboard`, true);
  } catch {
    return;
  }
  if (!clip || clip.done) return;
  insertTitleText(clip.text);
}

function runTitleCommand(command: "cut" | "copy"): void {
  els.title.focus();
  document.execCommand(command);
}

function selectTitleText(): void {
  const range = document.createRange();
  range.selectNodeContents(els.title);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  els.title.focus();
}

/** imageMenuEntries is the menu of a picture: copy it, or set how wide it
 * draws. The width is written into the Markdown, as Obsidian writes it. */
function imageMenuEntries(pos: number, src: string, ref: string): ContextMenuEntry[] {
  const width = (value: string) => () => setImageWidth(pos, value);
  return [
    { label: "复制图片", icon: menuIcons.copy, run: () => copyImage(src, ref) },
    SEPARATOR,
    { label: "原始大小", run: width("") },
    { label: "25% 宽度", run: width("25%") },
    { label: "50% 宽度", run: width("50%") },
    { label: "75% 宽度", run: width("75%") },
    { label: "100% 宽度", run: width("100%") },
  ];
}

/** tableCellMenuEntries is the menu of a table cell: set the column's
 * width, the row's height, or all columns / all rows at once. */
function tableCellMenuEntries(cell: HTMLElement): ContextMenuEntry[] {
  const wrap = cell.closest<HTMLElement>(".swift-table-wrap");
  const lineIndex = Number(wrap?.dataset.tableLine ?? -1);
  if (!Number.isFinite(lineIndex) || lineIndex < 0) return [];
  const doc = view.state.doc;
  const lines: string[] = [];
  for (let i = 1; i <= doc.lines; i++) lines.push(doc.line(i).text);
  const table = parseTables(lines, parseFences(lines)).find((t) => t.fromLine === lineIndex);
  if (!table) return [];
  const row = Number(cell.dataset.tableRow ?? -1);
  const col = Number(cell.dataset.tableCol ?? 0);
  const entries: ContextMenuEntry[] = [
    { label: "列宽…", run: () => editTableSize(table, "width", col) },
    { label: "行高…", run: () => editTableSize(table, "height", row + 1) },
    SEPARATOR,
    { label: "所有列宽…", run: () => editTableSize(table, "width", "all") },
    { label: "所有行高…", run: () => editTableSize(table, "height", "all") },
  ];
  const sized = (table.widths ?? []).some((v) => v > 0) || (table.heights ?? []).some((v) => v > 0);
  if (sized) {
    entries.push(SEPARATOR, {
      label: "恢复默认尺寸",
      run: () => commitTableBlock({ ...table, widths: [], heights: [] }),
    });
  }
  let columns = Math.max(table.header.length, table.align.length);
  for (const r of table.rows) columns = Math.max(columns, r.length);
  entries.push(SEPARATOR);
  // The header row is the table's, not a row of its own: it stays.
  if (row >= 0) entries.push({ label: "删除这一行", run: () => deleteTableRow(table, row) });
  if (columns > 1) entries.push({ label: "删除这一列", run: () => deleteTableColumn(table, col) });
  entries.push(
    SEPARATOR,
    { label: "复制为 Markdown", run: () => copyText(tableMarkdown(table)) },
    { label: "删除表格", run: () => deleteTableBlock(table) },
  );
  return entries;
}

/** deleteTableBlock removes the whole table and the blank line after it. */
function deleteTableBlock(table: TableBlock): void {
  const doc = view.state.doc;
  const first = doc.line(table.fromLine + 1);
  const last = doc.line(Math.min(table.toLine + 1, doc.lines));
  let to = last.to;
  if (doc.sliceString(to, to + 1) === "\n") to += 1;
  if (doc.sliceString(to, to + 1) === "\n") to += 1;
  view.dispatch({ changes: { from: first.from, to, insert: "" } });
}

/** deleteTableRow drops a body row and its height; undo brings it back. */
function deleteTableRow(table: TableBlock, row: number): void {
  if (row < 0 || row >= table.rows.length) return;
  const heights = [...(table.heights ?? [])];
  heights.splice(row + 1, 1);
  commitTableBlock({ ...table, rows: table.rows.filter((_, i) => i !== row), heights });
}

/** deleteTableColumn drops a column from every row, its width and its
 * alignment. The last column stays: a table needs one. */
function deleteTableColumn(table: TableBlock, col: number): void {
  let columns = Math.max(table.header.length, table.align.length);
  for (const r of table.rows) columns = Math.max(columns, r.length);
  if (columns <= 1 || col < 0 || col >= columns) return;
  const widths = [...(table.widths ?? [])];
  widths.splice(col, 1);
  commitTableBlock({
    ...table,
    header: table.header.filter((_, i) => i !== col),
    align: table.align.filter((_, i) => i !== col),
    rows: table.rows.map((r) => r.filter((_, i) => i !== col)),
    widths,
  });
}

/** editTableSize asks for a pixel size and writes it to one column or
 * row, or to every column or row at once. */
function editTableSize(table: TableBlock, kind: "width" | "height", index: number | "all"): void {
  const values = (kind === "width" ? table.widths : table.heights) ?? [];
  const current =
    index === "all"
      ? values.length > 0 && values.every((v) => v === values[0])
        ? values[0]
        : 0
      : (values[index] ?? 0);
  const label = kind === "width" ? "列宽" : "行高";
  askSize(index === "all" ? `所有${label}` : label, current, (value) => {
    setTableSize(table, kind, index, value);
  });
}

/** setTableSize writes the sizes into the table's Markdown: an HTML
 * comment right under the last row, which other tools read as nothing. */
function setTableSize(
  table: TableBlock,
  kind: "width" | "height",
  index: number | "all",
  value: number,
): void {
  const widths = [...(table.widths ?? [])];
  const heights = [...(table.heights ?? [])];
  if (kind === "width") {
    let count = Math.max(table.header.length, table.align.length);
    for (const r of table.rows) count = Math.max(count, r.length);
    while (widths.length < count) widths.push(0);
    if (index === "all") widths.fill(value);
    else widths[index] = value;
  } else {
    const count = table.rows.length + 1;
    while (heights.length < count) heights.push(0);
    if (index === "all") heights.fill(value);
    else heights[index] = value;
  }
  commitTableBlock({ ...table, widths, heights });
}

/** commitTableBlock rewrites the lines of a table from its block. */
function commitTableBlock(table: TableBlock): void {
  if (isReadOnly()) return;
  const doc = view.state.doc;
  const first = doc.line(table.fromLine + 1);
  const last = doc.line(table.toLine + 1);
  const indent = /^[ \t]*/.exec(first.text)?.[0] ?? "";
  const text = tableMarkdown(table, indent);
  if (doc.sliceString(first.from, last.to) === text) return;
  view.dispatch({ changes: { from: first.from, to: last.to, insert: text } });
}

/** askSize asks for a pixel size in a small dialog of the page's own;
 * 0 means automatic. The web view has no window.prompt. */
function askSize(title: string, value: number, done: (value: number) => void): void {
  document.querySelector(".swift-size-dialog")?.remove();
  const dialog = document.createElement("div");
  dialog.className = "swift-size-dialog";
  dialog.setAttribute("role", "dialog");
  dialog.setAttribute("aria-label", title);

  const heading = document.createElement("div");
  heading.className = "swift-size-dialog-title";
  heading.textContent = title;
  dialog.appendChild(heading);

  const input = document.createElement("input");
  input.className = "swift-size-dialog-input";
  input.type = "text";
  input.inputMode = "numeric";
  input.value = String(value);
  input.spellcheck = false;
  input.autocomplete = "off";
  input.setAttribute("aria-label", title);
  dialog.appendChild(input);

  const hint = document.createElement("div");
  hint.className = "swift-size-dialog-hint";
  hint.textContent = "像素；0 表示自动";
  dialog.appendChild(hint);

  const actions = document.createElement("div");
  actions.className = "swift-size-dialog-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "取消";
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "mod-cta";
  confirm.textContent = "确定";
  actions.append(cancel, confirm);
  dialog.appendChild(actions);

  const close = () => {
    document.removeEventListener("mousedown", onDown, true);
    dialog.remove();
    view.focus();
  };
  const submit = () => {
    const text = input.value.trim();
    const n = Number(text);
    if (!/^\d+$/.test(text) || n > 2000) {
      input.classList.add("is-invalid");
      input.focus();
      return;
    }
    close();
    done(n);
  };
  function onDown(event: MouseEvent) {
    if (!dialog.contains(event.target as Node)) close();
  }
  cancel.addEventListener("click", close);
  confirm.addEventListener("click", submit);
  input.addEventListener("input", () => input.classList.remove("is-invalid"));
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") {
      event.preventDefault();
      submit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  });
  dialog.addEventListener("mousedown", (event) => event.stopPropagation());
  dialog.addEventListener("contextmenu", (event) => event.preventDefault());

  document.addEventListener("mousedown", onDown, true);
  document.body.appendChild(dialog);
  input.focus();
  input.select();
}

/** setImageWidth rewrites the image reference on the line at pos so it
 * draws at width, or at its own size when width is empty. */
function setImageWidth(pos: number, width: string) {
  if (isReadOnly()) return;
  const line = view.state.doc.lineAt(pos);
  const text = line.text;
  const wiki = /!\[\[([^\]]+)\]\]/.exec(text);
  if (wiki) {
    const target = wiki[1].split("|")[0].trim();
    const next = width ? `![[${target}|${width}]]` : `![[${target}]]`;
    view.dispatch({ changes: { from: line.from + wiki.index, to: line.from + wiki.index + wiki[0].length, insert: next } });
    view.focus();
    return;
  }
  const standard = /!\[([^\]]*)\]\(([^)]+)\)/.exec(text);
  if (!standard) return;
  const alt = standard[1].split("|")[0].trim();
  const nextAlt = width ? `${alt}|${width}` : alt;
  const next = `![${nextAlt}](${standard[2]})`;
  view.dispatch({
    changes: { from: line.from + standard.index, to: line.from + standard.index + standard[0].length, insert: next },
  });
  view.focus();
}

/** editorMenuEntries lists what the document's right-click menu offers at
 * pos, where the caret would go. */
function editorMenuEntries(target: HTMLElement, pos: number): ContextMenuEntry[] {
  const selection = view.state.selection.main;
  const hasSelection = !selection.empty;
  const readOnly = isReadOnly();
  const link = target.closest<HTMLElement>("[data-href]")?.dataset.href ?? "";
  const entries: ContextMenuEntry[] = [];
  if (link) {
    entries.push({ label: "打开链接", icon: menuIcons.openLink, run: () => openLink(link) });
    entries.push({ label: "复制链接地址", icon: menuIcons.link, run: () => copyText(link) });
    entries.push(SEPARATOR);
  }
  if (!readOnly) {
    entries.push({
      label: "剪切",
      icon: menuIcons.cut,
      shortcut: commandShortcut("X"),
      disabled: !hasSelection,
      run: () => runEditorCommand("cut"),
    });
  }
  entries.push({
    label: "复制",
    icon: menuIcons.copy,
    shortcut: commandShortcut("C"),
    disabled: !hasSelection,
    run: () => runEditorCommand("copy"),
  });
  if (!readOnly) {
    entries.push(SEPARATOR);
    entries.push({
      label: "粘贴",
      icon: menuIcons.paste,
      shortcut: commandShortcut("V"),
      run: () => void pasteFromClipboard(false),
    });
    entries.push({
      label: "粘贴为纯文本",
      icon: menuIcons.plain,
      shortcut: shiftCommandShortcut("V"),
      run: () => void pasteFromClipboard(true),
    });
  }
  entries.push(SEPARATOR);
  entries.push({
    label: "全选",
    icon: menuIcons.selectAll,
    shortcut: commandShortcut("A"),
    run: () => {
      const end = view.state.doc.length;
      view.dispatch({ selection: { anchor: 0, head: end } });
      view.focus();
    },
  });
  if (!readOnly) entries.push(...orderedListMenuEntries(pos));
  if (!readOnly) {
    const cell = target.closest<HTMLElement>(".swift-table [data-table-col]");
    if (cell) entries.push(...tableCellMenuEntries(cell));
  }
  return entries;
}

/** orderedListMenuEntries is the numbering group of an ordered list item:
 * carry on from the list above, start again at 1, or set the number. */
function orderedListMenuEntries(pos: number): ContextMenuEntry[] {
  const doc = view.state.doc;
  if (pos < 0 || pos > doc.length) return [];
  const line = doc.lineAt(pos);
  const item = parseOrderedLine(line.text);
  if (!item) return [];
  return [
    SEPARATOR,
    {
      label: "继续编号",
      run: () => {
        const prev = previousOrdered(line.number);
        renumberListFrom(line.number, (prev?.number ?? 0) + 1, prev?.style);
      },
    },
    {
      label: "开始新列表",
      run: () => renumberListFrom(line.number, 1),
    },
    {
      label: "修改编号值…",
      run: () => editListNumber(line.number),
    },
  ];
}

/** previousOrdered is the last ordered item above the line, skipping blank
 * lines, so a new list can carry on from it. */
function previousOrdered(before: number): { number: number; style: OrderedStyle } | null {
  const doc = view.state.doc;
  for (let n = before - 1; n >= 1; n--) {
    const text = doc.line(n).text;
    if (text.trim() === "") continue;
    const item = parseOrderedLine(text);
    if (item) return { number: item.number, style: item.style };
    break;
  }
  return null;
}

/** renumberListFrom renumbers the ordered item at lineNumber and the
 * items under it, in the list's own style unless style asks for another. */
function renumberListFrom(lineNumber: number, start: number, style?: OrderedStyle) {
  const doc = view.state.doc;
  const lines: string[] = [];
  for (let n = lineNumber; n <= doc.lines; n++) lines.push(doc.line(n).text);
  const next = renumberOrderedFrom(lines, 0, start, style);
  const changes: { from: number; to: number; insert: string }[] = [];
  for (let i = 0; i < next.length; i++) {
    if (next[i] === lines[i]) continue;
    const line = doc.line(lineNumber + i);
    changes.push({ from: line.from, to: line.to, insert: next[i] });
  }
  if (changes.length > 0) view.dispatch({ changes });
  view.focus();
}

/** editListNumber opens the marker's own field on the caret's line. */
function editListNumber(lineNumber: number) {
  const marker = view.dom.querySelector<HTMLElement>(".cm-line.swift-active-line .swift-list-number");
  if (!marker) {
    view.dispatch({ selection: { anchor: view.state.doc.line(lineNumber).from } });
    return;
  }
  marker.click();
}

/** runEditorCommand runs the web view's own cut or copy on the selection. */
function runEditorCommand(command: "cut" | "copy") {
  view.focus();
  document.execCommand(command);
}

/** isMarkdownTable reports text that is one complete pipe table. */
function isMarkdownTable(text: string): boolean {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  return tableOnly(lines, parseFences(lines)) !== null;
}

/** insertPastedMarkdown gives a pasted table its own blank line, so the
 * caret starts outside the table and the table is rendered. */
function insertPastedMarkdown(markdown: string): void {
  if (isMarkdownTable(markdown)) {
    insertText(markdown.trimEnd() + "\n", { block: true });
    return;
  }
  insertText(markdown, { block: false });
}

async function insertFiles(files: File[]) {
  if (isReadOnly()) return;
  for (const file of files) {
    try {
      const base64 = await readBase64(file);
      if (isImageFile(file)) {
        const result = await bridge.call<AttachmentResult>(
          `${SERVICE}.InsertImageData`,
          docId,
          file.name || "图片.png",
          base64,
        );
        if (result?.text) insertText(result.text);
      } else {
        const result = await bridge.call<AttachmentResult>(
          `${SERVICE}.InsertAttachmentData`,
          docId,
          file.name || "附件",
          base64,
        );
        if (result?.text) insertText(result.text);
      }
    } catch (err) {
      toast(`插入失败：${String(err)}`);
    }
  }
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result ?? "");
      const comma = value.indexOf(",");
      resolve(comma >= 0 ? value.slice(comma + 1) : value);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function toast(message: string) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  els.toast.classList.add("is-shown");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    els.toast.classList.remove("is-shown");
    window.setTimeout(() => {
      els.toast.hidden = true;
    }, 160);
  }, 1600);
}


// ---------------------------------------------------------------- toolbar

const toolbarIcons: Record<string, string> = {
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  redo: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
  bullet: '<path d="M9 6h12M9 12h12M9 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
  ordered: '<path d="M10 6h11M10 12h11M10 18h11"/><path d="M4 5h1v4M3.5 9H6"/><path d="M6 18H3.5c0-1 2.5-1.6 2.5-3s-2.5-1.2-2.5 0"/>',
  task: '<rect x="3" y="5" width="5" height="5" rx="1"/><path d="m4 7 1 1 2-2"/><path d="M11 6h10M11 12h10M11 18h10"/><rect x="3" y="13" width="5" height="5" rx="1"/>',
  quote: '<path d="M10 11H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4"/><path d="M20 11h-4a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v8a4 4 0 0 1-4 4"/>',
  code: '<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>',
  codeblock: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m9 10-2 2 2 2M15 10l2 2-2 2"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16M15 4v16"/>',
  mermaid: '<rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="15" width="6" height="6" rx="1"/><path d="M9 6h3a3 3 0 0 1 3 3v6"/><path d="m15 9-3 3 3 3" transform="translate(0 -3)"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
  attachment: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
};

function toolbarIcon(name: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${toolbarIcons[name] ?? ""}</svg>`;
}

function toolbarButton(
  key: string,
  title: string,
  content: string,
  run: () => void,
  extraClass = "",
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `toolbar-btn${extraClass ? " " + extraClass : ""}`;
  button.title = title;
  button.setAttribute("aria-label", title);
  button.innerHTML = content;
  button.addEventListener("click", (event) => {
    event.preventDefault();
    if (button.disabled) return;
    run();
    refreshToolbar();
  });
  toolbarButtons[key] = button;
  return button;
}

function toolbarSeparator(): HTMLElement {
  const sep = document.createElement("span");
  sep.className = "toolbar-sep";
  sep.setAttribute("aria-hidden", "true");
  return sep;
}

let blockButton: HTMLButtonElement | null = null;

function buildToolbar() {
  if (!els.toolbar) return;
  els.toolbar.replaceChildren();
  const group = (...nodes: Node[]) => {
    const wrap = document.createElement("div");
    wrap.className = "toolbar-group";
    for (const node of nodes) wrap.appendChild(node);
    els.toolbar.appendChild(wrap);
    return wrap;
  };

  group(
    toolbarButton("undo", "撤销（⌘Z）", toolbarIcon("undo"), () => {
      undoCommand(view);
      view.focus();
    }),
    toolbarButton("redo", "重做（⇧⌘Z）", toolbarIcon("redo"), () => {
      redoCommand(view);
      view.focus();
    }),
  );
  els.toolbar.appendChild(toolbarSeparator());

  blockButton = document.createElement("button");
  blockButton.type = "button";
  blockButton.id = "toolbar-block";
  blockButton.className = "toolbar-block";
  blockButton.title = "段落样式";
  blockButton.setAttribute("aria-label", "段落样式");
  blockLabel = document.createElement("span");
  blockLabel.textContent = "正文";
  blockButton.appendChild(blockLabel);
  blockButton.insertAdjacentHTML("beforeend", toolbarIcon("chevron"));
  blockButton.addEventListener("click", (event) => {
    event.preventDefault();
    toggleBlockMenu();
  });
  group(blockButton);
  els.toolbar.appendChild(toolbarSeparator());

  group(
    toolbarButton("bold", "加粗（⌘B）", "<span>B</span>", () => toggleInline("**", "StrongEmphasis"), "is-bold"),
    toolbarButton("italic", "斜体（⌘I）", "<span>I</span>", () => toggleInline("*", "Emphasis"), "is-italic"),
    toolbarButton("strike", "删除线（⇧⌘X）", "<span>S</span>", () => toggleInline("~~", "Strikethrough"), "is-strike"),
    toolbarButton("code", "行内代码（⌘E）", toolbarIcon("code"), () => toggleInline("`", "InlineCode")),
    toolbarButton("link", "链接（⇧⌘K）", toolbarIcon("link"), () => wrapLink()),
  );
  els.toolbar.appendChild(toolbarSeparator());

  group(
    toolbarButton("bullet", "无序列表", toolbarIcon("bullet"), () => setBlockKind("bullet")),
    toolbarButton("ordered", "有序列表", toolbarIcon("ordered"), () => setBlockKind("ordered")),
    toolbarButton("task", "任务列表", toolbarIcon("task"), () => setBlockKind("task")),
    toolbarButton("quote", "引用", toolbarIcon("quote"), () => setBlockKind("quote")),
  );
  els.toolbar.appendChild(toolbarSeparator());

  group(
    toolbarButton("codeblock", "代码块", toolbarIcon("codeblock"), insertCodeBlock),
    toolbarButton("table", "表格", toolbarIcon("table"), insertTable),
    toolbarButton("mermaid", "Mermaid 图表", toolbarIcon("mermaid"), () => {
      insertText("```mermaid\nflowchart LR\n    A[开始] --> B[结束]\n```", { block: true });
    }),
  );
  els.toolbar.appendChild(toolbarSeparator());

  group(
    toolbarButton("image", "插入图片", toolbarIcon("image"), () => {
      void pickImage();
    }),
    toolbarButton("attachment", "插入附件", toolbarIcon("attachment"), () => {
      void pickAttachment();
    }),
  );
  els.toolbar.appendChild(toolbarSeparator());

  group(
    toolbarButton("search", "查找（⌘F）", toolbarIcon("search"), () => {
      openSearchPanel(view);
    }),
  );

  els.toolbar.addEventListener("mousedown", (event) => {
    const target = event.target as HTMLElement | null;
    if (target?.closest("button")) event.preventDefault();
  });
}

function scheduleToolbarRefresh() {
  window.clearTimeout(toolbarTimer);
  toolbarTimer = window.setTimeout(refreshToolbar, 40);
}

function setToolbarActive(key: string, active: boolean) {
  toolbarButtons[key]?.classList.toggle("is-active", active);
}

function refreshToolbar() {
  const editingKeys = [
    "undo", "redo", "bold", "italic", "strike", "code", "link",
    "bullet", "ordered", "task", "quote", "codeblock", "table", "mermaid",
    "image", "attachment",
  ];
  for (const key of editingKeys) {
    const button = toolbarButtons[key];
    if (button) button.disabled = !current || isReadOnly();
  }
  if (toolbarButtons.search) toolbarButtons.search.disabled = !current;
  if (blockButton) blockButton.disabled = !current || isReadOnly();
  if (!current) {
    if (blockLabel) blockLabel.textContent = "正文";
    for (const key of editingKeys) setToolbarActive(key, false);
    return;
  }
  const head = view.state.selection.main.head;
  const info = readBlockLine(view.state.doc.lineAt(head).text);
  if (blockLabel) {
    blockLabel.textContent = info.kind === "heading" ? `标题 ${info.level}` : "正文";
  }
  const { first, last } = selectedLines();
  const selected: { text: string }[] = [];
  for (let n = first.number; n <= last.number; n++) selected.push(view.state.doc.line(n));
  const nonBlank = selected.filter((line) => line.text.trim() !== "");
  const inspect = nonBlank.length > 0 ? nonBlank : selected;
  const allKind = (kind: BlockKind) => inspect.length > 0 && inspect.every((line) => readBlockLine(line.text).kind === kind);
  setToolbarActive("bold", hasNode(head, ["StrongEmphasis"]));
  setToolbarActive("italic", hasNode(head, ["Emphasis"]));
  setToolbarActive("strike", hasNode(head, ["Strikethrough"]));
  setToolbarActive("code", hasNode(head, ["InlineCode"]));
  setToolbarActive("link", hasNode(head, ["Link"]));
  setToolbarActive("bullet", allKind("bullet"));
  setToolbarActive("ordered", allKind("ordered"));
  setToolbarActive("task", allKind("task"));
  setToolbarActive("quote", allKind("quote"));
  setToolbarActive("codeblock", hasNode(head, ["FencedCode", "CodeBlock"]));
}

function closeBlockMenu() {
  blockMenu?.remove();
  blockMenu = null;
}

function toggleBlockMenu() {
  if (blockMenu) {
    closeBlockMenu();
    return;
  }
  openBlockMenu();
}

function openBlockMenu() {
  if (!blockButton || !current || isReadOnly()) return;
  const head = view.state.selection.main.head;
  const info = readBlockLine(view.state.doc.lineAt(head).text);
  const menu = document.createElement("div");
  menu.className = "toolbar-menu";
  const items: Array<{ label: string; kind: BlockKind; level: number }> = [
    { label: "正文", kind: "paragraph", level: 0 },
    { label: "标题 1", kind: "heading", level: 1 },
    { label: "标题 2", kind: "heading", level: 2 },
    { label: "标题 3", kind: "heading", level: 3 },
    { label: "标题 4", kind: "heading", level: 4 },
    { label: "标题 5", kind: "heading", level: 5 },
    { label: "标题 6", kind: "heading", level: 6 },
  ];
  for (const item of items) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "toolbar-menu-item";
    row.textContent = item.label;
    if (
      (item.kind === "paragraph" && info.kind === "paragraph") ||
      (item.kind === "heading" && info.kind === "heading" && info.level === item.level)
    ) {
      row.classList.add("is-active");
    }
    row.addEventListener("mousedown", (event) => event.preventDefault());
    row.addEventListener("click", () => {
      closeBlockMenu();
      setBlockKind(item.kind, item.level);
      refreshToolbar();
    });
    menu.appendChild(row);
  }
  const rect = blockButton.getBoundingClientRect();
  menu.style.left = `${Math.min(rect.left, window.innerWidth - 172)}px`;
  menu.style.top = `${rect.bottom + 4}px`;
  document.body.appendChild(menu);
  blockMenu = menu;
}

buildToolbar();

// ---------------------------------------------------------------- title

function commitTitle() {
  if (!current || isReadOnly()) return;
  const next = els.title.textContent?.replace(/\n/g, " ").trim() ?? "";
  if (!next) {
    setTitle(previousTitle);
    return;
  }
  if (next === previousTitle) return;
  view.focus();
  void bridge
    .call<RenameResult>(`${SERVICE}.Rename`, docId, next)
    .then((result) => {
      if (!result) return;
      docId = result.id;
      if (current) {
        current.id = result.id;
        current.title = result.title;
      }
      previousTitle = result.title;
      els.title.textContent = result.title;
      setStatus("已保存", "saved");
      toast("已重命名");
    })
    .catch((err) => {
      console.warn(err);
      setTitle(previousTitle);
      toast("重命名失败");
    });
}

els.title.addEventListener("compositionstart", () => {
  titleComposing = true;
});
els.title.addEventListener("compositionend", () => {
  titleComposing = false;
  titleComposedAt = Date.now();
});
els.title.addEventListener("keydown", (event) => {
  // An input method commits its composition with Enter. Safari reports
  // that Enter as an ordinary one once the composition ended, so the
  // commit must not also leave the title for the body.
  if (event.isComposing || titleComposing || event.keyCode === 229) return;
  if (event.key === "Enter" && Date.now() - titleComposedAt < 80) {
    event.preventDefault();
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    els.title.blur();
    view.focus();
  } else if (event.key === "Escape") {
    event.preventDefault();
    setTitle(previousTitle);
    els.title.blur();
    view.focus();
  } else if (event.key === "ArrowDown") {
    event.preventDefault();
    view.focus();
  }
});
els.title.addEventListener("focus", () => syncFocus());
els.title.addEventListener("blur", () => {
  commitTitle();
  window.setTimeout(syncFocus, 0);
});
els.title.addEventListener("input", () => {
  els.title.classList.toggle("is-empty", (els.title.textContent ?? "").length === 0);
});
els.title.addEventListener("paste", (event) => {
  event.preventDefault();
  const text = event.clipboardData?.getData("text/plain") ?? "";
  document.execCommand("insertText", false, text.replace(/\n/g, " "));
});

// ---------------------------------------------------------------- outline

// outlineItems are the headings the outline was last built from.
let outlineItems: OutlineHeading[] = [];
let outlineActiveRaf = 0;

/** topLineAt is the document position at the top of the page's viewport.
 * What is drawn there is exact; a page whose lines are not laid out yet
 * (the window is hidden, or the page just jumped) falls back to the
 * heights the editor has, which are the measured ones above the page. */
function topLineAt(): number {
  const rect = els.scroller.getBoundingClientRect();
  const y = rect.top + 80;
  const at = view.posAtCoords({ x: rect.left + 40, y });
  if (at !== null) return at;
  let lowest = 0;
  for (const heading of outlineItems) {
    const pos = Math.min(heading.offset, view.state.doc.length);
    if (view.documentTop + view.lineBlockAt(pos).top > y) break;
    lowest = pos;
  }
  return lowest;
}

/** activeOutlineIndex is the heading the page has been scrolled to: the
 * last one that starts above the top of the page. */
function activeOutlineIndex(): number {
  return outlineIndexAt(outlineItems, topLineAt());
}

/** syncOutlineActive marks the heading the page has scrolled to and keeps
 * it in sight inside the outline, which scrolls on its own. */
function syncOutlineActive() {
  if (els.outline.hidden) return;
  const items = els.outlineList.children;
  if (items.length === 0) return;
  const active = activeOutlineIndex();
  for (let i = 0; i < items.length; i++) {
    items[i].classList.toggle("is-active", i === active);
  }
  const item = items[active];
  if (!(item instanceof HTMLElement)) return;
  const pad = 10;
  const top = item.offsetTop;
  const bottom = top + item.offsetHeight;
  if (top < els.outline.scrollTop + pad) {
    els.outline.scrollTop = top - pad;
  } else if (bottom > els.outline.scrollTop + els.outline.clientHeight - pad) {
    els.outline.scrollTop = bottom - els.outline.clientHeight + pad;
  }
}

/** queueOutlineActive syncs the outline once per frame while scrolling. */
function queueOutlineActive() {
  if (outlineActiveRaf) return;
  outlineActiveRaf = window.requestAnimationFrame(() => {
    outlineActiveRaf = 0;
    syncOutlineActive();
  });
}

function renderOutline() {
  if (!current) return;
  if (els.outline.hidden) return;
  const lines = currentMarkdown.split("\n");
  const fences = parseFences(lines);
  const headings = outlineHeadings(lines, fences);
  outlineItems = headings;
  els.outlineList.replaceChildren();
  if (headings.length === 0) {
    const empty = document.createElement("div");
    empty.className = "outline-empty";
    empty.textContent = "标题会显示在这里";
    els.outlineList.appendChild(empty);
    return;
  }
  for (const heading of headings) {
    const item = document.createElement("button");
    item.type = "button";
    item.className = `outline-item outline-level-${heading.level}`;
    item.textContent = heading.text;
    item.addEventListener("click", () => {
      const line = view.state.doc.line(Math.min(heading.line + 1, view.state.doc.lines));
      view.dispatch({ selection: { anchor: line.from } });
      revealAtTop(line.from);
      view.focus();
    });
    els.outlineList.appendChild(item);
  }
  syncOutlineActive();
}

function setOutlineOpen(open: boolean) {
  els.outline.hidden = !open;
  els.outlineResizer.hidden = !open;
  if (open) renderOutline();
}

els.outlineResizer.addEventListener("pointerdown", (event) => {
  if (event.button !== 0 || els.outline.hidden) return;
  event.preventDefault();
  outlineResizePointer = event.pointerId;
  outlineResizeStartX = event.clientX;
  outlineResizeStartWidth = els.outline.getBoundingClientRect().width;
  els.outlineResizer.setPointerCapture(event.pointerId);
  document.body.classList.add("is-resizing-outline");
});

els.outlineResizer.addEventListener("pointermove", (event) => {
  if (outlineResizePointer !== event.pointerId) return;
  event.preventDefault();
  applyOutlineWidth(outlineResizeStartWidth - (event.clientX - outlineResizeStartX));
});

function finishOutlineResize(event: PointerEvent) {
  if (outlineResizePointer !== event.pointerId) return;
  const pointerId = outlineResizePointer;
  outlineResizePointer = null;
  document.body.classList.remove("is-resizing-outline");
  if (els.outlineResizer.hasPointerCapture(pointerId)) {
    els.outlineResizer.releasePointerCapture(pointerId);
  }
  void bridge.call<void>(`${SERVICE}.SetOutlineWidth`, outlineWidth).catch((err) => {
    console.warn("outline width save failed", err);
  });
}

els.outlineResizer.addEventListener("pointerup", finishOutlineResize);
els.outlineResizer.addEventListener("pointercancel", finishOutlineResize);

// ---------------------------------------------------------------- slash menu

interface SlashItem {
  label: string;
  hint: string;
  run: () => void;
}

function slashCommands(): SlashItem[] {
  return [
    { label: "标题 1", hint: "一级标题", run: () => setHeading(1) },
    { label: "标题 2", hint: "二级标题", run: () => setHeading(2) },
    { label: "标题 3", hint: "三级标题", run: () => setHeading(3) },
    { label: "无序列表", hint: "圆点列表", run: () => toggleLinePrefix("- ") },
    { label: "有序列表", hint: "编号列表", run: () => toggleLinePrefix("1. ") },
    { label: "任务列表", hint: "可勾选的事项", run: () => toggleLinePrefix("- [ ] ") },
    { label: "引用", hint: "引用一段话", run: () => toggleLinePrefix("> ") },
    {
      label: "代码块",
      hint: "围栏代码块",
      run: insertCodeBlock,
    },
    {
      label: "表格",
      hint: "两列表格",
      run: insertTable,
    },
    {
      label: "Mermaid 图表",
      hint: "流程图、时序图",
      run: () => insertText("```mermaid\nflowchart LR\n    A[开始] --> B[结束]\n```", { block: true }),
    },
    {
      label: "图片",
      hint: "从文件插入图片",
      run: () => void pickImage(),
    },
    {
      label: "附件",
      hint: "从文件插入附件",
      run: () => void pickAttachment(),
    },
    { label: "分割线", hint: "水平分割线", run: () => insertText("---", { block: true }) },
  ];
}

function slashElement(): HTMLDivElement | null {
  return document.querySelector<HTMLDivElement>("#slash-menu");
}

function openSlash(start: number, query: string) {
  closeBlockMenu();
  slashStart = start;
  slashItems = slashCommands().filter((item) => {
    if (!query) return true;
    const q = query.toLowerCase();
    return item.label.toLowerCase().includes(q) || item.hint.toLowerCase().includes(q);
  });
  slashIndex = 0;
  slashOpen = true;
  const menu = slashElement() ?? document.createElement("div");
  menu.id = "slash-menu";
  menu.className = "slash-menu";
  menu.replaceChildren();
  if (slashItems.length === 0) {
    const empty = document.createElement("div");
    empty.className = "slash-empty";
    empty.textContent = "没有匹配的命令";
    menu.appendChild(empty);
  } else {
    slashItems.forEach((item, index) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "slash-item";
      if (index === slashIndex) row.classList.add("is-selected");
      const label = document.createElement("span");
      label.className = "slash-label";
      label.textContent = item.label;
      const hint = document.createElement("span");
      hint.className = "slash-hint";
      hint.textContent = item.hint;
      row.append(label, hint);
      row.addEventListener("mousedown", (e) => e.preventDefault());
      row.addEventListener("click", () => runSlash(index));
      menu.appendChild(row);
    });
  }
  if (!menu.isConnected) document.body.appendChild(menu);
  positionSlashMenu(menu, start);
}

function positionSlashMenu(menu: HTMLElement, pos: number) {
  const coords = view.coordsAtPos(pos);
  if (!coords) return;
  const scrollerRect = els.scroller.getBoundingClientRect();
  const left = coords.left;
  let top = coords.bottom + 4;
  if (top + 320 > scrollerRect.bottom) top = Math.max(scrollerRect.top + 8, coords.top - 320);
  menu.style.left = `${Math.min(left, window.innerWidth - 320)}px`;
  menu.style.top = `${top}px`;
}

function closeSlash() {
  slashOpen = false;
  slashElement()?.remove();
}

function runSlash(index: number) {
  const item = slashItems[index];
  closeSlash();
  if (!item) return;
  const { from } = view.state.selection.main;
  view.dispatch({
    changes: { from: slashStart, to: from, insert: "" },
    selection: { anchor: slashStart },
  });
  window.setTimeout(() => item.run(), 0);
}

function updateSlashMenu(update: { docChanged: boolean; selectionSet: boolean }) {
  if (isReadOnly()) return;
  if (!update.docChanged && !update.selectionSet) return;
  // A slash in a code block is source text, not a command.
  if (inFencedCode()) {
    if (slashOpen) closeSlash();
    return;
  }
  const { from } = view.state.selection.main;
  const before = view.state.sliceDoc(Math.max(0, from - 80), from);
  const match = /(^|\s)\/([^\s/]*)$/.exec(before);
  if (!match) {
    if (slashOpen) closeSlash();
    return;
  }
  const query = match[2] ?? "";
  const start = from - query.length - 1;
  openSlash(start, query);
}

window.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    if (slashOpen) {
      event.preventDefault();
      closeSlash();
    }
    if (blockMenu) {
      event.preventDefault();
      closeBlockMenu();
    }
  },
  true,
);

document.addEventListener(
  "mousedown",
  (event) => {
    const target = event.target as Element | null;
    if (slashOpen) {
      const menu = slashElement();
      if (menu && target && !menu.contains(target)) closeSlash();
    }
    if (blockMenu && target && !blockMenu.contains(target) && !target.closest("#toolbar-block")) {
      closeBlockMenu();
    }
  },
  true,
);

els.scroller.addEventListener(
  "scroll",
  () => {
    closeBlockMenu();
    queueScrollPosition();
    queueOutlineActive();
  },
  { passive: true },
);

view.dom.addEventListener("keydown", (event) => {
  if (!slashOpen || event.isComposing) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (slashItems.length === 0) return;
    const dir = event.key === "ArrowDown" ? 1 : -1;
    slashIndex = (slashIndex + dir + slashItems.length) % slashItems.length;
    const menu = slashElement();
    if (menu) {
      Array.from(menu.querySelectorAll(".slash-item")).forEach((node, i) => {
        node.classList.toggle("is-selected", i === slashIndex);
      });
      menu.querySelectorAll(".slash-item")[slashIndex]?.scrollIntoView({ block: "nearest" });
    }
  } else if (event.key === "Enter") {
    event.preventDefault();
    runSlash(slashIndex);
  } else if (event.key === "Escape") {
    event.preventDefault();
    closeSlash();
  }
});

// ---------------------------------------------------------------- files

async function pickImage() {
  if (isReadOnly()) return;
  try {
    const result = await bridge.call<AttachmentResult>(`${SERVICE}.PickImage`, docId);
    if (result?.text) insertText(result.text);
  } catch (err) {
    toast(`插入图片失败：${String(err)}`);
  }
}

async function pickAttachment() {
  if (isReadOnly()) return;
  try {
    const result = await bridge.call<AttachmentResult>(`${SERVICE}.PickAttachment`, docId);
    if (result?.text) insertText(result.text);
  } catch (err) {
    toast(`插入附件失败：${String(err)}`);
  }
}

// ---------------------------------------------------------------- commands

function handleCommand(payload: CommandPayload) {
  if (payload.command !== "slash") {
    closeSlash();
    closeBlockMenu();
  }
  switch (payload.command) {
    case "search":
      openSearchPanel(view);
      break;
    case "close-search":
      closeSearchPanel(view);
      break;
    case "slash":
      if (isReadOnly() || inFencedCode()) return;
      openSlash(view.state.selection.main.from, "");
      break;
    case "preview":
      setPreviewMode(Boolean(payload.open));
      break;
    case "outline":
      setOutlineOpen(Boolean(payload.open));
      break;
    case "focus":
      view.focus();
      break;
    case "image":
      void pickImage();
      break;
    case "attachment":
      void pickAttachment();
      break;
    case "save":
      syncChanged();
      break;
    case "paste":
      void pasteFromClipboard(false);
      break;
    case "paste-plain":
      void pasteFromClipboard(true);
      break;
  }
}

// ---------------------------------------------------------------- bridge

bridge.on(EVENT_OPEN, (payload) => {
  openDocument(payload as OpenPayload);
});
bridge.on(EVENT_STATUS, (payload) => {
  const status = payload as StatusPayload;
  if (!previewMode) setStatus(status.text, status.state);
  if (status.state === "saved") {
    dirty = false;
    window.clearTimeout(saveStateTimer);
  }
});
bridge.on(EVENT_SETTINGS, (payload) => {
  applySettings(payload as SettingsPayload);
});
bridge.on(EVENT_COMMAND, (payload) => {
  handleCommand(payload as CommandPayload);
});
bridge.on(EVENT_INSERT, (payload) => {
  const insert = payload as TextPayload;
  if (!insert.text) return;
  // The find bar and other page fields are inputs inside the web page, so
  // Edit > Paste arrives here too; fill the field with the plain text
  // instead of pasting Markdown into the note.
  const field = document.activeElement;
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    const text = insert.plain || insert.text;
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? start;
    field.setRangeText(text, start, end, "end");
    field.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  if (previewMode || isReadOnly()) return;
  insertText(insert.text);
});
bridge.on(EVENT_TITLE, (payload) => {
  const meta = payload as { id?: string; title: string };
  if (meta.id) {
    docId = meta.id;
    if (current) current.id = meta.id;
  }
  setTitle(meta.title);
});
bridge.on(EVENT_RELOAD, (payload) => {
  reloadDocument(payload as ReloadPayload);
});

window.addEventListener("pagehide", flushScrollPosition);
window.addEventListener("beforeunload", flushScrollPosition);

function timeNow(): string {
  return new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

void bridge.call<void>(`${SERVICE}.Ready`).catch((err) => {
  console.warn("editor ready failed", err);
});

// Expose the editor for screenshots, tests and the web dev server.
(window as unknown as { __swiftEditor: unknown }).__swiftEditor = {
  view,
  open: openDocument,
  getMarkdown: () => view.state.doc.toString(),
};

// ---------------------------------------------------------------- dev mock

function createMockBridge(): MyGoBridge {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const emit = (name: string, payload: unknown) => {
    for (const fn of listeners.get(name) ?? []) fn(payload);
  };
  let title = "Obsidian 风格编辑器";
  let id = "mock/preview.md";
  const sample = `# 编辑器预览

这是一段正文，包含 **加粗**、*斜体*、~~删除线~~、\`行内代码\` 和 [链接](https://example.com)。Obsidian 的正文使用系统字体，行距舒适。

## 二级标题

> 这是一段引用文字。引用左侧有一条竖线。

- 无序列表项一
- 无序列表项二
  - 嵌套列表
- [ ] 待办事项
- [x] 已完成事项

1. 有序列表一
2. 有序列表二

\`\`\`go
package main

import "fmt"

func main() {
	fmt.Println("Hello, Obsidian")
}
\`\`\`

\`\`\`mermaid
flowchart LR
    A[开始] --> B{判断}
    B -->|是| C[结束]
\`\`\`

| 名称 | 说明 |
| --- | --- |
| Swift | 本地优先 |
| Obsidian | 知识库 |

---
`;
  const saved = localStorage.getItem("swift-editor-mock");
  const initial = saved ?? sample;
  window.setTimeout(() => {
    emit(EVENT_OPEN, {
      id,
      title,
      content: initial,
      readOnly: false,
      previewMode: false,
      note: false,
      fontSize: 16,
      lineHeight: 1.75,
      readableLineWidth: false,
      indentMarks: true,
      tabSize: 2,
      outlineOpen: false,
      outlineWidth: 240,
      savedAt: "",
      scrollTop: 0,
    } satisfies OpenPayload);
  }, 0);
  return {
    call: async <T>(method: string, ...args: unknown[]): Promise<T> => {
      if (method === `${SERVICE}.Changed`) {
        localStorage.setItem("swift-editor-mock", String(args[1] ?? ""));
        window.setTimeout(() => emit(EVENT_STATUS, { state: "saved", text: `已保存 ${timeNow()}` }), 250);
        return undefined as T;
      }
      if (method === `${SERVICE}.Rename`) {
        title = String(args[1] ?? title);
        id = id.replace(/[^/]+\.md$/, `${title}.md`);
        return { id, title } as T;
      }
      if (method === `${SERVICE}.Ready`) return undefined as T;
      if (method === `${SERVICE}.CopyText`) {
        await navigator.clipboard.writeText(String(args[0] ?? ""));
        return undefined as T;
      }
      if (method === `${SERVICE}.ReadClipboard`) {
        return {
          html: args[0] === true ? "" : '<p><strong>来自网页的加粗</strong>和<a href="https://example.com">链接</a></p>',
          markdown: "",
          text: "来自网页的加粗和链接",
          done: false,
        } as T;
      }
      return undefined as T;
    },
    on: (name, listener) => {
      let set = listeners.get(name);
      if (!set) {
        set = new Set();
        listeners.set(name, set);
      }
      set.add(listener);
      return () => set?.delete(listener);
    },
    platform: "web",
  };
}
