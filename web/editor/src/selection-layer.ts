import { type SelectionRange } from "@codemirror/state";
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

interface VisualRow {
  top: number;
  bottom: number;
}

export interface InlineBox {
  top: number;
  bottom: number;
  width: number;
  height: number;
}

/** blockElement returns the top-level DOM element CodeMirror drew for a line
 * or block widget. */
function blockElement(view: EditorView, block: BlockInfo): HTMLElement | null {
  const at = view.domAtPos(block.from, 1);
  let el: HTMLElement | null = at.node instanceof HTMLElement ? at.node : at.node.parentElement;
  while (el && el.parentElement !== view.contentDOM) el = el.parentElement;
  return el && el !== view.contentDOM ? el : null;
}

/** contentBox returns the part of a rendered line inside its padding and
 * borders. Selection backgrounds cover this area, not heading/paragraph
 * spacing. */
function contentBox(el: HTMLElement) {
  const rect = el.getBoundingClientRect();
  const style = window.getComputedStyle(el);
  const top =
    rect.top +
    (Number.parseFloat(style.borderTopWidth) || 0) +
    (Number.parseFloat(style.paddingTop) || 0);
  const bottom =
    rect.bottom -
    (Number.parseFloat(style.borderBottomWidth) || 0) -
    (Number.parseFloat(style.paddingBottom) || 0);
  return { style, top, bottom };
}

/** groupVisualRows turns the inline client rects of a rendered line into its
 * real visual rows. Hidden Markdown markers produce zero-width boxes or no
 * box at all, while a wrapped row moves its text boxes to a new center. */
export function groupVisualRows(
  rects: Iterable<InlineBox>,
  lineHeight: number,
): VisualRow[] {
  const boxes: Array<InlineBox & { center: number }> = [];
  for (const rect of rects) {
    const { top, bottom, width, height } = rect;
    if (width <= 0.5 || height <= 0.5) continue;
    boxes.push({ top, bottom, width, height, center: (top + bottom) / 2 });
  }
  boxes.sort((a, b) => a.center - b.center || a.top - b.top);

  const tolerance = Math.max(2, lineHeight * 0.45);
  const groups: Array<VisualRow & { center: number }> = [];
  for (const box of boxes) {
    const last = groups[groups.length - 1];
    if (last && Math.abs(box.center - last.center) < tolerance) {
      last.top = Math.min(last.top, box.top);
      last.bottom = Math.max(last.bottom, box.bottom);
    } else {
      groups.push({ top: box.top, bottom: box.bottom, center: box.center });
    }
  }
  return groups.map(({ top, bottom }) => ({ top, bottom }));
}

/** visualRows maps each real visual row of a logical line to its document
 * range and vertical position. CodeMirror's moveToLineBoundary can stop at
 * hidden `**` markers as if they were line wraps, so use the rendered text
 * boxes instead. */
function visualRows(view: EditorView, block: BlockInfo, el: HTMLElement): RowGeometry[] {
  const box = contentBox(el);
  const inner = Math.max(0, box.bottom - box.top);
  const parsedLineHeight = Number.parseFloat(box.style.lineHeight);
  const lineHeight =
    Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
      ? parsedLineHeight
      : view.defaultLineHeight;

  let measured: VisualRow[] = [];
  if (block.from !== block.to) {
    try {
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      measured = groupVisualRows(range.getClientRects(), lineHeight);
    } catch {
      measured = [];
    }
  }
  if (measured.length === 0) measured.push({ top: box.top, bottom: box.top + lineHeight });

  const bounds: number[] = [block.from];
  if (measured.length > 1) {
    const editorRect = view.dom.getBoundingClientRect();
    for (let i = 0; i < measured.length - 1; i++) {
      const y = (measured[i].top + measured[i].bottom) / 2;
      const right = view.posAtCoords({ x: editorRect.right - 1, y });
      const nextY = (measured[i + 1].top + measured[i + 1].bottom) / 2;
      const nextLeft = view.posAtCoords({ x: editorRect.left + 1, y: nextY });
      const edge = right ?? nextLeft ?? block.to;
      bounds.push(Math.max(bounds[bounds.length - 1], Math.min(edge, block.to)));
    }
  }
  bounds.push(block.to);

  const weights = measured.map((row) => Math.max(lineHeight, row.bottom - row.top, 1));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const scale = inner > 0 && total > 0 ? inner / total : 0;
  let top = box.top;
  return weights.map((weight, i) => {
    const bottom = top + weight * scale;
    const geometry = { from: bounds[i], to: bounds[i + 1], top, bottom };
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

      // A whole logical line, wrapped or not, is one continuous selection
      // band and does not need per-row DOM measurements.
      if (range.from <= block.from && range.to >= block.to) {
        const box = contentBox(el);
        selected.push({
          from: block.from,
          to: block.to,
          top: box.top - baseTop,
          bottom: box.bottom - baseTop,
          left: colLeft,
          right: colRight,
        });
        continue;
      }

      for (const row of visualRows(view, block, el)) {
        const hit = range.from < row.to && range.to > row.from;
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
