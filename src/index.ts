/**
 * pi-tone-rewrite — restyle the agent's replies without touching the work.
 *
 * A reply-themed extension is easy to build the wrong way: put the persona in
 * the system prompt and every tool round, every cache lookup and every
 * compaction pays for it, while the model starts narrating its `read` calls in
 * character. The tone should only exist where a human reads it.
 *
 * So this extension does the opposite. The plain answer is produced normally
 * and stays canonical. Afterwards, one extra request asks the model to rewrite
 * *that* answer in the chosen tone. Only the rewrite is for the human.
 *
 * Consequences by design:
 *   - system prompt, tools and prefix cache stay untouched
 *   - every request inside the tool loop carries zero tone tokens
 *   - the styled block is a display-only custom entry: not model context, and
 *     not a session tree entry either, so `/tree` still shows one reply per turn
 *   - the block is on screen before the request and fills in as it streams, so
 *     the extra wait is visible and can be folded away with a click
 */

import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { CustomEditor, keyText, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, AutocompleteProvider, TUI } from "@earendil-works/pi-tui";
import { visibleWidth } from "@earendil-works/pi-tui";
import { BLOCK_TYPE, REMOVED_TYPE, buildRequest, extractText, type BlockData } from "./block.ts";
import { installCopyFrameFilter } from "./copy.ts";
import { DEFAULT_CONFIG, detectLanguage, findTone, isOff, loadTones, localize, modelConfigProviders, PROVIDER_CURRENT, PROVIDER_SUBAGENT, readConfig, readSubagentTarget, releaseBundledTones, saveConfig, toneArgumentCompletions, toneDirs, toneId, userTonesDir, type Config, type Tone } from "./tones.ts";
import { appendLive, beginLive, blockTitle, completeLive, hideBlock, markHidden, renderBlock, resetViewState, settleLive } from "./view.ts";

/** Footer status key, one for the whole extension so a stuck rewrite cannot stack hints. */
const STATUS_KEY = "tone-rewrite";

/** Cheap guard so one reply is never restyled twice (a loop would be silent and expensive). */
let usedThisRun = false;
/** Resolved per user prompt; undefined when the tone is off or unreadable. */
let active: Tone | undefined;
let minChars = 0;
/** Last readable tone list, so tab completion stays synchronous. */
let known: Tone[] = [];
/** Name of the active tone (null when off), for the current-marker in completions. */
let current: string | null = null;
/** Provider choice for tone rewrites: `current`, `subagent`, or an explicit provider id. */
let providerChoice = PROVIDER_CURRENT;
/** Model choice for an explicit provider; null lets the rewrite auto-pick a model. */
let providerModel: string | null = null;
/** Current title emote/hint from config; stored into each appended block entry. */
let emoteChoice: string | null = DEFAULT_CONFIG.emote;
let overrideHint: string | null = null;
/** Theme captured for argument completions (they run without a context). */
let uiTheme: Theme | undefined;
let warned: string | undefined;
/** Autocomplete wrapper is installed once per process. */
let completionInstalled = false;
/** TUI reference captured from the editor factory, for transcript re-layout. */
let toneTui: TUI | undefined;

/** Rebuild custom entries so hidden/retired blocks drop their host-owned spacer line too. */
function invalidateTranscript(): void {
	if (!toneTui) return;
	toneTui.invalidate();
	toneTui.requestRender();
}

/** `/tone <argument>` prefix from the line before the cursor, or undefined. */
function toneArgumentOf(lines: string[], cursorLine: number, cursorCol: number): string | undefined {
	const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
	const trimmed = before.trimStart();
	if (!trimmed.startsWith("/tone ")) return undefined;
	return trimmed.slice(6);
}

