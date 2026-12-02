/** Parser and sanitizer for the HTML allowed in a note. Markdown stays
 * the main language; this only covers the inline and block tags a person
 * is likely to write by hand. Nothing here executes scripts: inline tags
 * become decorations, and block HTML is reduced to a whitelist before it
 * reaches the widget's DOM. */

export interface ParsedHTMLTag {
  name: string;
  attrs: Record<string, string>;
  selfClosing: boolean;
  /** Text offset just after the closing ">". */
  end: number;
}

const VOID_TAGS = new Set(["br", "hr", "img", "wbr"]);

/** parseHTMLTag reads one opening tag at index, or returns null. */
export function parseHTMLTag(text: string, index: number): ParsedHTMLTag | null {
  if (text[index] !== "<") return null;
  let i = index + 1;
  if (!/[A-Za-z]/.test(text[i] ?? "")) return null;
  const nameStart = i;
  while (i < text.length && /[A-Za-z0-9:-]/.test(text[i])) i++;
  const name = text.slice(nameStart, i).toLowerCase();
  const attrsStart = i;
  let quote = "";
  for (; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "<") return null;
    if (ch !== ">") continue;
    let raw = text.slice(attrsStart, i);
    const selfClosing = /\/\s*$/.test(raw);
    if (selfClosing) raw = raw.replace(/\/\s*$/, "");
    return {
      name,
      attrs: parseAttributes(raw),
      selfClosing: selfClosing || VOID_TAGS.has(name),
      end: i + 1,
    };
  }
  return null;
}

function parseAttributes(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const match of raw.matchAll(re)) {
    const name = match[1].toLowerCase();
    if (!name || name in out) continue;
    out[name] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return out;
}

