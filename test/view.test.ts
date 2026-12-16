import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { CustomEntry } from "@earendil-works/pi-coding-agent";
import { appendLive, beginLive, completeLive, renderBlock, resetViewState, settleLive } from "../src/view.ts";
import type { BlockData } from "../src/block.ts";

const theme = {
	fg: (_key: string, text: string) => text,
	bg: (_token: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

const entry = (id: string, data: BlockData): CustomEntry<BlockData> => ({
	type: "custom",
	customType: "pi-tone-rewrite:block",
	id,
	parentId: null,
	timestamp: new Date().toISOString(),
	data,
});

const options = { expanded: false, keyText: () => "esc", keyHint: () => "esc" };

const draw = (component: { render(width: number): readonly string[] } | undefined, width = 60): string =>
	(component?.render(width) ?? []).join("\n");

const click = (component: { handleMouse?(event: unknown): unknown }, y = 1): void => {
	component.handleMouse?.({
		type: "click", button: "left", x: 2, y, width: 60, height: 8,
		screenX: 0, screenY: 0, shift: false, alt: false, ctrl: false,
	});
};

test("a draft without live state draws nothing, so a finished or replayed draft is invisible", () => {
	assert.equal(renderBlock(entry("draft-orphan", { tone: "猫娘", text: "", draft: "gone" }), options, theme), undefined);
});

test("the live draft shows the tone, the text so far and the wait hint", () => {
	const token = beginLive();
	const draft = entry("draft-live", { tone: "猫娘", text: "", draft: token });
	const component = renderBlock(draft, options, theme);
	assert.ok(component);

	const early = draw(component);
	assert.match(early, /猫娘/);
	assert.match(early, /改写中/);
	assert.doesNotMatch(early, /修好/);

	appendLive(token, "修好啦喵");
	assert.match(draw(component), /修好啦喵/);
});

test("the draft disappears once the final entry takes over", () => {
	const token = beginLive();
	const draft = entry("draft-done", { tone: "猫娘", text: "", draft: token });
	const component = renderBlock(draft, options, theme);
	assert.ok(component);
	appendLive(token, "修好啦喵");
	assert.ok(draw(component).includes("修好啦喵"));

	// Two ways of looking at the same draft: the mounted component must shrink to
	// nothing, a rebuild must return nothing. Neither may leave an empty block.
	completeLive(token);
	assert.deepEqual(component.render(60), []);
	assert.equal(renderBlock(draft, options, theme), undefined);
});

test("an aborted rewrite keeps its partial text and says so", () => {
	const token = beginLive();
	const draft = entry("draft-aborted", { tone: "猫娘", text: "", draft: token });
	const component = renderBlock(draft, options, theme);

	appendLive(token, "改到一半");
	settleLive(token, "aborted");
	const lines = draw(component);
	assert.match(lines, /改到一半/);
	assert.match(lines, /已取消/);
});

test("a draft with an empty body still shows its header while running", () => {
	const token = beginLive();
	const lines = draw(renderBlock(entry("draft-bare", { tone: "猫娘", text: "", draft: token }), options, theme));
	assert.match(lines, /猫娘/);
	assert.match(lines, /改写中/);
});

test("a persisted canceled/failed block renders without live state", () => {
	const lines = draw(renderBlock(entry("persisted-failed", { tone: "猫娘", text: "改到一半", phase: "failed" }), options, theme));
	assert.match(lines, /改到一半/);
	assert.match(lines, /改写失败/);
});

test("resetViewState clears collapsed state between sessions", () => {
	const final = entry("reset-click", { tone: "猫娘", text: "修好啦喵" });
	const first = renderBlock(final, options, theme);
	assert.ok(first);
	click(first);
	assert.doesNotMatch(draw(renderBlock(final, options, theme)), /修好啦喵/);
	resetViewState();
	assert.match(draw(renderBlock(final, options, theme)), /修好啦喵/);
});

test("a final block renders its text with no footer hint line", () => {
	const lines = draw(renderBlock(entry("final", { tone: "猫娘", text: "修好啦喵" }), options, theme));
	assert.match(lines, /修好啦喵/);
	assert.doesNotMatch(lines, /点击折叠|点击展开|display only/);
});

test("a block is framed with a border", () => {
	const lines = draw(renderBlock(entry("final-frame", { tone: "猫娘", text: "修好啦喵" }), options, theme));
	assert.match(lines, /╭─+╮/);
	assert.match(lines, /╰─+╯/);
	assert.match(lines, /│/);
});

test("clicking the block folds the text away and clicking again brings it back", () => {
	const final = entry("final-click", { tone: "猫娘", text: "修好啦喵" });
	const component = renderBlock(final, options, theme);
	assert.ok(component);

	click(component);
	const shut = draw(component);
	assert.doesNotMatch(shut, /修好啦喵/);
	assert.match(shut, /点击展开/);

	click(component);
	assert.match(draw(component), /修好啦喵/);
});

test("a rebuilt component keeps the clicked state", () => {
	const final = entry("final-rebuild", { tone: "猫娘", text: "修好啦喵" });
	const first = renderBlock(final, options, theme);
	assert.ok(first);

	click(first);
	assert.doesNotMatch(draw(renderBlock(final, options, theme)), /修好啦喵/);
});

test("the block title supports a custom emote and hint override", () => {
	const custom = draw(renderBlock(entry("custom-title", { tone: "猫娘", text: "hi", emote: "🐾", overrideHint: "自定义标题" }), options, theme));
	assert.match(custom, /🐾 自定义标题 · 猫娘/);

	for (const emote of [null, ""] as const) {
		const lines = draw(renderBlock(entry(`no-emote-${String(emote)}`, { tone: "猫娘", text: "hi", emote, overrideHint: "自定义标题" }), options, theme));
		assert.doesNotMatch(lines, /🎀/);
		assert.match(lines, /自定义标题 · 猫娘/);
	}
});

test("block copy follows the system language", () => {
	const previous = process.env.LANG;
	try {
		process.env.LANG = "en_US.UTF-8";
		const final = draw(renderBlock(entry("en-final", { tone: "猫娘", text: "hi" }), options, theme));
		assert.match(final, /🎀 Tone rewrite · 猫娘/);

		const token = beginLive();
		const live = renderBlock(entry("en-live", { tone: "猫娘", text: "", draft: token }), options, theme);
		assert.ok(live);
		assert.match(draw(live), /Rewriting… \(Esc to cancel\)/);
		completeLive(token);

		const shut = renderBlock(entry("en-click", { tone: "猫娘", text: "hi" }), options, theme);
		assert.ok(shut);
		click(shut);
		assert.match(draw(shut), /\(click to expand\)/);
	} finally {
		if (previous === undefined) delete process.env.LANG;
		else process.env.LANG = previous;
	}
});