function installToneCompletion(ui: ExtensionContext["ui"]): void {
	if (completionInstalled) return;
	completionInstalled = true;
	ui.addAutocompleteProvider(provider => {
		const wrapped: AutocompleteProvider = {
			triggerCharacters: provider.triggerCharacters,
			shouldTriggerFileCompletion: provider.shouldTriggerFileCompletion
				? (lines, cursorLine, cursorCol) => provider.shouldTriggerFileCompletion!(lines, cursorLine, cursorCol)
				: undefined,
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const argument = toneArgumentOf(lines, cursorLine, cursorCol);
				if (argument !== undefined) {
					const marker = currentMarker(uiTheme);
					const items = toneArgumentCompletions(known, argument, current, marker);
					return items.length > 0 ? { items, prefix: argument } : null;
				}
				return provider.getSuggestions(lines, cursorLine, cursorCol, options);
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				const argument = toneArgumentOf(lines, cursorLine, cursorCol);
				if (argument && !argument.includes("/")) {
					const slash = item.value.indexOf("/");
					if (slash > 0) {
						const pack = item.value.slice(0, slash);
						if (pack.toLowerCase() !== argument.toLowerCase() && pack.toLowerCase().startsWith(argument.toLowerCase())) {
							const folderItem: AutocompleteItem = { ...item, value: `${pack}/`, label: `${pack}/` };
							return provider.applyCompletion(lines, cursorLine, cursorCol, folderItem, prefix);
						}
					}
				}
				return provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			},
		};
		return wrapped;
	});
}

type PatchableEditor = {
	applySelectedCompletion?: () => boolean;
	applyAutocompleteSuggestions?: (suggestions: { items: AutocompleteItem[]; prefix: string }, state: "regular" | "force") => void;
};

/** Reopen argument suggestions after Tab completes a `/tone` folder prefix, without a second frame. */
function installToneEditor(ui: ExtensionContext["ui"]): void {
	const existing = ui.getEditorComponent();
	if (existing && (existing as unknown as Record<string, unknown>).__toneRewriteEditor === true) return;
	const factory: NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>> = (tui, theme, keybindings) => {
		toneTui = tui;
		installCopyFrameFilter(tui);
		const editor = existing ? existing(tui, theme, keybindings) : new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
		const patchable = editor as typeof editor & PatchableEditor;
		const original = patchable.applySelectedCompletion;
		if (typeof original === "function") {
			patchable.applySelectedCompletion = () => {
				const before = editor.getText();
				const applied = original.call(editor);
				if (applied) {
					const after = editor.getText();
					const trimmed = after.trimStart();
					if (after !== before && /^\s*\/tone\s+[^/\s]+\/\s*$/.test(after) && trimmed.startsWith("/tone ")) {
						const prefix = trimmed.slice(6);
						const marker = currentMarker(uiTheme);
						const items = toneArgumentCompletions(known, prefix, current, marker);
						// Populate the menu synchronously: the TUI renders right after the key event,
						// so an async requestAutocomplete here would paint an empty frame first.
						if (items.length > 0) patchable.applyAutocompleteSuggestions?.({ items, prefix }, "regular");
					}
				}
				return applied;
			};
		}
		return editor;
	};
	(factory as unknown as Record<string, unknown>).__toneRewriteEditor = true;
	ui.setEditorComponent(factory);
}

function notifyOnce(ctx: ExtensionContext, text: string): void {
	if (text !== warned) ctx.ui.notify(text, "warning");
	warned = text;
}

