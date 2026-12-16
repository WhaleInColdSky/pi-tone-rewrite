/**
 * The restyle request, as plain data.
 *
 * A restyle is not a conversation: the rewriter needs the answer it must
 * restyle and the tone to restyle it into, and nothing else. Sending only that
 * keeps the request small, keeps tools out of the model's hands, and means the
 * rewrite never has to be stripped back out of anything afterwards.
 */

import type { AssistantMessage, Context, TextContent, UserMessage } from "@earendil-works/pi-ai";
import { languageOrderFor, promptFor, type Tone } from "./tones.ts";

/** Custom entry type holding one styled reply. Display-only; never model context. */
export const BLOCK_TYPE = "pi-tone-rewrite:block";

/** Custom entry type recording a block deleted by /rewrite, so replay hides it too. */
export const REMOVED_TYPE = "pi-tone-rewrite:removed";

/** Rewrite lifecycle phase shown by a block. */
export type BlockPhase = "running" | "aborted" | "failed" | "empty";

/** Payload of a {@link BLOCK_TYPE} entry. */
export interface BlockData {
	tone: string;
	text: string;
	/** Token of the live block while a rewrite is in flight; the final entry omits it. */
	draft?: string;
	/** Persisted terminal phase for canceled/failed/empty rewrites. */
	phase?: Exclude<BlockPhase, "running">;
	/** Emoji prefix for the title; undefined keeps the default, null/empty omits it. */
	emote?: string | null;
	/** Custom title label; undefined/null uses the localized default. */
	overrideHint?: string | null;
}

/** Rewrite instruction in the conversation language, with the matching tone prompt. */
export function instruction(tone: Tone, language?: string): string {
	const prompt = language ? promptFor(tone, languageOrderFor(language)) : tone.prompt;
	// Chinese and undetected conversations use Chinese rules; every other language uses English.
	const english = language !== undefined && !language.toLowerCase().startsWith("zh");
	if (english) {
		return [
			`Rewrite the reply inside <reply> in the "${tone.name}" tone. Output only the rewritten body.`,
			"",
			"Rules:",
			"- No preface, no explanation of what you are doing",
			"- Keep file paths, commands, code blocks, errors, numbers and links verbatim",
			"- Add no information, drop no key points, keep roughly the same length",
			"- Change only the tone: wording, particles, forms of address, sentence endings",
			"",
			"<tone>",
			prompt.trim(),
			"</tone>",
		].join("\n");
	}
	return [
		`把下面 <reply> 里的回复改写成「${tone.name}」语气，只输出改写后的正文。`,
		"",
		"规则：",
		"- 不加前言，不解释你在做什么",
		"- 文件路径、命令、代码块、报错信息、数字、链接原样保留",
		"- 不新增信息，不删要点，长度与原文大致相当",
		"- 只改语气：措辞、语气词、称呼、句尾",
		"",
		"<tone>",
		prompt.trim(),
		"</tone>",
	].join("\n");
}

/** One user message: the instruction, then the reply to restyle. */
export function buildRequest(text: string, tone: Tone, language?: string): Context {
	const content: TextContent[] = [{ type: "text", text: `${instruction(tone, language)}\n\n<reply>\n${text}\n</reply>` }];
	const message: UserMessage = { role: "user", content, timestamp: Date.now() };
	return { messages: [message] };
}

/** Text blocks of a response, in order. Thinking and tool calls are dropped. */
export function extractText(message: AssistantMessage): string {
	return message.content
		.map(block => (block.type === "text" ? block.text : ""))
		.join("")
		.trim();
}