function decodeEntities(value: string): string {
  return value.replace(
    /&(amp|lt|gt|quot|apos|#39|#x27|nbsp);/gi,
    (_whole, name: string) => {
      switch (name.toLowerCase()) {
        case "amp":
          return "&";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
        case "#39":
        case "#x27":
          return "'";
        default:
          return "\u00a0";
      }
    },
  );
}

/** findHTMLClose returns the closing tag matching one opening tag. It
 * counts same-name tags, so a nested <span> does not close the outer one
 * early. */
export function findHTMLClose(
  text: string,
  name: string,
  from: number,
  end: number,
): { start: number; end: number } | null {
  const re = new RegExp(`<(/?)${escapeRegExp(name)}(?:\\s[^<>]*?)?\\s*>`, "gi");
  re.lastIndex = from;
  let depth = 1;
  for (let match = re.exec(text); match; match = re.exec(text)) {
    if (match.index >= end) break;
    if (match[1]) {
      depth--;
      if (depth === 0) return { start: match.index, end: re.lastIndex };
    } else {
      depth++;
    }
  }
  return null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** safeHref keeps only schemes and relative paths the app can open. */
export function safeHref(raw: string): string {
  const href = raw.trim();
  if (!href) return "";
  if (href.startsWith("//")) return "";
  if (/^(https?:|mailto:)/i.test(href)) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return "";
  return href;
}

/** safeImageSrc rejects script-bearing and SVG data URLs. */
export function safeImageSrc(raw: string): string {
  const src = raw.trim();
  if (!src) return "";
  if (/^https?:\/\//i.test(src)) return src;
  if (/^data:image\/(?:png|jpe?g|gif|webp)[;,]/i.test(src)) return src;
  if (/^[a-z][a-z0-9+.-]*:/i.test(src)) return "";
  return src;
}

const STYLE_PROPERTIES = new Set([
  "color",
  "background-color",
  "font-size",
  "font-family",
  "font-weight",
  "font-style",
  "font-variant",
  "text-decoration",
  "text-align",
  "letter-spacing",
  "line-height",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "border",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-radius",
  "width",
  "max-width",
  "height",
  "max-height",
]);

const UNSAFE_STYLE = /url\s*\(|expression\s*\(|javascript\s*:|@import|behavior\s*:|-moz-binding/i;

/** safeStyle keeps simple presentation properties and drops anything that
 * can load a resource or run code. */
export function safeStyle(raw: string): string {
  const out: string[] = [];
  for (const declaration of raw.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon <= 0) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    if (!STYLE_PROPERTIES.has(property) || !value || UNSAFE_STYLE.test(value)) {
      continue;
    }
    out.push(`${property}: ${value}`);
  }
  return out.join("; ");
}

export interface InlineHTMLStyle {
  classes: string[];
  attributes: Record<string, string>;
  /** A link target for <a>, already checked by safeHref. */
  link: string;
  /** A picture for <img>, resolved by the caller. */
  image: { src: string; alt: string; ref: string } | null;
  /** <br> and <wbr> have no closing tag. */
  void: boolean;
}

/** A CodeSpanMarkup says what to leave out of an inline code span that
 * carries Yuque's styling. */
export interface CodeSpanMarkup {
  /** The wrapper tags and the bold delimiters, in span coordinates. */
  hidden: [number, number][];
  /** The text between the bold delimiters, if the code was bold. */
  bold: [number, number] | null;
}

/** codeSpanMarkup finds the markup Yuque exports inside an inline code
 * span: it wraps the code in `<font style=…>`, and a bold one in `**…**`.
 * Yuque shows the text alone, so neither belongs to the code to read. */
export function codeSpanMarkup(span: string): CodeSpanMarkup | null {
  if (!/<font\b[^>]*\bstyle\s*=/i.test(span)) return null;
  const hidden: [number, number][] = [];
  for (const tag of span.matchAll(/<font\b[^>]*>|<\/font>/gi)) {
    const at = tag.index ?? 0;
    hidden.push([at, at + tag[0].length]);
  }
  let bold: [number, number] | null = null;
  if (span.startsWith("**") && span.endsWith("**") && span.length > 4) {
    hidden.push([0, 2], [span.length - 2, span.length]);
    bold = [2, span.length - 2];
  }
  return { hidden, bold };
}

const INLINE_TAGS = new Set([
  "a", "abbr", "b", "big", "br", "cite", "code", "del", "dfn", "em",
  "font", "i", "img", "ins", "kbd", "mark", "q", "s", "samp", "small",
  "span", "strike", "strong", "sub", "sup", "time", "u", "var", "wbr",
]);

const INLINE_CLASSES: Record<string, string> = {
  b: "swift-strong",
  strong: "swift-strong",
  i: "swift-em",
  em: "swift-em",
  cite: "swift-em",
  dfn: "swift-em",
  var: "swift-em",
  q: "swift-em",
  u: "swift-underline",
  ins: "swift-underline",
  s: "swift-strike",
  del: "swift-strike",
  strike: "swift-strike",
  mark: "swift-highlight",
  code: "swift-inline-code",
  kbd: "swift-inline-code swift-kbd",
  samp: "swift-inline-code",
  sub: "swift-sub",
  sup: "swift-sup",
  small: "swift-small",
  big: "swift-big",
};

/** htmlInlineStyle returns what to apply to the content of an inline tag,
 * or null when the tag is not part of the inline whitelist. */
export function htmlInlineStyle(tag: ParsedHTMLTag): InlineHTMLStyle | null {
  if (!INLINE_TAGS.has(tag.name)) return null;
  const style: InlineHTMLStyle = {
    classes: [],
    attributes: {},
    link: "",
    image: null,
    void: tag.selfClosing,
  };
  const cls = INLINE_CLASSES[tag.name];
  if (cls) style.classes.push(...cls.split(" "));
  if (tag.name === "br" || tag.name === "wbr") return style;
  if (tag.name === "img") {
    const src = safeImageSrc(tag.attrs.src ?? "");
    if (!src) return null;
    const alt = tag.attrs.alt ?? "";
    style.image = { src, alt, ref: alt || src };
    style.void = true;
    return style;
  }
  if (tag.name === "a") {
    style.link = safeHref(tag.attrs.href ?? "");
    if (tag.attrs.title) style.attributes.title = tag.attrs.title;
    return style;
  }
  if (tag.name === "abbr" && tag.attrs.title) {
    style.attributes.title = tag.attrs.title;
  }
  const css = safeStyle(tag.attrs.style ?? "");
  const extra: string[] = [];
  if (css) extra.push(css);
  if (tag.name === "font") {
    const color = tag.attrs.color?.trim();
    if (color && !UNSAFE_STYLE.test(color)) extra.push(`color: ${color}`);
    const face = tag.attrs.face?.trim();
    if (face && !UNSAFE_STYLE.test(face)) extra.push(`font-family: ${face}`);
    const size = Number.parseInt(tag.attrs.size ?? "", 10);
    if (size >= 1 && size <= 7) {
      const sizes = ["0.7em", "0.85em", "1em", "1.2em", "1.5em", "2em", "2.5em"];
      extra.push(`font-size: ${sizes[size - 1]}`);
    }
  }
  if (extra.length > 0) style.attributes.style = extra.join("; ");
  return style;
}

const SAFE_BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "center", "dd", "details",
  "div", "dl", "dt", "figcaption", "figure", "footer", "h1", "h2", "h3",
  "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre",
  "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead",
  "tr", "ul", "a", "abbr", "b", "big", "br", "cite", "code", "del", "dfn",
  "em", "font", "i", "img", "ins", "kbd", "mark", "q", "s", "samp",
  "small", "span", "strike", "strong", "sub", "sup", "time", "u", "var",
  "wbr",
]);

const DANGEROUS_TAGS = new Set([
  "script", "style", "iframe", "object", "embed", "link", "meta", "base",
  "form", "input", "button", "textarea", "select", "option", "svg", "math",
  "video", "audio", "source", "track", "canvas",
]);

const SAFE_ATTRIBUTES = new Set([
  "style", "title", "href", "src", "alt", "width", "height", "align",
  "color", "face", "size", "open", "colspan", "rowspan",
]);

/** sanitizeHTML reduces block HTML to the safe subset above. Relative
 * picture sources go through resolveAsset, so vault images keep working. */
export function sanitizeHTML(html: string, resolveAsset: (ref: string) => string): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  cleanChildren(template.content, resolveAsset);
  return template.innerHTML.trim();
}

function cleanChildren(parent: ParentNode, resolveAsset: (ref: string) => string): void {
  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === Node.COMMENT_NODE) {
      node.remove();
      continue;
    }
    if (!(node instanceof Element)) continue;
    const tag = node.tagName.toLowerCase();
    if (DANGEROUS_TAGS.has(tag)) {
      node.remove();
      continue;
    }
    if (!SAFE_BLOCK_TAGS.has(tag)) {
      cleanChildren(node, resolveAsset);
      node.replaceWith(...Array.from(node.childNodes));
      continue;
    }
    cleanChildren(node, resolveAsset);
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      if (!SAFE_ATTRIBUTES.has(name)) {
        node.removeAttribute(attr.name);
        continue;
      }
      if (name === "style") {
        const style = safeStyle(attr.value);
        if (style) node.setAttribute("style", style);
        else node.removeAttribute("style");
      }
    }
    if (node instanceof HTMLAnchorElement) {
      const href = safeHref(node.getAttribute("href") ?? "");
      if (href) node.setAttribute("href", href);
      else node.removeAttribute("href");
      node.removeAttribute("target");
    }
    if (node instanceof HTMLImageElement) {
      const raw = safeImageSrc(node.getAttribute("src") ?? "");
      const src = raw ? resolveAsset(raw) : "";
      if (!src) {
        node.remove();
        continue;
      }
      node.setAttribute("src", src);
      node.setAttribute("loading", "lazy");
      node.setAttribute("decoding", "async");
    }
  }
}
