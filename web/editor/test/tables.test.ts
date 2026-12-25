import assert from "node:assert/strict";
import test from "node:test";

import { parseFences, parseTables, tableMarkdown, tableOnly } from "../src/markdown.ts";

test("parses a long table without backtracking over every row", () => {
  const lines = ["| Metric | Task | Value | Unit |", "|---:|---:|---:|---:|"];
  for (let i = 0; i < 500; i++) {
    lines.push(`| metric ${i} | task | ${i / 10} | ms |`);
  }
  lines.push("");
  const tables = parseTables(lines, parseFences(lines));
  assert.equal(tables.length, 1);
  assert.equal(tables[0].header.length, 4);
  assert.equal(tables[0].rows.length, 500);
  assert.deepEqual(tables[0].align, ["right", "right", "right", "right"]);
});

test("opens a table-only document after the table", () => {
  const lines = ["| A | B |", "|---|---|", "| 1 | 2 |", ""];
  assert.ok(tableOnly(lines, parseFences(lines)));
  assert.equal(tableOnly(["text", ...lines], parseFences(["text", ...lines])), null);
});

test("accepts delimiter cells with colons and spaces", () => {
  const lines = ["| A | B | C |", "| :--- | :---: | ---: |", "| 1 | 2 | 3 |"];
  const tables = parseTables(lines, parseFences(lines));
  assert.equal(tables.length, 1);
  assert.deepEqual(tables[0].align, ["left", "center", "right"]);
});

test("writes a table back with escaped cells and preserved alignment", () => {
  const table = {
    fromLine: 0,
    toLine: 2,
    header: ["A", "B"],
    align: ["left", "right"] as Array<"left" | "center" | "right" | "default">,
    rows: [["a|b", "c\\d"]],
  };
  assert.equal(
    tableMarkdown(table),
    "| A | B |\n| :--- | ---: |\n| a\\|b | c\\\\d |",
  );
  assert.equal(tableMarkdown(table, "  "), "  | A | B |\n  | :--- | ---: |\n  | a\\|b | c\\\\d |");
});

test("reads the size comment right under a table", () => {
  const lines = [
    "| A | B |",
    "| --- | --- |",
    "| 1 | 2 |",
    "<!-- swift-table: cols=120,0; rows=40,60 -->",
    "",
  ];
  const tables = parseTables(lines, parseFences(lines));
  assert.equal(tables.length, 1);
  assert.deepEqual(tables[0].widths, [120, 0]);
  assert.deepEqual(tables[0].heights, [40, 60]);
  // The comment belongs to the block, so the widget hides it too.
  assert.equal(tables[0].toLine, 3);
});

test("writes table sizes as a comment and reads them back", () => {
  const table = {
    fromLine: 0,
    toLine: 3,
    header: ["A", "B"],
    align: ["default", "default"] as Array<"left" | "center" | "right" | "default">,
    rows: [["1", "2"]],
    widths: [120, 0],
    heights: [40, 60],
  };
  const text = tableMarkdown(table);
  assert.equal(
    text,
    "| A | B |\n| --- | --- |\n| 1 | 2 |\n<!-- swift-table: cols=120,0; rows=40,60 -->",
  );
  const again = parseTables(text.split("\n"), []);
  assert.equal(again.length, 1);
  assert.deepEqual(again[0].widths, [120, 0]);
  assert.deepEqual(again[0].heights, [40, 60]);
});

test("writes no size comment when every size is automatic", () => {
  const table = {
    fromLine: 0,
    toLine: 2,
    header: ["A", "B"],
    align: ["default", "default"] as Array<"left" | "center" | "right" | "default">,
    rows: [["1", "2"]],
    widths: [0, 0],
    heights: [0, 0],
  };
  assert.equal(tableMarkdown(table), "| A | B |\n| --- | --- |\n| 1 | 2 |");
});
