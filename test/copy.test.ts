import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { cleanFrameSelection, installCopyFrameFilter } from "../src/copy.ts";

const width = 16;
const top = `╭${"─".repeat(width - 2)}╮`;
const bottom = `╰${"─".repeat(width - 2)}╯`;
const row = (text: string): string => `│ ${text.padEnd(width - 4)} │`;

const lines = ["before", top, row("hello"), row("world"), bottom, "after"];

const getColumns = (line: string, lineRow: number, selection: any) => {
	const lineWidth = visibleWidth(stripTerminalSequences(line));
	const start = lineRow === selection.start.row ? Math.min(selection.start.col, lineWidth) : 0;
	const end = lineRow === selection.end.row
		? Math.min(selection.end.boundary ? selection.end.col : selection.end.col + 1, lineWidth)
		: lineWidth;
	return { start, end };
};

const selection = (startRow: number, startCol: number, endRow: number, endCol: number) => ({
	start: { row: startRow, col: startCol },
	end: { row: endRow, col: endCol, boundary: true },
});

test("selecting a whole framed block copies only its content", () => {
	const selected = selection(1, 0, 4, width);
	assert.equal(cleanFrameSelection(lines, selected, getColumns), "hello\nworld");
});

test("selecting inside the frame drops the side borders on intermediate rows", () => {
	const selected = selection(2, 2, 3, 7);
	assert.equal(cleanFrameSelection(lines, selected, getColumns), "hello\nworld");
});

test("a markdown table outside the frame is copied unchanged", () => {
	const table = ["before", "│ a │ b │", "after"];
	const selected = selection(1, 0, 1, 9);
	assert.equal(cleanFrameSelection(table, selected, getColumns), "│ a │ b │");
});

test("a rounded border with a mismatched width is not treated as a frame", () => {
	const mismatched = ["before", `╭${"─".repeat(5)}╮`, "inside", `╰${"─".repeat(10)}╯`, "after"];
	const selected = selection(1, 0, 3, 12);
	const copied = cleanFrameSelection(mismatched, selected, getColumns);
	assert.ok(copied?.includes("╭"));
	assert.ok(copied?.includes("inside"));
	assert.ok(copied?.includes("╰"));
});

test("the fullscreen copy filter replaces the TUI selection reader", () => {
	const fake = {
		previousScreen: lines,
		getSelectionBounds: () => selection(1, 0, 4, width),
		getSelectionColumns: getColumns,
		getActiveSelectionText: () => "unfiltered",
	};
	installCopyFrameFilter(fake);
	assert.equal(fake.getActiveSelectionText(), "hello\nworld");
});
