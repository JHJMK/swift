import assert from "node:assert/strict";
import test from "node:test";

import {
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
