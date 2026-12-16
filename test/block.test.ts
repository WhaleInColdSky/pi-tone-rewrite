import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { buildRequest, extractText, instruction } from "../src/block.ts";
import type { Tone } from "../src/tones.ts";

const tone: Tone = { name: "电报体", description: "短句", prompt: "把每句话压到最短。" };

const answer = (content: AssistantMessage["content"]): AssistantMessage => ({
	role: "assistant",
	content,
	api: "openai-completions" as AssistantMessage["api"],
	provider: "test" as AssistantMessage["provider"],
	model: "m",
	timestamp: Date.now(),
	usage: {
		input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
});

const onlyText = (request: ReturnType<typeof buildRequest>): string => {
	const [message] = request.messages;
	assert.equal(message.role, "user");
	assert.ok(Array.isArray(message.content));
	const [block] = message.content;
	assert.equal(block.type, "text");
	return block.text;
};

test("sends one user message carrying the tone and the reply", () => {
	const request = buildRequest("改好了。", tone);
	assert.equal(request.messages.length, 1);
	assert.equal(request.tools, undefined);
	assert.equal(request.systemPrompt, undefined);

	const text = onlyText(request);
	assert.ok(text.includes("电报体"));
	assert.ok(text.includes("把每句话压到最短。"));
	assert.ok(text.includes("<reply>\n改好了。\n</reply>"));
});

test("instruction wraps the tone in its own tag", () => {
	const text = instruction(tone);
	assert.ok(text.includes("<tone>\n把每句话压到最短。\n</tone>"));
});

test("uses English rules for non-Chinese conversations", () => {
	const text = onlyText(buildRequest("こんにちは。", tone, "ja"));
	assert.ok(text.includes("Rewrite the reply inside <reply>"));
});

test("uses the conversation language for both rules and tone prompt", () => {
	const bilingual: Tone = {
		name: "neo",
		description: "Catgirl",
		prompt: "Meow.",
		variants: [
			{ language: "zh-cn", name: "neo", description: "猫娘", prompt: "喵喵叫。" },
			{ language: "en", name: "neo", description: "Catgirl", prompt: "Meow." },
		],
	};
	const zh = onlyText(buildRequest("改好了。", bilingual, "zh-cn"));
	assert.ok(zh.includes("喵喵叫。"));
	assert.ok(!zh.includes("Meow."));
	const en = onlyText(buildRequest("Done.", bilingual, "en"));
	assert.ok(en.includes("Meow."));
	assert.ok(en.includes("Rewrite the reply"));
});

test("keeps the reply verbatim, code blocks and paths included", () => {
	const body = "跑 `npm test` 全过。\n\n```ts\nconst a = 1;\n```\n见 src/block.ts:12。";
	const text = onlyText(buildRequest(body, tone));
	assert.ok(text.includes(body));
});

test("extractText joins text blocks and skips thinking", () => {
	const message = answer([
		{ type: "thinking", thinking: "hmm" },
		{ type: "text", text: "改好" },
		{ type: "text", text: "了。" },
	]);
	assert.equal(extractText(message), "改好了。");
});

test("extractText trims and yields nothing for an empty reply", () => {
	assert.equal(extractText(answer([{ type: "text", text: "  x  " }])), "x");
	assert.equal(extractText(answer([{ type: "thinking", thinking: "hmm" }])), "");
});

test("extractText ignores tool calls", () => {
	const message = answer([
		{ type: "toolCall", id: "t", name: "read", arguments: {} },
		{ type: "text", text: "正文" },
	]);
	assert.equal(extractText(message), "正文");
});
