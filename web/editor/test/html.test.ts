import assert from "node:assert/strict";
import test from "node:test";

import {
  codeSpanMarkup,
  findHTMLClose,
  htmlInlineStyle,
  parseHTMLTag,
  safeHref,
  safeImageSrc,
  safeStyle,
} from "../src/html.ts";

test("parses inline HTML attributes and self-closing tags", () => {
  const tag = parseHTMLTag('<span style="color: red; font-size: 20px" title="x">', 0);
  assert.deepEqual(tag, {
    name: "span",
    attrs: { style: "color: red; font-size: 20px", title: "x" },
    selfClosing: false,
    end: 52,
  });
  assert.equal(parseHTMLTag("<br/>", 0)?.selfClosing, true);
  assert.equal(parseHTMLTag("<img src='a.png' />", 0)?.attrs.src, "a.png");
});

test("finds the matching close of nested same-name tags", () => {
  const text = "<span>a<span>b</span>c</span>";
  assert.deepEqual(findHTMLClose(text, "span", 6, text.length), {
    start: 22,
    end: 29,
  });
});

test("safeHref drops executable schemes", () => {
  assert.equal(safeHref("javascript:alert(1)"), "");
  assert.equal(safeHref("data:text/html,x"), "");
  assert.equal(safeHref("//example.com"), "");
  assert.equal(safeHref("https://example.com/a"), "https://example.com/a");
  assert.equal(safeHref("../note.md"), "../note.md");
});

test("safeImageSrc drops SVG data and scripts", () => {
  assert.equal(safeImageSrc("javascript:alert(1)"), "");
  assert.equal(safeImageSrc("data:image/svg+xml,<svg/>"), "");
  assert.equal(safeImageSrc("data:image/png;base64,abc"), "data:image/png;base64,abc");
  assert.equal(safeImageSrc("./.assets/a.png"), "./.assets/a.png");
});

test("safeStyle keeps presentation and drops resource loading", () => {
  assert.equal(
    safeStyle("color: red; background-image: url(x); font-size: 18px; position: fixed"),
    "color: red; font-size: 18px",
  );
  assert.equal(safeStyle("color: expression(alert(1))"), "");
});

test("inline tags map to classes and sanitized attributes", () => {
  const mark = parseHTMLTag("<mark>", 0)!;
  assert.deepEqual(htmlInlineStyle(mark)?.classes, ["swift-highlight"]);
  const link = parseHTMLTag('<a href="https://example.com" title="t">', 0)!;
  assert.equal(htmlInlineStyle(link)?.link, "https://example.com");
  const image = parseHTMLTag('<img src="javascript:alert(1)">', 0)!;
  assert.equal(htmlInlineStyle(image), null);
  const span = parseHTMLTag('<span style="color: blue">', 0)!;
  assert.equal(htmlInlineStyle(span)?.attributes.style, "color: blue");
});

test("finds the Yuque wrapper inside an inline code span", () => {
  const span = '<font style="color:rgb(15, 17, 21);background-color:rgb(235, 238, 242);">spec.nodeName</font>';
  const markup = codeSpanMarkup(span);
  assert.ok(markup);
  assert.deepEqual(markup.hidden, [
    [0, 73],
    [86, 93],
  ]);
  assert.equal(markup.bold, null);
});

test("reads a bold Yuque code span as bold text", () => {
  const span = '**<font style="color:rgb(15, 17, 21);">List-Watch</font>**';
  const markup = codeSpanMarkup(span);
  assert.ok(markup);
  assert.deepEqual(markup.hidden, [
    [2, 39],
    [49, 56],
    [0, 2],
    [56, 58],
  ]);
  assert.deepEqual(markup.bold, [2, 56]);
});

test("leaves ordinary code alone", () => {
  assert.equal(codeSpanMarkup("normal"), null);
  assert.equal(codeSpanMarkup("**kwargs"), null);
  assert.equal(codeSpanMarkup("<font color=red>x</font>"), null);
});