function textOf(message: AssistantMessage): string {
	const parts = Array.isArray(message.content) ? message.content : [];
	return parts.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** Language of recent conversation: latest text plus the last few user/assistant messages. */
function conversationLanguage(ctx: ExtensionContext, fallback: string): string | undefined {
	const parts: string[] = [fallback.slice(0, 4000)];
	const entries = ctx.sessionManager.getBranch();
	for (let index = entries.length - 1; index >= 0 && parts.length < 5; index--) {
		const entry = entries[index];
		if (entry.type !== "message") continue;
		if (entry.message.role !== "user" && entry.message.role !== "assistant") continue;
		const content = entry.message.content;
		const text = typeof content === "string"
			? content
			: Array.isArray(content)
				? content.map(part => (part.type === "text" ? part.text : "")).join("")
				: "";
		if (text.trim()) parts.push(text.slice(0, 4000));
	}
	return detectLanguage(parts.join("\n"));
}

const hasAuth = (ctx: ExtensionContext, model: Model<any>): boolean => ctx.modelRegistry.hasConfiguredAuth(model);

/** Copy persisted config into extension runtime state. */
function applyConfig(config: Config): void {
	minChars = config.minChars;
	current = config.tone;
	providerChoice = config.provider;
	providerModel = config.model;
	emoteChoice = config.emote;
	overrideHint = config.overrideHint;
}

/** Save a config update and keep runtime state in sync. */
async function saveConfigAndApply(config: Config): Promise<void> {
	await saveConfig(config);
	applyConfig(config);
}

/** Read config for a command; a broken file is reported rather than overwritten. */
async function readConfigForCommand(ctx: ExtensionContext): Promise<Config | undefined> {
	try {
		return await readConfig();
	} catch (error) {
		ctx.ui.notify(`Tone: cannot read config: ${(error as Error).message}`, "warning");
		return undefined;
	}
}

/** Localized accent-colored current-choice marker. */
function currentMarker(theme: Theme | undefined): string {
	const label = localize("【当前】", "[current]");
	return theme ? theme.fg("accent", label) : label;
}

/** Available chat models for one provider, deduplicated by model id. */
function providerModels(ctx: ExtensionContext, provider: string): Model<any>[] {
	const lower = provider.toLowerCase();
	const seen = new Set<string>();
	const models: Model<any>[] = [];
	for (const model of ctx.modelRegistry.getModelsOfType("chat")) {
		if (model.provider.toLowerCase() !== lower || seen.has(model.id) || !hasAuth(ctx, model)) continue;
		seen.add(model.id);
		models.push(model);
	}
	return models;
}

async function knownProviderIds(ctx: ExtensionContext): Promise<Set<string>> {
	const ids = new Set<string>(await modelConfigProviders());
	for (const model of ctx.modelRegistry.getModelsOfType("chat")) ids.add(model.provider);
	return ids;
}

function authenticatedProviderIds(ctx: ExtensionContext): string[] {
	const ids = new Set<string>();
	for (const model of ctx.modelRegistry.getModelsOfType("chat")) {
		if (hasAuth(ctx, model)) ids.add(model.provider);
	}
	for (const id of ctx.modelRegistry.getRegisteredProviderIds()) ids.add(id);
	return [...ids];
}

function splitModelString(value: string, known: Set<string>, preferredProvider?: string): { provider?: string; modelId: string } {
	const trimmed = value.trim();
	if (!trimmed) return { modelId: "" };
	for (const separator of ["/", ":"]) {
		const index = trimmed.indexOf(separator);
		if (index <= 0) continue;
		const head = trimmed.slice(0, index);
		const rest = trimmed.slice(index + 1).trim();
		if (!rest) continue;
		if (known.has(head) || (preferredProvider && head.toLowerCase() === preferredProvider.toLowerCase())) {
			return { provider: head, modelId: rest };
		}
	}
	return { modelId: trimmed };
}

function modelOnProvider(ctx: ExtensionContext, provider: string, preferredId?: string): Model<any> | undefined {
	const lower = provider.toLowerCase();
	const candidates = ctx.modelRegistry.getModelsOfType("chat").filter(model => model.provider.toLowerCase() === lower);
	if (preferredId) {
		const exact = candidates.find(model => model.id === preferredId);
		if (exact && hasAuth(ctx, exact)) return exact;
	}
	if (ctx.model && ctx.model.provider.toLowerCase() === lower && hasAuth(ctx, ctx.model)) return ctx.model;
	return candidates.find(model => hasAuth(ctx, model));
}

async function resolveSubagentModel(ctx: ExtensionContext): Promise<{ model: Model<any> | undefined; configured: boolean }> {
	const target = await readSubagentTarget(ctx.cwd, ctx.isProjectTrusted());
	const known = await knownProviderIds(ctx);
	let provider = target.provider;
	const split = target.model ? splitModelString(target.model, known, provider) : { modelId: "" };
	if (split.provider) provider = split.provider;
	const modelId = split.modelId && split.modelId.toLowerCase() !== "inherit" ? split.modelId : undefined;
	if (provider) {
		const model = modelOnProvider(ctx, provider, modelId ?? ctx.model?.id);
		if (model) return { model, configured: true };
	}
	if (modelId) {
		const matches = ctx.modelRegistry.getModelsOfType("chat")
			.filter(model => model.id === modelId && hasAuth(ctx, model));
		const model = matches.find(item => item.provider === ctx.model?.provider) ?? matches[0];
		if (model) return { model, configured: true };
	}
	if (ctx.model && hasAuth(ctx, ctx.model)) return { model: ctx.model, configured: false };
	return { model: undefined, configured: false };
}

async function resolveRewriteModel(
	ctx: ExtensionContext,
	choice: string,
	modelChoice: string | null = null,
): Promise<Model<any> | undefined> {
	const normalized = choice.trim().toLowerCase();
	if (normalized === PROVIDER_CURRENT) return ctx.model && hasAuth(ctx, ctx.model) ? ctx.model : undefined;
	if (normalized === PROVIDER_SUBAGENT) return (await resolveSubagentModel(ctx)).model;
	return modelOnProvider(ctx, choice, modelChoice ?? ctx.model?.id);
}

export default function toneExtension(pi: ExtensionAPI): void {
	// Workers spawned by a subagent already answer on their own behalf.
	if (process.env.PI_SUBAGENT_TOKEN) return;

	// The styled reply is a custom entry, not a message: no context, no `/tree` noise.
	// Its renderer draws the block — live while the rewrite streams, clickable afterwards.
	pi.registerEntryRenderer<BlockData>(BLOCK_TYPE, renderBlock);

	async function resolve(ctx: ExtensionContext): Promise<void> {
		active = undefined;
		current = null;
		uiTheme = ctx.ui.theme;
		try {
			const config = await readConfig();
			applyConfig(config);
			// Load tones even when the tone is off, so `/tone` argument completion stays populated.
			const { tones, broken } = await loadTones(toneDirs(ctx.cwd, ctx.isProjectTrusted()));
			if (broken.length > 0) notifyOnce(ctx, `Tone: cannot read ${broken.join("; ")}`);
			known = tones;
			if (isOff(config.tone)) return;
			active = findTone(tones, config.tone as string);
			if (!active) {
				notifyOnce(ctx, `Tone "${config.tone}" not found. Run /tone to pick one.`);
				return;
			}
			current = toneId(active);
			warned = undefined;
		} catch (error) {
			notifyOnce(ctx, `Tone: ${(error as Error).message}`);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		usedThisRun = false;
		resetViewState();
		// Replay deletion markers so a resumed session does not show removed blocks.
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== REMOVED_TYPE) continue;
			const id = (entry.data as { id?: unknown } | undefined)?.id;
			if (typeof id === "string") markHidden(id);
		}
		try {
			await releaseBundledTones();
		} catch (error) {
			notifyOnce(ctx, `Tone: cannot release bundled tones: ${(error as Error).message}`);
		}
		await resolve(ctx);
		if (ctx.mode === "tui") {
			installToneCompletion(ctx.ui);
			installToneEditor(ctx.ui);
		}
	});

	pi.on("before_agent_start", async (event, ctx) => {
		// Runs started by extensions (custom messages) must not re-arm the guard,
		// or the restyle continuation would restyle itself forever.
		if (event.messageType !== "user") return;
		usedThisRun = false;
		await resolve(ctx);
	});

	// A queued or steering prompt does not start a new run, so the guard also
	// re-arms per human message rather than per run. Our own markers are custom
	// role, not user, so they cannot re-arm it by accident.
	pi.on("message_start", event => {
		if (event.message.role === "user") usedThisRun = false;
	});

	async function runRewrite(
		ctx: ExtensionContext,
		model: NonNullable<ExtensionContext["model"]>,
		text: string,
		tone: Tone,
	): Promise<void> {
		// The block goes up before the request does, so the wait is watchable: the draft
		// entry is appended empty and the stream below fills the same component. The
		// finished entry is appended on top, which makes the draft drop out.
		const token = beginLive();
		const statusLabel = `${blockTitle(emoteChoice, overrideHint)} ${localize("改写中…", "Rewriting…")}`;
		let phase: "running" | "aborted" | "failed" | "empty" = "running";
		try {
			pi.appendEntry<BlockData>(BLOCK_TYPE, { tone: toneId(tone), text: "", draft: token, emote: emoteChoice, overrideHint });
			ctx.ui.setStatus(STATUS_KEY, statusLabel);
			ctx.ui.setWorkingMessage(`${statusLabel} (${keyText("app.interrupt")} ${localize("取消", "cancel")})`);

			const language = conversationLanguage(ctx, text);
			const stream = ctx.modelRegistry.streamSimple(model, buildRequest(text, tone, language), {
				signal: ctx.signal,
				cacheRetention: "none",
			});
			for await (const part of stream) {
				if (part.type !== "text_delta") continue;
				appendLive(token, part.delta);
				// The extension stream is outside the agent event loop, so nothing else
				// schedules a TUI frame; a status update forces requestRender each delta.
				ctx.ui.setStatus(STATUS_KEY, statusLabel);
			}

			const response = await stream.result();
			if (response.stopReason === "aborted" || ctx.signal?.aborted) {
				phase = "aborted";
				return;
			}
			if (response.stopReason === "error") throw new Error(response.errorMessage ?? "request failed");

			const styled = extractText(response);
			if (!styled) {
				phase = "empty";
				return;
			}
			pi.appendUsage({ kind: "tone_rewrite", provider: model.provider, model: model.id, usage: response.usage });
			pi.appendEntry<BlockData>(BLOCK_TYPE, { tone: toneId(tone), text: styled, emote: emoteChoice, overrideHint });
		} catch (error) {
			if (ctx.signal?.aborted) phase = "aborted";
			else {
				phase = "failed";
				notifyOnce(ctx, `Tone: ${(error as Error).message}`);
			}
		} finally {
			ctx.ui.setWorkingMessage(undefined);
			ctx.ui.setStatus(STATUS_KEY, undefined);
			if (phase === "running") {
				completeLive(token);
				invalidateTranscript();
			} else {
				// Persist partial text and phase as a final block so a resumed session keeps it.
				const partial = settleLive(token, phase) ?? "";
				pi.appendEntry<BlockData>(BLOCK_TYPE, { tone: toneId(tone), text: partial, phase, emote: emoteChoice, overrideHint });
				completeLive(token);
				invalidateTranscript();
			}
		}
	}

	pi.on("turn_end", async (event, ctx) => {
		if (!active || usedThisRun) return;
		// Custom entries only reach the screen through a TUI renderer.
		if (ctx.mode !== "tui") return;
		if (event.outcome !== "completed" || event.toolResults.length > 0) return;
		if (event.message.role !== "assistant") return;

		const text = textOf(event.message as AssistantMessage);
		if (text.trim().length < minChars) return;

		const model = await resolveRewriteModel(ctx, providerChoice, providerModel);
		if (!model) return;

		usedThisRun = true;
		await runRewrite(ctx, model, text, active);
	});

	pi.registerCommand("tone", {
		description: "Choose the tone replies are rewritten into after the fact",
		getArgumentCompletions: prefix => {
			const marker = currentMarker(uiTheme);
			// Parsing the query from the full argument is unnecessary: Pi passes the argument prefix.
			const items = toneArgumentCompletions(known, prefix, current, marker);
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim();
			const { tones, broken } = await loadTones(toneDirs(ctx.cwd, ctx.isProjectTrusted()));
			known = tones;
			for (const file of broken) ctx.ui.notify(`Cannot read tone ${file}.`, "warning");

			const config = await readConfigForCommand(ctx);
			if (!config) return;

			let name = arg;
			const folder = name.replace(/\/+$/, "");
			const folderTones = name && !isOff(name) && !findTone(tones, name)
				? tones.filter(tone => tone.pack?.toLowerCase() === folder.toLowerCase())
				: [];
			if (!name || folderTones.length > 0) {
				const theme = ctx.ui.theme;
				const marker = currentMarker(theme);
				const offLabel = localize("只保留原始回复，不重写", "plain replies, no rewrite");
				if (!ctx.hasUI) {
					ctx.ui.notify(`Tone: ${config.tone ?? "off"}. Usage: /tone <name|off>.`, "warning");
					return;
				}
				const choices = folderTones.length > 0 ? folderTones : tones;
				const rows = [
					{ value: "off", name: "off", description: offLabel, isCurrent: config.tone === null },
					...choices.map(tone => ({
						value: toneId(tone),
						name: toneId(tone),
						description: tone.description,
						isCurrent: toneId(tone).toLowerCase() === (config.tone ?? "").toLowerCase(),
					})),
				];
				const markerWidth = visibleWidth(marker);
				const nameWidth = Math.max(...rows.map(row => visibleWidth(row.name) + (row.isCurrent ? markerWidth : 0)));
				const options = rows.map(row => {
					const pad = " ".repeat(Math.max(0, nameWidth - visibleWidth(row.name) - (row.isCurrent ? markerWidth : 0)));
					return {
						value: row.value,
						label: `${row.isCurrent ? marker : ""}${row.name}${pad}  ${row.description}`,
					};
				});
				const currentTone = config.tone ? findTone(tones, config.tone) : undefined;
				const sourceDir = currentTone?.sourceDir ?? userTonesDir();
				const title = `${folderTones.length > 0 ? `Tone (${folder})` : "Tone"} · ${sourceDir}`;
				const picked = await ctx.ui.select(title, options.map(option => option.label));
				name = options.find(option => option.label === picked)?.value ?? "";
				if (!name) return;
			}

			if (isOff(name)) {
				await saveConfigAndApply({ ...config, tone: null });
				active = undefined;
				ctx.ui.notify("Tone off. Replies are plain again.", "info");
				return;
			}

			const tone = findTone(tones, name);
			if (!tone) {
				ctx.ui.notify(`No tone named "${name}". Run /tone to pick one.`, "warning");
				return;
			}

			const id = toneId(tone);
			await saveConfigAndApply({ ...config, tone: id });
			current = id;
			active = tone;
			ctx.ui.notify(`Tone: ${id}. Applies from the next reply.`, "info");
		},
	});

	pi.registerCommand("tone:minchar", {
		description: "Leave replies shorter than N characters alone",
		handler: async (args, ctx) => {
			const raw = args.trim();
			const config = await readConfigForCommand(ctx);
			if (!config) return;
			if (!raw) {
				ctx.ui.notify(`Replies shorter than ${config.minChars} chars are left alone. Usage: /tone:minchar <n>.`, "info");
				return;
			}
			const parsed = Number(raw);
			if (!Number.isFinite(parsed) || parsed < 0) {
				ctx.ui.notify("minChars needs a non-negative number.", "warning");
				return;
			}
			const value = Math.round(parsed);
			await saveConfigAndApply({ ...config, minChars: value });
			ctx.ui.notify(`Replies shorter than ${value} chars are left alone.`, "info");
		},
	});

	pi.registerCommand("tone:provider", {
		description: "Choose the provider used for tone rewrites",
		handler: async (args, ctx) => {
			const config = await readConfigForCommand(ctx);
			if (!config) return;
			const modelProviders = await modelConfigProviders();
			const extraProviders = authenticatedProviderIds(ctx)
				.filter(provider => !modelProviders.some(item => item.toLowerCase() === provider.toLowerCase()))
				.sort((a, b) => a.localeCompare(b));
			const providers = [...modelProviders, ...extraProviders];
			const fromModelsConfig = new Set(modelProviders.map(item => item.toLowerCase()));
			let value = args.trim();
			let requestedModel: string | undefined;

			// Support `/tone:provider <provider>/<model>` directly.
			if (value && value.toLowerCase() !== PROVIDER_CURRENT && value.toLowerCase() !== PROVIDER_SUBAGENT) {
				const slash = value.indexOf("/");
				if (slash > 0) {
					const head = value.slice(0, slash);
					const rest = value.slice(slash + 1).trim();
					if (rest && providers.some(provider => provider.toLowerCase() === head.toLowerCase())) {
						value = head;
						requestedModel = rest;
					}
				}
			}

			if (!value) {
				if (!ctx.hasUI) {
					ctx.ui.notify(`Tone provider: ${config.provider}. Usage: /tone:provider <current|subagent|provider>.`, "info");
					return;
				}
				const theme = ctx.ui.theme;
				const marker = currentMarker(theme);
				const currentLabel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no current model";
				const subagent = await resolveSubagentModel(ctx);
				const subagentLabel = subagent.model
					? `${subagent.model.provider}/${subagent.model.id}${subagent.configured ? "" : " (inherit)"}`
					: "unavailable";
				const options = [
					{ value: PROVIDER_CURRENT, label: `${config.provider === PROVIDER_CURRENT ? marker : ""}current — ${localize("当前对话", "current conversation")} (${currentLabel})` },
					{ value: PROVIDER_SUBAGENT, label: `${config.provider === PROVIDER_SUBAGENT ? marker : ""}subagent — subagent (${subagentLabel})` },
					...providers.map(provider => {
						const configuredModel = config.provider.toLowerCase() === provider.toLowerCase() ? config.model : null;
						const modelId = configuredModel ?? modelOnProvider(ctx, provider, ctx.model?.id)?.id;
						const modelLabel = modelId ? ` (${modelId})` : " (no available model)";
						const source = fromModelsConfig.has(provider.toLowerCase()) ? "models.json" : "Pi";
						return { value: provider, label: `${config.provider.toLowerCase() === provider.toLowerCase() ? marker : ""}${provider} — ${source}${modelLabel}` };
					}),
				];
				const picked = await ctx.ui.select("Tone provider", options.map(option => option.label));
				value = options.find(option => option.label === picked)?.value ?? "";
				if (!value) return;
			}

			let chosen: string | undefined;
			const lower = value.toLowerCase();
			if (lower === PROVIDER_CURRENT) chosen = PROVIDER_CURRENT;
			else if (lower === PROVIDER_SUBAGENT) chosen = PROVIDER_SUBAGENT;
			else chosen = providers.find(provider => provider.toLowerCase() === lower);
			if (!chosen) {
				ctx.ui.notify(`No provider named "${value}". Choose current, subagent, or one of: ${providers.join(", ") || "(none configured)"}.`, "warning");
				return;
			}

			let model: Model<any> | undefined;
			let chosenModel: string | null = null;
			if (chosen === PROVIDER_CURRENT) {
				model = ctx.model && hasAuth(ctx, ctx.model) ? ctx.model : undefined;
			} else if (chosen === PROVIDER_SUBAGENT) {
				model = (await resolveSubagentModel(ctx)).model;
			} else {
				const models = providerModels(ctx, chosen);
				if (models.length === 0) {
					ctx.ui.notify(`Tone provider "${chosen}" has no available model.`, "warning");
					return;
				}
				const configuredModel = config.provider.toLowerCase() === chosen.toLowerCase() ? config.model : null;
				const preferred = requestedModel
					?? configuredModel
					?? (ctx.model?.provider.toLowerCase() === chosen.toLowerCase() ? ctx.model.id : undefined)
					?? models[0].id;

				if (requestedModel) {
					const exact = models.find(item => item.id === requestedModel);
					if (!exact) {
						ctx.ui.notify(`Model "${requestedModel}" not found on provider "${chosen}".`, "warning");
						return;
					}
					chosenModel = exact.id;
					model = exact;
				} else if (ctx.hasUI) {
					const theme = ctx.ui.theme;
					const marker = currentMarker(theme);
					const markedId = configuredModel
						?? (ctx.model?.provider.toLowerCase() === chosen.toLowerCase() ? ctx.model.id : undefined);
					const options = models.map(item => ({
						value: item.id,
						label: `${item.id === markedId ? marker : ""}${item.id}`,
					}));
					const picked = await ctx.ui.select(`Tone model (${chosen})`, options.map(option => option.label));
					const pickedId = options.find(option => option.label === picked)?.value;
					if (!pickedId) return;
					chosenModel = pickedId;
					model = models.find(item => item.id === pickedId);
				} else {
					model = modelOnProvider(ctx, chosen, preferred);
					chosenModel = model?.id ?? null;
				}
			}

			if (!model) {
				ctx.ui.notify(`Tone provider "${chosen}" has no available model.`, "warning");
				return;
			}

			const savedModel = chosen === PROVIDER_CURRENT || chosen === PROVIDER_SUBAGENT ? null : chosenModel;
			await saveConfigAndApply({ ...config, provider: chosen, model: savedModel });
			ctx.ui.notify(`Tone provider: ${chosen} (${model.provider}/${model.id}). Applies from the next rewrite.`, "info");
		},
	});

	pi.registerCommand("tone:rewrite", {
		description: "Rewrite the last reply again with the current tone (replaces the old block)",
		handler: async (_args, ctx) => {
			// Only the active branch counts: after /tree navigation, entries from other
			// branches (including the pre-switch reply) are still in the session file.
			const entries = ctx.sessionManager.getBranch();

			// Last assistant message on the active branch is the canonical answer of the last round.
			let text: string | undefined;
			let assistantIndex = -1;
			for (let index = entries.length - 1; index >= 0; index--) {
				const entry = entries[index];
				if (entry.type !== "message" || entry.message.role !== "assistant") continue;
				const body = extractText(entry.message as AssistantMessage);
				if (body) {
					text = body;
					assistantIndex = index;
					break;
				}
			}
			if (!text) {
				ctx.ui.notify("Tone: no previous reply to rewrite.", "warning");
				return;
			}

			const config = await readConfigForCommand(ctx);
			if (!config) return;
			if (isOff(config.tone)) {
				ctx.ui.notify("Tone is off. Pick one with /tone first.", "warning");
				return;
			}
			const { tones, broken } = await loadTones(toneDirs(ctx.cwd, ctx.isProjectTrusted()));
			known = tones;
			for (const file of broken) ctx.ui.notify(`Cannot read tone ${file}.`, "warning");
			const tone = findTone(tones, config.tone as string);
			if (!tone) {
				ctx.ui.notify(`Tone "${config.tone}" not found. Run /tone to pick one.`, "warning");
				return;
			}
			applyConfig(config);
			current = toneId(tone);
			active = tone;

			const model = await resolveRewriteModel(ctx, config.provider, config.model);
			if (!model) {
				ctx.ui.notify("Tone: no model available to rewrite with.", "warning");
				return;
			}

			// Delete the old rewrite block(s) of this round before adding the new one.
			for (let index = assistantIndex + 1; index < entries.length; index++) {
				const entry = entries[index];
				if (entry.type !== "custom" || entry.customType !== BLOCK_TYPE) continue;
				hideBlock(entry.id);
				pi.appendEntry(REMOVED_TYPE, { id: entry.id });
			}
			invalidateTranscript();

			await runRewrite(ctx, model, text, tone);
		},
	});
}
