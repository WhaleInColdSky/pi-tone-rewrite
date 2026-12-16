import { sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

type SelectionPoint = { row: number; col: number; boundary?: boolean; scrollView?: unknown };
type SelectionBounds = { start: SelectionPoint; end: SelectionPoint };
type SelectionColumns = (line: string, row: number, selection: SelectionBounds) => { start: number; end: number };

type LayoutBoxLike = {
	scrollView?: unknown;
	scrollContentLines?: readonly string[];
	children?: LayoutBoxLike[];
};

type CopyCapableTui = {
	previousScreen?: string[];
	currentLayout?: { root?: LayoutBoxLike };
	getActiveSelectionText?: () => string | undefined;
	getSelectionBounds?: () => SelectionBounds | undefined;
	getSelectionColumns?: SelectionColumns;
};

type FrameRow = { top: number; bottom: number; left: number; right: number };

const TOP_BORDER = /^╭─+╮$/;
const BOTTOM_BORDER = /^╰─+╯$/;

function findScrollBox(box: LayoutBoxLike | undefined, scrollView: unknown): LayoutBoxLike | undefined {
	if (!box) return undefined;
	if (box.scrollView === scrollView) return box;
	for (const child of box.children ?? []) {
		const found = findScrollBox(child, scrollView);
		if (found) return found;
	}
	return undefined;
}

/** Locate the Frame rectangles in the transcript by their rounded top/bottom borders. */
function findFrames(lines: readonly string[]): Map<number, FrameRow> {
	const rows = new Map<number, FrameRow>();
	for (let index = 0; index < lines.length; index++) {
		const topPlain = stripTerminalSequences(lines[index] ?? "");
		if (!TOP_BORDER.test(topPlain.trim())) continue;
		const topWidth = visibleWidth(topPlain.trim());
		let bottom = -1;
		for (let next = index + 1; next < lines.length; next++) {
			const plain = stripTerminalSequences(lines[next] ?? "").trim();
			if (BOTTOM_BORDER.test(plain) && visibleWidth(plain) === topWidth) {
				bottom = next;
				break;
			}
		}
		if (bottom === -1) continue;

		const start = topPlain.indexOf("╭");
		const left = visibleWidth(topPlain.slice(0, start));
		const right = left + topWidth - 1;
		const frame = { top: index, bottom, left, right };
		for (let row = index; row <= bottom; row++) rows.set(row, frame);
		index = bottom;
	}
	return rows;
}

/** Extract a selection, dropping the Frame border rows and the border/padding cells on content rows. */
export function cleanFrameSelection(
	sourceLines: readonly string[],
	selection: SelectionBounds,
	getColumns: SelectionColumns,
): string | undefined {
	const frames = findFrames(sourceLines);
	const out: string[] = [];
	for (let row = selection.start.row; row <= selection.end.row; row++) {
		const line = sourceLines[row] ?? "";
		const columns = getColumns(line, row, selection);
		let start = columns.start;
		let end = columns.end;
		const frame = frames.get(row);
		if (frame) {
			// Top and bottom border rows contain no content.
			if (row === frame.top || row === frame.bottom) continue;
			// Drop the vertical border and its adjacent padding cell when selected.
			if (start <= frame.left + 1 && end > frame.left) {
				start = Math.min(end, frame.left + 2);
			}
			if (end > frame.right && start < end) {
				end = Math.max(start, frame.right - 1);
			}
		}
		out.push(stripTerminalSequences(sliceByColumn(line, start, Math.max(0, end - start), true)).trimEnd());
	}
	const text = out.join("\n");
	return text.length === 0 ? undefined : text;
}

/**
 * Wrap the fullscreen TUI's selection reader so copying a rewrite block omits its line frame.
 * Regular-mode terminal selection cannot be intercepted; fullscreen has an app-owned selection.
 */
export function installCopyFrameFilter(tui: unknown): void {
	const target = tui as CopyCapableTui & { __toneCopyFrameFilter?: boolean };
	if (target.__toneCopyFrameFilter || typeof target.getActiveSelectionText !== "function") return;
	const original = target.getActiveSelectionText;

	target.getActiveSelectionText = function (this: CopyCapableTui): string | undefined {
		try {
			const selection = this.getSelectionBounds?.();
			if (!selection || typeof this.getSelectionColumns !== "function") return original.call(this);
			let sourceLines = this.previousScreen;
			const scrollView = selection.start.scrollView;
			if (scrollView && this.currentLayout) {
				const box = findScrollBox(this.currentLayout.root, scrollView);
				if (!box?.scrollContentLines) return original.call(this);
				sourceLines = box.scrollContentLines as string[];
			}
			if (!sourceLines) return original.call(this);
			const getColumns: SelectionColumns = (line, row, selected) => this.getSelectionColumns!(line, row, selected);
			return cleanFrameSelection(sourceLines, selection, getColumns);
		} catch {
			return original.call(this);
		}
	};
	target.__toneCopyFrameFilter = true;
}
