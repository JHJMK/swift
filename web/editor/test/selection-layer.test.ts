import assert from "node:assert/strict";
import test from "node:test";

import { groupVisualRows, rowEdges } from "../src/selection-layer.ts";

test("hidden trailing markup stays on the same visual row", () => {
  const rows = groupVisualRows(
    [
      { top: 100, bottom: 120, width: 180, height: 20 },
      { top: 100, bottom: 120, width: 0, height: 20 },
    ],
    28,
  );
  assert.deepEqual(rows, [{ top: 100, bottom: 120 }]);
});

test("real wrapped rows remain separate", () => {
  const rows = groupVisualRows(
    [
      { top: 100, bottom: 120, width: 180, height: 20 },
      { top: 102, bottom: 118, width: 180, height: 16 },
      { top: 128, bottom: 148, width: 120, height: 20 },
    ],
    28,
  );
  assert.deepEqual(rows, [
    { top: 100, bottom: 120 },
    { top: 128, bottom: 148 },
  ]);
});

test("a tall inline image shares its text row", () => {
  const rows = groupVisualRows(
    [
      { top: 110, bottom: 130, width: 80, height: 20 },
      { top: 100, bottom: 150, width: 120, height: 50 },
    ],
    28,
  );
  assert.deepEqual(rows, [{ top: 100, bottom: 150 }]);
});

test("DOMRect-like boxes with prototype getters keep their geometry", () => {
  class Box {
    readonly boxTop: number;
    readonly boxBottom: number;
    readonly boxWidth: number;

    constructor(top: number, bottom: number, width: number) {
      this.boxTop = top;
      this.boxBottom = bottom;
      this.boxWidth = width;
    }

    get top() { return this.boxTop; }
    get bottom() { return this.boxBottom; }
    get width() { return this.boxWidth; }
    get height() { return this.boxBottom - this.boxTop; }
  }

  const rows = groupVisualRows(
    [new Box(100, 120, 180), new Box(128, 148, 120)],
    28,
  );
  assert.deepEqual(rows, [
    { top: 100, bottom: 120 },
    { top: 128, bottom: 148 },
  ]);
});

test("a selection ending at the last character stops at that character", () => {
  const view = {
    coordsAtPos(pos: number) {
      assert.equal(pos, 8);
      return { left: 1110, right: 1160 };
    },
  };
  const edges = rowEdges(
    view as Parameters<typeof rowEdges>[0],
    { from: 0, to: 8 } as Parameters<typeof rowEdges>[1],
    { from: 0, to: 8, top: 100, bottom: 120 },
    32,
    1200,
    1000,
  );
  assert.deepEqual(edges, { left: 32, right: 160 });
});

test("a selection crossing the newline after a row fills its column", () => {
  const view = {
    coordsAtPos(pos: number) {
      assert.equal(pos, 2);
      return { left: 1040, right: 1090 };
    },
  };
  const edges = rowEdges(
    view as Parameters<typeof rowEdges>[0],
    { from: 2, to: 9 } as Parameters<typeof rowEdges>[1],
    { from: 0, to: 8, top: 100, bottom: 120 },
    32,
    1200,
    1000,
  );
  assert.deepEqual(edges, { left: 40, right: 1200 });
});
