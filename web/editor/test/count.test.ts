import assert from "node:assert/strict";
import test from "node:test";

import { countCharacters } from "../src/markdown.ts";

test("countCharacters counts code points, not UTF-16 units", () => {
  assert.equal(countCharacters(""), 0);
  assert.equal(countCharacters("abc"), 3);
  assert.equal(countCharacters("中文"), 2);
  assert.equal(countCharacters("a😀b"), 3);
});
