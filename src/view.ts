/**
 * The styled block on screen.
 *
 * A rewrite has to be watchable: the placeholder entry is appended before the
 * request starts, the stream fills it as the text arrives, and the block can be
 * clicked shut. The block therefore keeps nothing in itself — text and phase
 * live in {@link live}, keyed by a token carried in the entry data, so a rebuilt
 * component (the host re-renders an entry from scratch on invalidate) picks the
 * same state back up.
 *
 * A draft entry with no live state — a replayed session, or a rewrite that
 * already finished and was replaced by its final entry — draws nothing.
 */

import { Box, Container, Markdown, MouseRegion, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { getMarkdownTheme, type CustomEntry, type EntryRenderOptions, type Theme } from "@earendil-works/pi-coding-agent";
import type { BlockData, BlockPhase } from "./block.ts";
import { DEFAULT_EMOTE, localize } from "./tones.ts";

/** Title label of a rewrite block: custom emote + hint, localized default when unset. */
export function blockTitle(emote: string | null | undefined, overrideHint: string | null | undefined): string {
	const symbol = emote === undefined ? DEFAULT_EMOTE : (emote?.trim() ?? "");
	const label = overrideHint?.trim() || localize("语气重写", "Tone rewrite");
	return symbol ? `${symbol} ${label}` : label;
}

type Phase = BlockPhase;

interface Live {
	phase: Phase;
	text: string;
	/** The most recently built component for this draft, so a delta knows what to repaint. */
	paintable?: { repaint(): void };
}

const live = new Map<string, Live>();
/** Entry ids the user clicked shut. Survives host-side rebuilds. */
const collapsed = new Set<string>();
/** Entry ids deleted by /rewrite (or replayed removal markers); renderer draws nothing for them. */
const hidden = new Set<string>();
/** Repaint callbacks of mounted block components, keyed by entry id. */
const mounted = new Map<string, () => void>();

/** Mark an entry as deleted without needing a mounted component (session replay). */
export function markHidden(id: string): void {
	hidden.add(id);
}

/** Delete a block from view and session transcript; a mounted component shrinks to nothing. */
export function hideBlock(id: string): void {
	hidden.add(id);
	mounted.get(id)?.();
	mounted.delete(id);
}

/** Clear per-session view state before replaying a session's entries. */
export function resetViewState(): void {
	live.clear();
	collapsed.clear();
	hidden.clear();
	mounted.clear();
}

/** Start a live block. The returned token goes into the draft entry appended right after. */
export function beginLive(): string {
	const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
	live.set(token, { phase: "running", text: "" });
	return token;
}

export function appendLive(token: string, chunk: string): void {
	const state = live.get(token);
	if (!state) return;
	state.text += chunk;
	state.paintable?.repaint();
}

export function settleLive(token: string, phase: Phase): string | undefined {
	const state = live.get(token);
	if (!state) return undefined;
	state.phase = phase;
	state.paintable?.repaint();
	return state.text;
}

/** The final entry carries the text now; the draft drops out of the transcript. */
export function completeLive(token: string): void {
	const state = live.get(token);
	if (!state) return;
	live.delete(token);
	state.paintable?.repaint();
}

/** Renderer for block entries: drafts while live, finished blocks always. */
export function renderBlock(entry: CustomEntry<BlockData>, _options: EntryRenderOptions, theme: Theme): Component | undefined {
	if (hidden.has(entry.id)) return undefined;
	const token = entry.data?.draft;
	if (token && !live.has(token)) return undefined;
	return makeBlock(entry, theme);
}

const liveState = (token: string | undefined): Live | undefined => (token ? live.get(token) : undefined);

/**
 * 用线框标注块：不依赖背景色，在子组件四周画圆角边框。
 * 子组件渲染为空时不输出任何行（草稿条目借此消失）。
 */
class Frame implements Component {
	private child: Component;
	private theme: Theme;

	constructor(child: Component, theme: Theme) {
		this.child = child;
		this.theme = theme;
	}

	invalidate(): void {
		this.child.invalidate?.();
	}

	render(width: number): readonly string[] {
		const innerWidth = Math.max(0, width - 4); // "│ " + " │"
		const lines = this.child.render(innerWidth);
		if (lines.length === 0) return [];

		const border = (text: string): string => this.theme.fg("borderMuted", text);
		const top = border(`╭${"─".repeat(Math.max(0, width - 2))}╮`);
		const bottom = border(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
		const rows = lines.map(line => `${border("│")} ${truncateToWidth(line, innerWidth, "", true)} ${border("│")}`);
		return [top, ...rows, bottom];
	}
}

function makeBlock(entry: CustomEntry<BlockData>, theme: Theme): Component {
	const data = entry.data ?? { tone: "", text: "" };
	const token = typeof data.draft === "string" ? data.draft : undefined;
	// 不用底色，改用线框标注（Frame 包在 Box 外）。
	const box = new Box(1, 1);
	const header = new Text("", 0, 0);
	const body = new Container();
	const footer = new Text("", 0, 0);
	box.addChild(header);
	box.addChild(body);
	box.addChild(footer);

	const repaint = (): void => {
		const state = liveState(token);

		// Hidden (deleted by /rewrite) and drafts whose rewrite is over leave no trace:
		// the component shrinks to zero lines and drops out of an already rendered transcript.
		if (hidden.has(entry.id) || (token !== undefined && !state)) {
			box.clear();
			box.invalidate();
			return;
		}

		const shut = collapsed.has(entry.id);
		const text = state ? state.text : data.text;

		box.clear();
		box.addChild(header);
		box.addChild(body);
		const title = blockTitle(data.emote, data.overrideHint);
		header.setText([theme.bold(`${title} · ${data.tone}`), shut ? theme.fg("dim", localize("(点击展开)", "(click to expand)")) : ""]
			.filter(Boolean)
			.join(" "));

		body.clear();
		if (!shut && text) {
			body.addChild(new Markdown(text, 0, 0, getMarkdownTheme(), {
				// 使用终端默认前景色，避免淡灰色正文不易辨认。
				color: line => line,
			}));
		}

		const hint = shut ? "" : hintOf(state?.phase ?? data.phase);
		if (hint) {
			footer.setText(theme.fg("dim", hint));
			box.addChild(footer);
		}
		box.invalidate();
	};

	const built = liveState(token);
	if (built) built.paintable = { repaint };
	mounted.set(entry.id, repaint);

	const region = new MouseRegion(new Frame(box, theme), event => {
		if (event.type !== "click" || event.button !== "left") return undefined;
		if (collapsed.has(entry.id)) collapsed.delete(entry.id);
		else collapsed.add(entry.id);
		repaint();
		return { handled: true };
	});

	repaint();
	return region;
}

function hintOf(phase: Phase | undefined): string {
	if (phase === "running") return localize("改写中…（Esc 取消）", "Rewriting… (Esc to cancel)");
	if (phase === "aborted") return localize("已取消 · 点击展开", "Canceled · click to expand");
	if (phase === "failed") return localize("改写失败 · 点击展开", "Rewrite failed · click to expand");
	if (phase === "empty") return localize("没有改写结果 · 点击展开", "No rewrite result · click to expand");
	// 最终块不显示底部提示行；折叠状态由标题里的「(点击展开)」承担。
	return "";
}
