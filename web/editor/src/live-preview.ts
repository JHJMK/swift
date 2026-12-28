import { Range, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import {
  Decoration,
  EditorView,
  type DecorationSet,
} from "@codemirror/view";
import {
  displayLang,
  imageSize,
  parseFences,
  parseTables,
  tableMarkdown,
  type Fence,
} from "./markdown";
import { cachedMermaidSvg } from "./mermaid";
import { renumberOrderedFrom } from "./lists";
import {
  codeSpanMarkup,
  findHTMLClose,
  htmlInlineStyle,
  parseHTMLTag,
  sanitizeHTML,
} from "./html";
import {
  bareUrlAt,
  delimiterRole,
  escapeMask,
  findEmphasisClose,
  findRun,
  findUnescaped,
  isEscapable,
} from "./inline";
import {
  CodeFlairWidget,
  HrWidget,
  HtmlBlockWidget,
  ImageWidget,
  LineBreakWidget,
  ListMarkerWidget,
  MermaidWidget,
  TableWidget,
  TaskWidget,
  type WidgetContext,
} from "./widgets";

const indentGradients = new Map<number, string>();

/** indentGradient draws exactly count dashes across a whole mark, one per
 * leading space, with no tiling left over at the end. */
function indentGradient(count: number): string {
  const cached = indentGradients.get(count);
  if (cached) return cached;
  const step = 100 / count;
  const parts: string[] = [];
  for (let i = 0; i < count; i++) {
    const start = i * step;
    const end = start + step * 0.45;
    parts.push(
      `var(--indent-dash) ${start}% ${end}%`,
      `transparent ${end}% ${(i + 1) * step}%`,
    );
  }
  const gradient = `linear-gradient(to right, ${parts.join(", ")})`;
  indentGradients.set(count, gradient);
  return gradient;
}

export interface LivePreviewOptions {
  docId: string;
  assetUrl(ref: string): string;
  copy(text: string): void;
  copyImage(src: string, ref: string): void;
  /** imageMenu opens the picture's own menu at a point of the page. */
  imageMenu(x: number, y: number, pos: number, src: string, ref: string): void;
  openLink(url: string): void;
  reveal(pos: number): void;
  preview(): boolean;
  /** editing is true only in the editable source view, not in preview or
   * a read-only page. */
  editing(): boolean;
  /** indentMarks draws a dash on each leading space outside code blocks,
   * as the settings say. */
  indentMarks(): boolean;
}

export const reloadMermaid = StateEffect.define<null>();
export const refreshPreview = StateEffect.define<null>();
/** holdPreview freezes source/rendered line changes while a pointer drag is
 * in progress, so rows do not move under the pointer. */
export const holdPreview = StateEffect.define<boolean>();

interface PreviewValue {
  decorations: DecorationSet;
  atomic: DecorationSet;
  /** activeLineKey: the lines whose source is shown because the caret is
   * in them. A selection change that leaves it the same needs no rebuild. */
  active: string;
  held: boolean;
  /** pending records an effect that arrived while held, to apply on release. */
  pending: boolean;
}

let viewRef: EditorView | null = null;

/** activeLineKey names the lines a selection shows as source instead of
 * as their rendering. */
function activeLineKey(state: EditorState): string {
  const lines = new Set<number>();
  for (const range of state.selection.ranges) {
    const from = state.doc.lineAt(range.from).number - 1;
    const to = state.doc.lineAt(range.to).number - 1;
    for (let n = from; n <= to; n++) lines.add(n);
  }
  return [...lines].sort((a, b) => a - b).join(",");
}

// Sanitizing a block parses it as DOM, which is too costly to repeat on
// every caret move; the same source with the same document resolves to
// the same HTML. The cache is small because HTML blocks are rare.
const htmlBlockCache = new Map<string, string>();

function sanitizedBlockHTML(raw: string, docId: string, resolve: (ref: string) => string): string {
  const key = `${docId}\u0000${raw}`;
  const hit = htmlBlockCache.get(key);
  if (hit !== undefined) return hit;
  const html = sanitizeHTML(raw, resolve);
  if (htmlBlockCache.size >= 64) htmlBlockCache.clear();
  htmlBlockCache.set(key, html);
  return html;
}

/** attachView gives the widgets of the decorations a view to dispatch on. */
export function attachView(view: EditorView) {
  viewRef = view;
}

// Replaced (not display:none) so every position keeps real screen
// coordinates; without them drawSelection paints giant stray rectangles
// when a drag momentarily ends inside a hidden marker.
const hiddenMark = Decoration.replace({});

// Most lines hold no inline markup at all. The scanner walks a character
// at a time, so a quick check for a character that can start a span is
// much cheaper than the walk. It names everything inline() looks at:
// escapes, code, links, HTML, emphasis, highlight and bare URLs.
const inlineTrigger = /[\\`*\[<]|~~|==|https?:\/\//i;

function lineActive(active: Set<number>, n: number): boolean {
  return active.has(n);
}

function inlineAssetUrl(url: string): string {
  const trimmed = url.trim().replace(/^<|>$/g, "");
  if (/^(https?:|data:|blob:|swiftassets:|file:)/i.test(trimmed)) return trimmed;
  return "";
}

/** isImageRef reports whether a wiki embed names a picture. */
function isImageRef(ref: string): boolean {
  const clean = ref.split("|")[0].split("#")[0].trim().toLowerCase();
  return /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/.test(clean);
}

/** build makes the decorations of a document in one pass. */
function build(
  state: EditorState,
  options: LivePreviewOptions,
): PreviewValue {
  const doc = state.doc;
  const lines: string[] = [];
  for (let i = 1; i <= doc.lines; i++) lines.push(doc.line(i).text);
  const fences = parseFences(lines);
  const tables = parseTables(lines, fences);

  const active = new Set<number>();
  if (!options.preview()) {
    for (const range of state.selection.ranges) {
      const from = doc.lineAt(range.from).number - 1;
      const to = doc.lineAt(range.to).number - 1;
      for (let n = from; n <= to; n++) active.add(n);
    }
  }
  const activeKey = options.preview() ? "" : activeLineKey(state);

  const decos: Range<Decoration>[] = [];
  const atomicRanges: Range<Decoration>[] = [];
  const ctx: WidgetContext = {
    docId: options.docId,
    assetUrl: options.assetUrl,
    copy: options.copy,
    copyImage: options.copyImage,
    imageMenu: options.imageMenu,
    remeasure() {
      viewRef?.requestMeasure();
    },
    openLink: options.openLink,
    toggleTask(pos) {
      if (options.preview()) return;
      const view = viewRef;
      if (!view) return;
      const current = view.state.doc.sliceString(pos, pos + 1);
      const checked = current.toLowerCase() === "x";
      view.dispatch({
        changes: { from: pos, to: pos + 1, insert: checked ? " " : "x" },
      });
    },
    renumberList(pos, start) {
      if (options.preview()) return;
      const view = viewRef;
      if (!view) return;
      const doc = view.state.doc;
      const first = doc.lineAt(pos).number;
      const lines: string[] = [];
      for (let i = first; i <= doc.lines; i++) lines.push(doc.line(i).text);
      const next = renumberOrderedFrom(lines, 0, start);
      const changes: { from: number; to: number; insert: string }[] = [];
      for (let i = 0; i < next.length; i++) {
        if (next[i] === lines[i]) continue;
        const line = doc.line(first + i);
        changes.push({ from: line.from, to: line.to, insert: next[i] });
      }
      if (changes.length > 0) view.dispatch({ changes });
      view.focus();
    },
    enter(pos) {
      const view = viewRef;
      if (!view) return;
      view.dispatch({ selection: { anchor: pos } });
      options.reveal(pos);
      view.focus();
    },
    focusEditor() {
      viewRef?.focus();
    },
    commitTable(pos, table) {
      if (options.preview()) return;
      const view = viewRef;
      if (!view) return;
      const doc = view.state.doc;
      const first = doc.lineAt(pos);
      const last = doc.line(Math.min(first.number + (table.toLine - table.fromLine), doc.lines));
      const indent = /^[ \t]*/.exec(first.text)?.[0] ?? "";
      const text = tableMarkdown(table, indent);
      if (doc.sliceString(first.from, last.to) === text) return;
      view.dispatch({ changes: { from: first.from, to: last.to, insert: text } });
    },
    deleteTable(pos, table) {
      if (options.preview()) return;
      const view = viewRef;
      if (!view) return;
      const doc = view.state.doc;
      const first = doc.lineAt(pos);
      const last = doc.line(Math.min(first.number + (table.toLine - table.fromLine), doc.lines));
      let to = last.to;
      // Take the line break (and a blank line after it) with the block,
      // so the lines around do not end up with an extra gap.
      if (doc.sliceString(to, to + 1) === "\n") to += 1;
      if (doc.sliceString(to, to + 1) === "\n") to += 1;
      view.dispatch({ changes: { from: first.from, to, insert: "" } });
    },
  };

  const addLine = (line: number, cls: string, attributes?: Record<string, string>) => {
    const l = doc.line(line + 1);
    decos.push(
      Decoration.line({ class: cls, attributes }).range(l.from),
    );
  };
  const hide = (from: number, to: number, list: Range<Decoration>[] = atomicRanges) => {
    if (to <= from) return;
    decos.push(hiddenMark.range(from, to));
    list.push(Decoration.mark({}).range(from, to));
  };
  const style = (from: number, to: number, cls: string, attrs?: Record<string, string>) => {
    if (to <= from) return;
    decos.push(
      Decoration.mark({ class: cls, attributes: attrs }).range(from, to),
    );
  };

  /** inline decorates emphasis, code, links and images within one line. */
  const inline = (
    base: number,
    text: string,
    isActive: boolean,
    fromOffset = 0,
    toOffset = text.length,
    escaped = escapeMask(text),
  ) => {
    if (!inlineTrigger.test(text)) return;
    let i = fromOffset;
    const n = toOffset;
    const lower = text.toLowerCase();
    const findClose = (start: number, mark: string, run: number) =>
      findEmphasisClose(text, mark, start, n, run, escaped);
    while (i < n) {
      const ch = text[i];
      if (ch === "\\" && i + 1 < n && isEscapable(text[i + 1])) {
        // The backslash only marks the escape, so the line reads without
        // it; the character it protects stays literal text.
        if (!isActive) hide(base + i, base + i + 1);
        else style(base + i, base + i + 1, "swift-formatting");
        i += 2;
        continue;
      }
      if (ch === "`") {
        // A code span closes on a run of backticks as long as its own,
        // so ``a ` b`` keeps the single backtick inside.
        let run = 1;
        while (i + run < n && text[i + run] === "`") run++;
        const end = findRun(text, "`", i + run, n, run);
        if (end >= 0) {
          if (!isActive) {
            hide(base + i, base + i + run);
            hide(base + end, base + end + run);
          } else {
            style(base + i, base + i + run, "swift-formatting");
            style(base + end, base + end + run, "swift-formatting");
          }
          style(base + i + run, base + end, "swift-inline-code");
          // Yuque exports inline code wrapped in `<font style=…>`, and a
          // bold one in `**…**`, inside the backticks. Both are styling
          // rather than code, so a line being read shows the text alone,
          // as Yuque does; the source stays whole while the caret is in it.
          if (!isActive) {
            const markup = codeSpanMarkup(text.slice(i + run, end));
            if (markup) {
              for (const [from, to] of markup.hidden) {
                hide(base + i + run + from, base + i + run + to);
              }
              if (markup.bold) {
                style(base + i + run + markup.bold[0], base + i + run + markup.bold[1], "swift-strong");
              }
            }
          }
          i = end + run;
          continue;
        }
        i += run;
        continue;
      }
      const bareUrl = bareUrlAt(text, i);
      if (bareUrl) {
        style(base + i, base + i + bareUrl.length, "swift-link", {
          "data-href": bareUrl,
          title: bareUrl,
        });
        i += bareUrl.length;
        continue;
      }
      if (ch === "!" && text[i + 1] === "[" && text[i + 2] === "[") {
        const end = text.indexOf("]]", i + 3);
        if (end > 0) {
          const inner = text.slice(i + 3, end);
          const target = inner.split("|")[0].trim();
          const alias = inner.split("|")[1]?.trim() ?? "";
          if (isImageRef(target)) {
            const resolved = inlineAssetUrl(target) || options.assetUrl(target);
            const size = imageSize(alias);
            decos.push(
              Decoration.replace({
                widget: new ImageWidget(resolved, size.alt || target, base + i, false, target, ctx, "", size.width),
              }).range(base + i, base + end + 2),
            );
            atomicRanges.push(Decoration.mark({}).range(base + i, base + end + 2));
            i = end + 2;
            continue;
          }
          // An embedded note has no inline preview here; show its title
          // as a link so the source stays out of the way.
          if (!isActive) {
            hide(base + i, base + i + 3);
            hide(base + end, base + end + 2);
          } else {
            style(base + i, base + i + 3, "swift-formatting");
            style(base + end, base + end + 2, "swift-formatting");
          }
          style(base + i + 3, base + end, "swift-link", {
            "data-href": target,
            title: `嵌入：${target}`,
          });
          i = end + 2;
          continue;
        }
      }
      if (ch === "!" && text[i + 1] === "[") {
        const close = text.indexOf("](", i + 2);
        if (close > 0) {
          const end = text.indexOf(")", close + 2);
          if (end > 0) {
            const parts = text.slice(i + 2, close).split("|");
            const size = imageSize(parts[1] ?? "");
            const url = text.slice(close + 2, end);
            const resolved = inlineAssetUrl(url) || options.assetUrl(url);
            if (resolved) {
              decos.push(
                Decoration.replace({
                  widget: new ImageWidget(resolved, parts[0].trim(), base + i, false, url.trim().replace(/^<|>$/g, ""), ctx, "", size.width),
                }).range(base + i, base + end + 1),
              );
              if (end + 1 > i) {
                atomicRanges.push(Decoration.mark({}).range(base + i, base + end + 1));
              }
              i = end + 1;
              continue;
            }
          }
        }
      }
      if (ch === "<") {
        const lineBreak = /^<br\b[^>]*\/?>/i.exec(text.slice(i));
        if (lineBreak) {
          if (!isActive) {
            decos.push(
              Decoration.replace({
                widget: new LineBreakWidget(),
              }).range(base + i, base + i + lineBreak[0].length),
            );
          } else {
            style(base + i, base + i + lineBreak[0].length, "swift-formatting");
          }
          i += lineBreak[0].length;
          continue;
        }
        const tag = /^<(strong|b|em|i|del|s|strike|u|ins)>/i.exec(text.slice(i));
        if (tag) {
          const name = tag[1].toLowerCase();
          const closeTag = `</${name}>`;
          const closeAt = lower.indexOf(closeTag, i + tag[0].length);
          if (closeAt >= i + tag[0].length) {
            if (!isActive) {
              hide(base + i, base + i + tag[0].length);
              hide(base + closeAt, base + closeAt + closeTag.length);
            } else {
              style(base + i, base + i + tag[0].length, "swift-formatting");
              style(base + closeAt, base + closeAt + closeTag.length, "swift-formatting");
            }
            const cls =
              name === "strong" || name === "b" ? "swift-strong" :
              name === "em" || name === "i" ? "swift-em" :
              name === "del" || name === "s" || name === "strike" ? "swift-strike" :
              "swift-underline";
            style(base + i + tag[0].length, base + closeAt, cls);
            inline(base, text, isActive, i + tag[0].length, closeAt);
            i = closeAt + closeTag.length;
            continue;
          }
        }
        const end = text.indexOf(">", i + 1);
        if (end > i) {
          const url = text.slice(i + 1, end);
          if (/^(https?:\/\/|mailto:)/i.test(url)) {
            if (!isActive) {
              hide(base + i, base + i + 1);
              hide(base + end, base + end + 1);
            } else {
              style(base + i, base + i + 1, "swift-formatting");
              style(base + end, base + end + 1, "swift-formatting");
            }
            style(base + i + 1, base + end, "swift-link", {
              "data-href": url,
              title: url,
            });
            i = end + 1;
            continue;
          }
        }
      }
      const htmlTag = parseHTMLTag(text, i);
      const htmlStyle = htmlTag ? htmlInlineStyle(htmlTag) : null;
      if (htmlTag && htmlStyle) {
        const markup = (from: number, to: number) => {
          if (from >= to) return;
          if (!isActive) hide(base + from, base + to);
          else style(base + from, base + to, "swift-formatting");
        };
        if (htmlStyle.void) {
          if (htmlStyle.image) {
            const image = htmlStyle.image;
            const src = inlineAssetUrl(image.src) || options.assetUrl(image.src);
            if (src) {
              decos.push(
                Decoration.replace({
                  widget: new ImageWidget(src, image.alt, base + i, false, image.ref, ctx),
                }).range(base + i, base + htmlTag.end),
              );
              atomicRanges.push(Decoration.mark({}).range(base + i, base + htmlTag.end));
            } else {
              markup(i, htmlTag.end);
            }
          } else {
            markup(i, htmlTag.end);
          }
          i = htmlTag.end;
          continue;
        }
        const close = findHTMLClose(text, htmlTag.name, htmlTag.end, n);
        if (close) {
          markup(i, htmlTag.end);
          markup(close.start, close.end);
          const attributes = { ...htmlStyle.attributes };
          if (htmlStyle.link) {
            attributes["data-href"] = htmlStyle.link;
            if (!attributes.title) attributes.title = htmlStyle.link;
          }
          style(
            base + htmlTag.end,
            base + close.start,
            [...htmlStyle.classes, htmlStyle.link ? "swift-link" : ""].filter(Boolean).join(" "),
            attributes,
          );
          inline(base, text, isActive, htmlTag.end, close.start);
          i = close.end;
          continue;
        }
      }
      if (ch === "[" && text[i + 1] === "[") {
        const end = text.indexOf("]]", i + 2);
        if (end > 0) {
          const inner = text.slice(i + 2, end);
          const [target, alias] = inner.split("|");
          const title = (alias ?? target).trim();
          const href = target.trim();
          if (!isActive) {
            hide(base + i, base + i + 2);
            hide(base + end, base + end + 2);
          } else {
            style(base + i, base + i + 2, "swift-formatting");
            style(base + end, base + end + 2, "swift-formatting");
          }
          style(base + i + 2, base + end, "swift-link", {
            "data-href": href,
            title: href,
          });
          if (!title) {
            // keep the raw text of an empty link visible
          }
          i = end + 2;
          continue;
        }
      }
      if (ch === "[") {
        const close = text.indexOf("](", i + 1);
        if (close > 0) {
          const end = text.indexOf(")", close + 2);
          if (end > 0) {
            const url = text.slice(close + 2, end);
            if (!isActive) {
              hide(base + i, base + i + 1);
              hide(base + close, base + end + 1);
            } else {
              style(base + i, base + i + 1, "swift-formatting");
              style(base + close, base + close + 2, "swift-formatting");
              style(base + close + 2, base + end, "swift-url");
              style(base + end, base + end + 1, "swift-formatting");
            }
            style(base + i + 1, base + close, "swift-link", {
              "data-href": url,
              title: url,
            });
            i = end + 1;
            continue;
          }
        }
      }
      if (text.startsWith("***", i) &&
          !escaped[i] && !escaped[i + 1] && !escaped[i + 2] &&
          delimiterRole(text, i).open) {
        const mark = text[i];
        const end = findClose(i + 3, mark, 3);
        if (end > i + 3) {
          if (!isActive) {
            hide(base + i, base + i + 3);
            hide(base + end, base + end + 3);
          } else {
            style(base + i, base + i + 3, "swift-formatting");
            style(base + end, base + end + 3, "swift-formatting");
          }
          style(base + i + 3, base + end, "swift-strong swift-em");
          inline(base, text, isActive, i + 3, end, escaped);
          i = end + 3;
          continue;
        }
      }
      if (text.startsWith("**", i) && !escaped[i] && !escaped[i + 1]) {
        const mark = text[i];
        const end = delimiterRole(text, i).open ? findClose(i + 2, mark, 2) : -1;
        if (end > i + 2) {
          if (!isActive) {
            hide(base + i, base + i + 2);
            hide(base + end, base + end + 2);
          } else {
            style(base + i, base + i + 2, "swift-formatting");
            style(base + end, base + end + 2, "swift-formatting");
          }
          style(base + i + 2, base + end, "swift-strong");
          inline(base, text, isActive, i + 2, end, escaped);
          i = end + 2;
          continue;
        }
      }
      if (text.startsWith("~~", i) && !escaped[i] && !escaped[i + 1]) {
        const end = findUnescaped(text, "~", i + 2, n, 2, escaped);
        if (end > i + 2) {
          if (!isActive) {
            hide(base + i, base + i + 2);
            hide(base + end, base + end + 2);
          } else {
            style(base + i, base + i + 2, "swift-formatting");
            style(base + end, base + end + 2, "swift-formatting");
          }
          style(base + i + 2, base + end, "swift-strike");
          inline(base, text, isActive, i + 2, end, escaped);
          i = end + 2;
          continue;
        }
      }
      if (text.startsWith("==", i) && !escaped[i] && !escaped[i + 1]) {
        const end = findUnescaped(text, "=", i + 2, n, 2, escaped);
        if (end > i + 2) {
          if (!isActive) {
            hide(base + i, base + i + 2);
            hide(base + end, base + end + 2);
          } else {
            style(base + i, base + i + 2, "swift-formatting");
            style(base + end, base + end + 2, "swift-formatting");
          }
          style(base + i + 2, base + end, "swift-highlight");
          inline(base, text, isActive, i + 2, end, escaped);
          i = end + 2;
          continue;
        }
      }
      if (ch === "*" && !escaped[i] && delimiterRole(text, i).open) {
        const end = findClose(i + 1, ch, 1);
        if (end > i + 1) {
          if (!isActive) {
            hide(base + i, base + i + 1);
            hide(base + end, base + end + 1);
          } else {
            style(base + i, base + i + 1, "swift-formatting");
            style(base + end, base + end + 1, "swift-formatting");
          }
          style(base + i + 1, base + end, "swift-em");
          inline(base, text, isActive, i + 1, end, escaped);
          i = end + 1;
          continue;
        }
      }
      i++;
    }
  };

  const covered = new Set<number>();
  const fenceByLine = new Map<number, { fence: Fence; role: "open" | "code" | "close" }>();
  for (const fence of fences) {
    for (let n = fence.openLine; n <= (fence.closeLine === -1 ? lines.length - 1 : fence.closeLine); n++) {
      const role = n === fence.openLine ? "open" : n === fence.closeLine ? "close" : "code";
      fenceByLine.set(n, { fence, role });
    }
  }
  const showIndent = options.editing() && options.indentMarks();

  // Rendered embeds replace their whole block while the cursor is outside.
  for (const fence of fences) {
    if (fence.lang !== "mermaid") continue;
    let touched = false;
    for (let n = fence.openLine; n <= (fence.closeLine === -1 ? lines.length - 1 : fence.closeLine); n++) {
      if (active.has(n)) touched = true;
    }
    if (touched) continue;
    const svg = cachedMermaidSvg(fence.code);
    if (svg) {
      const from = doc.line(fence.openLine + 1).from;
      const last = doc.line(fence.closeLine === -1 ? lines.length : fence.closeLine + 1);
      decos.push(
        Decoration.replace({
          widget: new MermaidWidget(svg, fence.code, from, ctx),
          block: true,
        }).range(from, last.to),
      );
      for (let n = fence.openLine; n <= (fence.closeLine === -1 ? lines.length - 1 : fence.closeLine); n++) {
        covered.add(n);
      }
    }
  }
  // Tables are always rendered: their cells edit the Markdown in place,
  // so the pipe source never needs to be shown. The range is atomic, which
  // keeps the caret from wandering into the hidden source.
  for (const table of tables) {
    const from = doc.line(table.fromLine + 1).from;
    const to = doc.line(table.toLine + 1).to;
    decos.push(
      Decoration.replace({
        widget: new TableWidget(table, from, ctx, options.editing()),
        block: true,
      }).range(from, to),
    );
    atomicRanges.push(Decoration.mark({}).range(from, to));
    for (let n = table.fromLine; n <= table.toLine; n++) covered.add(n);
  }

  // Block HTML renders as a sanitized widget while the cursor is outside
  // its lines. Inside the block every line stays source, not a mix of
  // rendered inline tags and raw markup.
  const htmlSourceLines = new Set<number>();
  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== "HTMLBlock" || node.to <= node.from) return;
      const lineFrom = doc.lineAt(node.from).number - 1;
      const lineTo = doc.lineAt(Math.max(node.from, node.to - 1)).number - 1;
      for (let n = lineFrom; n <= lineTo; n++) {
        if (active.has(n) || covered.has(n)) {
          if (active.has(n) && !covered.has(n)) {
            for (let k = lineFrom; k <= lineTo; k++) htmlSourceLines.add(k);
          }
          return;
        }
      }
      const raw = doc.sliceString(node.from, node.to);
      const html = sanitizedBlockHTML(
        raw,
        options.docId,
        (ref) => inlineAssetUrl(ref) || options.assetUrl(ref),
      );
      if (!html) return;
      decos.push(
        Decoration.replace({
          widget: new HtmlBlockWidget(html, node.from, ctx),
          block: true,
        }).range(node.from, node.to),
      );
      for (let n = lineFrom; n <= lineTo; n++) covered.add(n);
    },
  });

  for (let n = 0; n < lines.length; n++) {
    if (covered.has(n)) continue;
    if (htmlSourceLines.has(n)) {
      addLine(n, "swift-html-source");
      continue;
    }
    const line = doc.line(n + 1);
    const text = line.text;
    const isActive = lineActive(active, n);
    const fenceInfo = fenceByLine.get(n);
    // A faint dash in each leading space makes indentation visible without
    // changing the text or its layout. Code blocks keep their own
    // indentation, as written, so their lines and rendered blocks are not
    // marked.
    if (showIndent && !fenceInfo) {
      const spaces = /^ +/.exec(text);
      if (spaces) {
        decos.push(
          Decoration.mark({
            class: "swift-indent-dash",
            attributes: { style: `--indent-marks: ${indentGradient(spaces[0].length)}` },
          }).range(line.from, line.from + spaces[0].length),
        );
      }
    }
    if (fenceInfo) {
      const { fence, role } = fenceInfo;
      const activeBlock = active.has(fence.openLine) ||
        active.has(fence.closeLine) ||
        Array.from(active).some((a) => a >= fence.openLine && a <= (fence.closeLine === -1 ? lines.length : fence.closeLine));
      if (role === "open" || role === "close") {
        if (!activeBlock) {
          addLine(n, role === "open" ? "swift-fence-spacer swift-fence-top" : "swift-fence-spacer swift-fence-bottom");
          continue;
        }
        addLine(n, role === "open" ? "swift-fence-line swift-fence-active swift-fence-opening" : "swift-fence-line swift-fence-active");
        const re = /^(\s{0,3}[`~]{3,})(.*)$/.exec(text);
        if (re) {
          style(line.from, line.from + re[1].length, "swift-formatting");
          const info = re[2];
          if (info.trim()) style(line.from + re[1].length, line.to, "swift-fence-info");
        }
        continue;
      }
      // code line
      const first = fence.firstLine;
      const last = fence.lastLine;
      const cls = ["swift-codeblock-line", "swift-code-line"];
      if (n === first) cls.push("swift-codeblock-first");
      if (n === last) cls.push("swift-codeblock-last");
      addLine(n, cls.join(" "));
      style(line.from, line.to, "swift-code-text");
      // The flair is positioned at the end of the first code line. On an
      // empty line being edited, that is also the caret's anchor, and the
      // absolutely positioned flair drags the caret to the far right.
      // Show it once the line has text, or while the caret is elsewhere.
      if (n === first && (line.length > 0 || !isActive)) {
        decos.push(
          Decoration.widget({
            widget: new CodeFlairWidget(displayLang(fence.lang) || fence.lang, fence.title, fence.code, ctx),
            side: 1,
          }).range(line.to),
        );
      }
      continue;
    }

    if (text.trim() === "") {
      addLine(n, isActive ? "swift-blank-line swift-active-line" : "swift-blank-line");
      continue;
    }

    // A line that is only an image becomes a block image, keeping the
    // indentation typed before it.
    const imageOnly = /^(\s*)!\[([^\]]*)\]\(([^)]+)\)\s*$/.exec(text);
    if (imageOnly && !isActive) {
      const indent = imageOnly[1];
      const url = imageOnly[3].trim();
      const resolved = inlineAssetUrl(url) || options.assetUrl(url);
      const parts = imageOnly[2].split("|");
      const size = imageSize(parts[1] ?? "");
      if (resolved) {
        decos.push(
          Decoration.replace({
            widget: new ImageWidget(resolved, parts[0].trim(), line.from, true, url, ctx, indent, size.width),
            block: true,
          }).range(line.from, line.to),
        );
        continue;
      }
    }
    const wikiImageOnly = /^(\s*)!\[\[([^\]]+)\]\]\s*$/.exec(text);
    if (wikiImageOnly && !isActive) {
      const indent = wikiImageOnly[1];
      const inner = wikiImageOnly[2];
      const target = inner.split("|")[0].trim();
      const alias = inner.split("|")[1]?.trim() ?? "";
      if (isImageRef(target)) {
        const resolved = inlineAssetUrl(target) || options.assetUrl(target);
        const size = imageSize(alias);
        decos.push(
          Decoration.replace({
            widget: new ImageWidget(resolved, size.alt || target, line.from, true, target, ctx, indent, size.width),
            block: true,
          }).range(line.from, line.to),
        );
        continue;
      }
    }

    const hr = /^\s{0,3}((\*\s*){3,}|(-\s*){3,}|(_\s*){3,})\s*$/.exec(text);
    if (hr && !isActive) {
      decos.push(
        Decoration.replace({
          widget: new HrWidget(line.from, ctx),
          block: true,
        }).range(line.from, line.to),
      );
      continue;
    }
    if (hr) {
      addLine(n, "swift-hr-source");
      style(line.from, line.to, "swift-formatting");
      continue;
    }

    const heading = /^(#{1,6})(\s+)(.*)$/.exec(text);
    if (heading) {
      const level = heading[1].length;
      // A heading followed directly by text needs the breathing room a
      // blank line would otherwise give it.
      const followed = n + 1 < lines.length && lines[n + 1].trim() !== "";
      addLine(n, `swift-heading swift-h${level}${followed ? " swift-heading-follow" : ""}${isActive ? " swift-active-line" : ""}`);
      if (isActive) {
        style(line.from, line.from + heading[1].length, "swift-formatting");
        style(line.from + heading[1].length, line.from + heading[1].length + heading[2].length, "swift-formatting");
      } else {
        hide(line.from, line.from + heading[1].length + heading[2].length);
      }
      inline(line.from, text, isActive, heading[1].length + heading[2].length);
      continue;
    }

    const task = /^(\s*)([-*+])(\s+)\[([ xX])\](\s+)(.*)$/.exec(text);
    if (task) {
      const indent = task[1].length;
      const markerStart = indent;
      const contentStart = indent + 1 + task[3].length + 3 + task[5].length;
      addLine(n, `swift-list-line swift-task-line${isActive ? " swift-active-line" : ""}`);
      const boxPos = line.from + indent + 1 + task[3].length + 1;
      const checkbox = new TaskWidget(task[4].toLowerCase() === "x", boxPos, ctx);
      const from = line.from + markerStart;
      const to = line.from + contentStart;
      decos.push(Decoration.replace({ widget: checkbox }).range(from, to));
      atomicRanges.push(Decoration.mark({}).range(from, to));
      inline(line.from, text, isActive, contentStart);
      continue;
    }

    const list = /^(\s*)([-*+]|(?:\d{1,9}|[a-z])[.)])(\s+)(.*)$/.exec(text);
    if (list) {
      const indent = list[1].length;
      const numbered = !/^[-*+]$/.test(list[2]);
      const contentStart = indent + list[2].length + list[3].length;
      const depth = Math.min(8, Math.floor(indent / 2));
      addLine(n, `swift-list-line swift-list-depth-${depth}${isActive ? " swift-active-line" : ""}`);
      const marker = numbered
        ? new ListMarkerWidget("number", list[2], depth, line.from, ctx)
        : new ListMarkerWidget("bullet", "", depth, line.from, ctx);
      const from = line.from + indent;
      const to = line.from + contentStart;
      decos.push(Decoration.replace({ widget: marker }).range(from, to));
      atomicRanges.push(Decoration.mark({}).range(from, to));
      inline(line.from, text, isActive, contentStart);
      continue;
    }

    const quote = /^(\s{0,3}>\s?)(.*)$/.exec(text);
    if (quote) {
      addLine(n, `swift-blockquote${isActive ? " swift-active-line" : ""}`);
      if (isActive) {
        style(line.from, line.from + quote[1].length, "swift-formatting");
      } else {
        hide(line.from, line.from + quote[1].length);
      }
      inline(line.from, text, isActive, quote[1].length);
      continue;
    }

    const prevBlank = n > 0 && lines[n - 1].trim() === "";
    addLine(n, `swift-paragraph${prevBlank && n > 0 ? " swift-block-start" : ""}${isActive ? " swift-active-line" : ""}`);
    inline(line.from, text, isActive);
  }

  const decorations = Decoration.set(decos, true);
  const atomic = Decoration.set(atomicRanges, true);
  return { decorations, atomic, active: activeKey, held: false, pending: false };
}

/** livePreview is the Obsidian-style live preview of a Markdown document. */
export function livePreview(options: LivePreviewOptions): Extension {
  const field = StateField.define<PreviewValue>({
    create(state) {
      return build(state, options);
    },
    update(value, tr) {
      const hold = tr.effects.find((effect) => effect.is(holdPreview));
      const held = hold ? hold.value : value.held;
      const refresh = tr.effects.some(
        (effect) => effect.is(reloadMermaid) || effect.is(refreshPreview),
      );
      if (tr.docChanged) return { ...build(tr.state, options), held };
      if (refresh) {
        // A diagram finishing its render mid-drag must not change row
        // heights under the pointer. Remember it and rebuild on release.
        if (held) return { ...value, held, pending: true };
        return build(tr.state, options);
      }
      if (hold) {
        if (hold.value) {
          return value.held ? value : { ...value, held: true };
        }
        if (!value.held) return value;
        const changed = !options.preview() && activeLineKey(tr.state) !== value.active;
        return changed || value.pending
          ? build(tr.state, options)
          : { ...value, held: false };
      }
      if (tr.selection) {
        if (value.held) return value;
        // Moving the caret inside the same line (or selecting within the
        // same lines) does not change which lines show their source. The
        // decorations built for the whole document would be identical, so
        // keep them: a rebuild costs a pass over every line.
        return options.preview() || activeLineKey(tr.state) === value.active
          ? value
          : build(tr.state, options);
      }
      return value;
    },
    provide(f) {
      return [
        EditorView.decorations.from(f, (value) => value.decorations),
        EditorView.atomicRanges.of((view) => view.state.field(f).atomic),
      ];
    },
  });
  return field;
}
