import assert from "node:assert/strict";
import test from "node:test";

import { ChangeSet, Text } from "@codemirror/state";

import {
  mapOutlineHeadings,
  outlineHeadings,
  outlineIndexAt,
  parseFences,
} from "../src/markdown.ts";
import type { OutlineHeading } from "../src/types.ts";

const headings: OutlineHeading[] = [
  { level: 1, text: "开始", line: 0, offset: 0 },
  { level: 2, text: "细节", line: 4, offset: 20 },
  { level: 1, text: "结尾", line: 9, offset: 85 },
];

test("the outline highlights the section the page is scrolled to", () => {
  assert.equal(outlineIndexAt(headings, 0), 0);
  assert.equal(outlineIndexAt(headings, 19), 0);
  assert.equal(outlineIndexAt(headings, 20), 1);
  assert.equal(outlineIndexAt(headings, 84), 1);
  assert.equal(outlineIndexAt(headings, 85), 2);
  assert.equal(outlineIndexAt(headings, 5000), 2);
});

test("a page scrolled above its first heading keeps the first one", () => {
  assert.equal(outlineIndexAt(headings.slice(1), 0), 0);
});

test("a page without headings has nothing to highlight", () => {
  assert.equal(outlineIndexAt([], 0), -1);
});

test("outline positions follow edits made before the outline rerenders", () => {
  const before = Text.of(["# 开始", "", "正文", "## 细节", "", "## 结尾"]);
  const previous = outlineHeadings(before.toString().split("\n"), parseFences([]));
  const changes = ChangeSet.of({ from: 0, insert: "## 临时标题\n\n" }, before.length);
  const doc = changes.apply(before);
  const mapped = mapOutlineHeadings(previous, changes, doc);
  const expected = outlineHeadings(doc.toString().split("\n"), parseFences([])).filter(
    (heading) => heading.text !== "临时标题",
  );

  assert.deepEqual(mapped, expected);
  assert.equal(mapped[0].line, 2);
  assert.equal(mapped[0].offset, doc.line(3).from);
});
