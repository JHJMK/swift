import { EditorSelection, type SelectionRange } from "@codemirror/state";
import {
  EditorView,
  RectangleMarker,
  layer,
  type BlockInfo,
  type LayerMarker,
} from "@codemirror/view";

interface RowGeometry {
  from: number;
  to: number;
  top: number;
  bottom: number;
}

interface SelectedRow extends RowGeometry {
  left: number;
  right: number;
}

/** blockElement returns the top-level DOM element CodeMirror drew for a line
 * or block widget. */
function blockElement(view: EditorView, block: BlockInfo): HTMLElement | null {
  const at = view.domAtPos(block.from, 1);
  let el: HTMLElement | null = at.node instanceof HTMLElement ? at.node : at.node.parentElement;
  while (el && el.parentElement !== view.contentDOM) el = el.parentElement;
  return el && el !== view.contentDOM ? el : null;
}

/** rowInkHeight measures the real drawn height of one wrapped row, so a
 * tall inline image makes its own row taller instead of stretching every
 * row in the line equally. */
function rowInkHeight(view: EditorView, from: number, to: number): number {
  if (to <= from) return 0;
  let rects: DOMRectList;
  try {
    const start = view.domAtPos(from, 1);
    const end = view.domAtPos(to, -1);
    const range = view.dom.ownerDocument.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    rects = range.getClientRects();
  } catch {
    return 0;
  }
  let top = Infinity;
  let bottom = -Infinity;
  for (const rect of rects) {
    if (rect.height <= 0) continue;
    top = Math.min(top, rect.top);
    bottom = Math.max(bottom, rect.bottom);
  }
  return top < bottom ? bottom - top : 0;
}

/** visualRows splits one logical line into the rows produced by wrapping. */
function visualRows(view: EditorView, block: BlockInfo, el: HTMLElement): RowGeometry[] {
  const ranges: Array<{ from: number; to: number }> = [];
  if (block.from === block.to) {
    ranges.push({ from: block.from, to: block.to });
  } else {
    let pos = block.from;
    while (pos < block.to) {
      const next = view.moveToLineBoundary(EditorSelection.cursor(pos, 1), true, true).head;
      if (next <= pos) break;
      const to = Math.min(next, block.to);
      ranges.push({ from: pos, to });
      pos = to;
    }
    if (pos < block.to || ranges.length === 0) ranges.push({ from: pos, to: block.to });
  }

  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);
  const padTop = Number.parseFloat(style.paddingTop) || 0;
  const padBottom = Number.parseFloat(style.paddingBottom) || 0;
  const borderTop = Number.parseFloat(style.borderTopWidth) || 0;
  const borderBottom = Number.parseFloat(style.borderBottomWidth) || 0;
  const inner = Math.max(0, rect.height - borderTop - borderBottom - padTop - padBottom);
  const parsedLineHeight = Number.parseFloat(style.lineHeight);
  const lineHeight =
    Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
      ? parsedLineHeight
      : view.defaultLineHeight;
  const weights = ranges.map((row) =>
    Math.max(lineHeight, rowInkHeight(view, row.from, row.to), 1),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const scale = inner > 0 && total > 0 ? inner / total : 0;
  let top = rect.top + borderTop + padTop;
  return ranges.map((row, i) => {
    const bottom = top + weights[i] * scale;
    const geometry = { ...row, top, bottom };
    top = bottom;
    return geometry;
  });
}

/** rowEdges gives the horizontal extent of the selection on one visual row. */
function rowEdges(
  view: EditorView,
  range: SelectionRange,
  row: RowGeometry,
  colLeft: number,
  colRight: number,
  baseLeft: number,
): { left: number; right: number } {
  let left = colLeft;
  let right = colRight;
  if (row.from < row.to) {
    if (range.from > row.from) {
      const coords = view.coordsAtPos(range.from, 1);
      if (coords) left = coords.left - baseLeft;
    }
    if (range.to < row.to) {
      const coords = view.coordsAtPos(range.to, -1);
      if (coords) right = coords.right - baseLeft;
    }
  }
  return left <= right ? { left, right } : { left: right, right: left };
}

function pushMarker(
  markers: LayerMarker[],
  left: number,
  top: number,
  right: number,
  bottom: number,
): void {
  const width = right - left;
  const height = bottom - top;
  if (width < 0.25 || height < 0.25) return;
  markers.push(new RectangleMarker("cm-selectionBackground", left, top, width, height));
}

function selectionMarkers(view: EditorView): LayerMarker[] {
  const contentRect = view.contentDOM.getBoundingClientRect();
  const scrollerRect = view.scrollDOM.getBoundingClientRect();
  const baseLeft = scrollerRect.left - view.scrollDOM.scrollLeft;
  const baseTop = scrollerRect.top - view.scrollDOM.scrollTop;
  const colLeft = contentRect.left - baseLeft;
  const colRight = contentRect.right - baseLeft;
  const markers: LayerMarker[] = [];

  for (const range of view.state.selection.ranges) {
    if (range.empty) continue;
    const selected: SelectedRow[] = [];

    for (const block of view.viewportLineBlocks) {
      if (block.from === block.to) {
        // A blank line has no characters, so only a range crossing its
        // newline selects it.
        if (!(range.from <= block.from && range.to > block.from)) continue;
      } else if (!(range.from < block.to && range.to > block.from)) {
        continue;
      }

      const el = blockElement(view, block);
      if (!el) continue;
      const rect = el.getBoundingClientRect();

      if (block.widget !== null) {
        selected.push({
          from: block.from,
          to: block.to,
          top: rect.top - baseTop,
          bottom: rect.bottom - baseTop,
          left: colLeft,
          right: colRight,
        });
        continue;
      }

      for (const row of visualRows(view, block, el)) {
        const hit = row.from === row.to
          ? range.from <= row.from && range.to > row.from
          : range.from < row.to && range.to > row.from;
        if (!hit) continue;
        const { left, right } = rowEdges(view, range, row, colLeft, colRight, baseLeft);
        if (right - left < 0.25) continue;
        selected.push({
          from: row.from,
          to: row.to,
          top: row.top - baseTop,
          bottom: row.bottom - baseTop,
          left,
          right,
        });
      }
    }

    if (selected.length === 0) continue;
    const first = selected[0];
    const last = selected[selected.length - 1];
    const isFull = (row: SelectedRow) =>
      row.left <= colLeft + 0.25 && row.right >= colRight - 0.25;

    if (selected.length === 1) {
      pushMarker(markers, first.left, first.top, first.right, first.bottom);
      continue;
    }

    const firstFull = isFull(first);
    const lastFull = isFull(last);
    if (!firstFull) pushMarker(markers, first.left, first.top, first.right, first.bottom);

    // Everything between the first and last selected rows is one column-wide
    // band, including widget blocks, blank lines and paragraph spacing.
    const bandTop = firstFull ? first.top : first.bottom;
    const bandBottom = lastFull ? last.bottom : last.top;
    pushMarker(markers, colLeft, bandTop, colRight, bandBottom);

    if (!lastFull) pushMarker(markers, last.left, last.top, last.right, last.bottom);
  }

  return markers;
}

/** alignedSelection paints selection ranges against each rendered line's own
 * box instead of a single global padding, so code, quotes and block widgets
 * keep the same edges as ordinary text. */
export const alignedSelection = layer({
  above: false,
  class: "swift-selectionLayer",
  markers: selectionMarkers,
  update(update) {
    return update.docChanged || update.selectionSet || update.viewportChanged;
  },
});
