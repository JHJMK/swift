import assert from "node:assert/strict";
import test from "node:test";

import { imageSize } from "../src/markdown.ts";

test("reads an image width from the part after the bar", () => {
  assert.deepEqual(imageSize("300"), { alt: "", width: "300" });
  assert.deepEqual(imageSize("50%"), { alt: "", width: "50%" });
});

test("keeps a caption when the bar carries text", () => {
  assert.deepEqual(imageSize("架构图"), { alt: "架构图", width: "" });
  assert.deepEqual(imageSize(""), { alt: "", width: "" });
});
