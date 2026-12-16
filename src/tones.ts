import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export interface ToneVariant {
	/** Lowercase language folder name, e.g. `zh-cn`, `en`; empty for loose files. */
	language: string;
	/** Folder annotation from the path, e.g. `builtin` or `zcf`; empty for loose files. */
	pack?: string;
	name: string;
	description: string;
	prompt: string;
}

export interface Tone {
	name: string;
	description: string;
	prompt: string;
	/** Folder annotation shown in the /tone picker, e.g. `builtin`. */
	pack?: string;
	/** Root tones directory this tone was loaded from. */
	sourceDir?: string;
	/** All loaded language variants of this tone; optional for hand-built Tone values. */
	variants?: ToneVariant[];
}

export interface Config {
	tone: string | null;
	minChars: number;
	/** `current`, `subagent`, or an explicit provider id. */
	provider: string;
	/** Explicit model id when `provider` is neither `current` nor `subagent`; null means auto-pick. */
	model: string | null;
	/** Emoji prefix for the rewrite block title; null/empty string omits the emoji. */
	emote: string | null;
	/** Custom title label replacing the localized default (`语气重写` / `Tone rewrite`); null uses the default. */
	overrideHint: string | null;
}

export interface SubagentTarget {
	provider?: string;
	model?: string;
}

export const OFF = "off";
export const PROVIDER_CURRENT = "current";
export const PROVIDER_SUBAGENT = "subagent";
export const DEFAULT_EMOTE = "🎀";
export const PRESETS = fileURLToPath(new URL("./tones/", import.meta.url));
export const DEFAULT_CONFIG: Config = {
	tone: "builtin/catgirl",
	minChars: 80,
	provider: PROVIDER_CURRENT,
	model: null,
	emote: DEFAULT_EMOTE,
	overrideHint: null,
};

export const configPath = (): string => join(dataDir(), "config.json");
export const dataDir = (): string => join(getAgentDir(), "extensions", "pi-tone-rewrite");
export const userTonesDir = (): string => join(dataDir(), "tones");

/** User tones first, then project tones (trusted only); presets are released into userTonesDir. */
export function toneDirs(cwd: string, trusted: boolean): string[] {
	return [
		userTonesDir(),
		...(trusted ? [join(cwd, ".pi", "tones")] : []),
	];
}

export const isOff = (name: string | null | undefined): boolean =>
	name === null || name === undefined || name.trim().toLowerCase() === OFF;

/**
 * Stable tone id: `<pack>/<name>` when the file lives in a pack folder (e.g. `builtin/catgirl`),
 * otherwise the bare name. Separate packs may carry tones with the same file/name, so identity
 * always includes the pack; the name alone stays a legacy/fallback alias.
 */
export const toneId = (tone: Pick<Tone, "name" | "pack">): string =>
	tone.pack ? `${tone.pack}/${tone.name}` : tone.name;

/** Language folder name, e.g. `zh-CN`, `en`, `ja-JP`. */
const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;

function normalizeTag(raw: string | undefined): string | undefined {
	if (!raw) return undefined;
	// LANGUAGE may hold a colon-separated priority list; take its first usable tag.
	for (const part of raw.split(":")) {
		const tag = part.split(/[.@]/)[0].trim().replace(/_/g, "-").toLowerCase();
		if (!tag || /^(c|posix)$/.test(tag)) continue;
		if (LANGUAGE_TAG.test(tag)) return tag;
		// Tags like `zh-Hans-CN` are valid locales even if the regex above is strict;
		// split off subtags and accept when the primary subtag is a language code.
		const primary = tag.split("-")[0];
		if (/^[a-z]{2,3}$/.test(primary)) return tag;
	}
	return undefined;
}

/** Detect the user's system language from env vars, then from the OS/ICU locale. */
export function systemLanguage(): string | undefined {
	for (const key of ["LC_ALL", "LC_MESSAGES", "LANGUAGE", "LANG"]) {
		const tag = normalizeTag(process.env[key]);
		if (tag) return tag;
	}
	try {
		const tag = normalizeTag(Intl.DateTimeFormat().resolvedOptions().locale);
		if (tag) return tag;
	} catch {
		// Intl may be unavailable in stripped environments.
	}
	return undefined;
}

function orderFromTag(tag: string | undefined, fallbacks: string[]): string[] {
	const order: string[] = [];
	const add = (value: string): void => {
		if (value && !order.includes(value)) order.push(value);
	};
	if (tag) {
		add(tag);
		add(tag.split("-")[0]);
	}
	for (const fallback of fallbacks) add(fallback);
	return order;
}

/** Preferred language folders for display: system locale, then English fallback. */
export function languageOrder(): string[] {
	return orderFromTag(systemLanguage(), ["en"]);
}

/** Whether the UI copy should use Chinese, based on the system locale. */
export const isChineseSystem = (): boolean => systemLanguage()?.toLowerCase().startsWith("zh") ?? false;

/** Pick the Chinese or English UI string for the current system locale. */
export const localize = (zh: string, en: string): string => (isChineseSystem() ? zh : en);

/** Preferred languages for a conversation: detected language first, then English fallback. */
export function languageOrderFor(tag: string | undefined): string[] {
	return tag ? orderFromTag(tag, ["en"]) : languageOrder();
}

/**
 * Detect the dominant language of a chunk of conversation text.
 * Only needs to pick the right folder, so script counting is enough.
 */
export function detectLanguage(text: string): string | undefined {
	const counts = { han: 0, kana: 0, hangul: 0, latin: 0, cyrillic: 0, arabic: 0, devanagari: 0, thai: 0, hebrew: 0, greek: 0 };
	for (const char of text) {
		if (/\p{Script=Han}/u.test(char)) counts.han++;
		else if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(char)) counts.kana++;
		else if (/\p{Script=Hangul}/u.test(char)) counts.hangul++;
		else if (/\p{Script=Latin}/u.test(char)) counts.latin++;
		else if (/\p{Script=Cyrillic}/u.test(char)) counts.cyrillic++;
		else if (/\p{Script=Arabic}/u.test(char)) counts.arabic++;
		else if (/\p{Script=Devanagari}/u.test(char)) counts.devanagari++;
		else if (/\p{Script=Thai}/u.test(char)) counts.thai++;
		else if (/\p{Script=Hebrew}/u.test(char)) counts.hebrew++;
		else if (/\p{Script=Greek}/u.test(char)) counts.greek++;
	}
	if (counts.kana > 0 && counts.kana >= Math.max(2, counts.han * 0.1)) return "ja";
	if (counts.hangul > 0) return "ko";
	const others = counts.cyrillic + counts.arabic + counts.devanagari + counts.thai + counts.hebrew + counts.greek;
	if (counts.han > 0 && counts.han * 2 >= counts.latin) return "zh-cn";
	if (counts.latin > 0 && counts.latin >= others) return "en";
	if (others === 0) return undefined;
	if (counts.cyrillic === Math.max(counts.cyrillic, counts.arabic, counts.devanagari, counts.thai, counts.hebrew, counts.greek)) return "ru";
	if (counts.arabic === Math.max(counts.cyrillic, counts.arabic, counts.devanagari, counts.thai, counts.hebrew, counts.greek)) return "ar";
	if (counts.devanagari === Math.max(counts.cyrillic, counts.arabic, counts.devanagari, counts.thai, counts.hebrew, counts.greek)) return "hi";
	if (counts.thai === Math.max(counts.cyrillic, counts.arabic, counts.devanagari, counts.thai, counts.hebrew, counts.greek)) return "th";
	return undefined;
}

async function markdownFiles(dir: string, rel: string[] = []): Promise<{ path: string; rel: string[] }[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const files: { path: string; rel: string[] }[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...(await markdownFiles(path, [...rel, entry.name])));
		else if (entry.isFile() && entry.name.endsWith(".md")) files.push({ path, rel });
	}
	return files;
}

/** Lower wins: preferred language folder, then other language folders, then loose files. */
function languageRank(rel: string[], order: string[]): number {
	const dir = languageOf(rel);
	if (!dir) return 2000;
	const exact = order.indexOf(dir);
	if (exact !== -1) return exact;
	const primary = order.indexOf(dir.split("-")[0]);
	return primary !== -1 ? primary + 100 : 1000;
}

async function readTone(path: string, language: string, pack: string): Promise<ToneVariant> {
	const { frontmatter, body } = parseFrontmatter(await readFile(path, "utf8"));
	const name = typeof frontmatter.name === "string" && frontmatter.name.trim()
		? frontmatter.name.trim()
		: basename(path, ".md");
	const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
	return { language, pack, name, description, prompt: body };
}

/**
 * Language folder found in a file's relative path, lowercase, or empty for loose files.
 * A folder like `zcf` is only a weak candidate (3 letters, no region); a real locale slot
 * like `en` or `zh-CN` wins so directory names never masquerade as languages.
 */
function languageOf(rel: string[]): string {
	let weak = "";
	for (const part of rel) {
		const lower = part.toLowerCase();
		if (/^[a-z]{2}$/.test(lower) || /^[a-z]{2,3}-[a-z0-9]{2,8}(?:-[a-z0-9]{2,8})*$/.test(lower)) return lower;
		if (!weak && /^[a-z]{3}$/.test(lower)) weak = lower;
	}
	return weak;
}

/** Folder parts that are not the language folder, e.g. `builtin` from `builtin/zh-CN`. */
function packOf(rel: string[], language: string): string {
	return rel.filter(part => part.toLowerCase() !== language).join("/");
}

function pickVariant(variants: ToneVariant[], order: string[]): ToneVariant | undefined {
	for (const lang of order) {
		const exact = variants.find(variant => variant.language === lang);
		if (exact) return exact;
	}
	for (const lang of order) {
		const primary = lang.split("-")[0];
		const match = variants.find(variant => variant.language && variant.language.split("-")[0] === primary);
		if (match) return match;
	}
	const english = variants.find(variant => variant.language === "en" || variant.language.split("-")[0] === "en");
	if (english) return english;
	return variants.find(variant => !variant.language) ?? variants[0];
}

/** Prompt body in the first matching language variant. */
export function promptFor(tone: Tone, order: string[]): string {
	if (!tone.variants || tone.variants.length === 0) return tone.prompt;
	return pickVariant(tone.variants, order)?.prompt ?? tone.prompt;
}

function applyDisplay(tone: Tone, order: string[]): void {
	const variant = tone.variants && tone.variants.length > 0 ? pickVariant(tone.variants, order) : undefined;
	if (!variant) return;
	tone.name = variant.name;
	tone.description = variant.description;
	tone.prompt = variant.prompt;
	tone.pack = variant.pack;
}

const MANIFEST = ".bundled.json";

const hashOf = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

async function toneFiles(root: string, dir: string = root, rel: string[] = []): Promise<{ path: string; rel: string }[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const files: { path: string; rel: string }[] = [];
	for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...(await toneFiles(root, path, [...rel, entry.name])));
		else if (entry.isFile() && entry.name.endsWith(".md")) files.push({ path, rel: [...rel, entry.name].join("/") });
	}
	return files;
}

/**
 * Release bundled tones into the user directory and keep them in sync across updates.
 * Missing files are written; a released file is only overwritten when the user has not
 * edited it since the previous release, so user edits survive package updates.
 */
export async function syncBundledTones(source: string = PRESETS, target: string = userTonesDir(), packs?: string[]): Promise<void> {
	const allFiles = await toneFiles(source);
	const files = packs ? allFiles.filter(file => packs.some(pack => file.rel.startsWith(`${pack}/`))) : allFiles;
	if (files.length === 0) return;

	let previous: Record<string, string> = {};
	try {
		const raw = JSON.parse(await readFile(join(target, MANIFEST), "utf8")) as { files?: Record<string, string> };
		if (raw && typeof raw.files === "object" && raw.files !== null) previous = raw.files;
	} catch {
		// No manifest yet: first release.
	}

	const next: Record<string, string> = {};
	await mkdir(target, { recursive: true });
	for (const file of files) {
		const content = await readFile(file.path);
		const bundledHash = hashOf(content);
		next[file.rel] = bundledHash;

		const dest = join(target, ...file.rel.split("/"));
		let current: Buffer | undefined;
		try {
			current = await readFile(dest);
		} catch {
			// Missing in target: release it.
		}
		const shouldWrite = current === undefined
			|| (hashOf(current) === previous[file.rel] && hashOf(current) !== bundledHash);
		if (!shouldWrite) continue;
		await mkdir(dirname(dest), { recursive: true });
		await writeFile(dest, content);
	}
	await writeFile(join(target, MANIFEST), `${JSON.stringify({ files: next }, null, 2)}\n`);
}

/** Release only bundled `builtin` tones if needed (called at session start). */
export async function releaseBundledTones(): Promise<void> {
	await syncBundledTones(PRESETS, userTonesDir(), ["builtin"]);
}

export async function loadTones(dirs: string[]): Promise<{ tones: Tone[]; broken: string[] }> {
	const byName = new Map<string, Tone>();
	const broken: string[] = [];
	const order = languageOrder();
	for (const dir of dirs) {
		const files = await markdownFiles(dir);
		files.sort((a, b) => languageRank(a.rel, order) - languageRank(b.rel, order) || a.path.localeCompare(b.path));
		// One language wins per tone id inside a directory; later directories override earlier ones.
		const local = new Map<string, Tone>();
		for (const { path, rel } of files) {
			try {
				const variant = await readTone(path, languageOf(rel), packOf(rel, languageOf(rel)));
				if (!variant.prompt.trim()) throw new Error("empty tone");
				const key = toneId(variant).toLowerCase();
				let tone = local.get(key);
				if (!tone) {
					tone = { name: variant.name, description: variant.description, prompt: variant.prompt, sourceDir: dir, variants: [] };
					local.set(key, tone);
				}
				// Same language twice in one directory: the preferred/first file wins.
				if (!tone.variants!.some(existing => existing.language === variant.language)) tone.variants!.push(variant);
			} catch (error) {
				broken.push(`${path} (${(error as Error).message.split("\n")[0]})`);
			}
		}
		for (const [key, tone] of local) {
			applyDisplay(tone, order);
			byName.set(key, tone);
		}
	}
	return { tones: [...byName.values()], broken };
}

export interface ToneCompletion {
	value: string;
	label: string;
	description?: string;
}

/**
 * Argument completions for `/tone`. No standalone folder entries: tones complete by annotated
 * full path (`builtin/catgirl`) or by bare name; Tab on a folder prefix completes the folder.
 */
export function toneArgumentCompletions(
	tones: Tone[],
	prefix: string,
	active: string | null,
	marker = "",
): ToneCompletion[] {
	const query = prefix.trim();
	const lower = query.toLowerCase();
	const items: ToneCompletion[] = [];

	if ("off".startsWith(lower)) {
		items.push({ value: "off", label: `${active === null ? marker : ""}off` });
	}

	for (const tone of tones) {
		const display = toneId(tone);
		const full = display.toLowerCase();
		const base = tone.name.toLowerCase();
		if (query && !full.startsWith(lower) && !base.startsWith(lower)) continue;
		const activeLower = (active ?? "").toLowerCase();
		const current = full === activeLower || base === activeLower ? marker : "";
		items.push({
			value: display,
			label: `${current}${display}`,
			...(tone.description ? { description: tone.description } : {}),
		});
	}
	return items;
}

export const findTone = (tones: Tone[], name: string): Tone | undefined => {
	const key = name.trim().toLowerCase();
	const byId = tones.find(tone => toneId(tone).toLowerCase() === key);
	if (byId) return byId;
	// Backward compatibility: old configs stored just the bare tone name.
	return tones.find(tone => tone.name.toLowerCase() === key);
};

export async function readConfig(): Promise<Config> {
	let raw: string;
	try {
		raw = await readFile(configPath(), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return DEFAULT_CONFIG;
		throw error;
	}
	const value: unknown = JSON.parse(raw);
	const source = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
	const tone = typeof source.tone === "string" ? source.tone : DEFAULT_CONFIG.tone;
	const minChars = typeof source.minChars === "number" && Number.isFinite(source.minChars)
		? Math.max(0, Math.round(source.minChars))
		: DEFAULT_CONFIG.minChars;
	const rawProvider = typeof source.provider === "string" && source.provider.trim()
		? source.provider.trim()
		: DEFAULT_CONFIG.provider;
	const lowerProvider = rawProvider.toLowerCase();
	const provider = lowerProvider === PROVIDER_CURRENT
		? PROVIDER_CURRENT
		: lowerProvider === PROVIDER_SUBAGENT
			? PROVIDER_SUBAGENT
			: rawProvider;
	const model = typeof source.model === "string" && source.model.trim()
		? source.model.trim()
		: null;
	let emote: string | null;
	if (source.emote === undefined) emote = DEFAULT_CONFIG.emote;
	else if (source.emote === null) emote = null;
	else if (typeof source.emote === "string") emote = source.emote.trim() || null;
	else emote = DEFAULT_CONFIG.emote;
	const overrideHint = typeof source.overrideHint === "string" && source.overrideHint.trim()
		? source.overrideHint.trim()
		: null;
	return { tone: isOff(tone) ? null : tone, minChars, provider, model, emote, overrideHint };
}

export async function saveConfig(config: Config): Promise<void> {
	const path = configPath();
	await mkdir(dirname(path), { recursive: true });
	await writeFile(
		path,
		`${JSON.stringify({
			tone: config.tone ?? OFF,
			minChars: config.minChars,
			provider: config.provider || PROVIDER_CURRENT,
			model: config.model ?? null,
			emote: config.emote,
			overrideHint: config.overrideHint,
		}, null, 2)}\n`,
	);
}

async function readJsonObject(path: string): Promise<Record<string, unknown> | undefined> {
	try {
		const raw = await readFile(path, "utf8");
		const value: unknown = JSON.parse(raw);
		return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		return undefined;
	}
}

/** Provider ids declared in Pi's models.json (`providers` keys). */
export async function modelConfigProviders(): Promise<string[]> {
	const data = await readJsonObject(join(getAgentDir(), "models.json"));
	const providers = data?.providers;
	if (typeof providers !== "object" || providers === null || Array.isArray(providers)) return [];
	return Object.keys(providers as Record<string, unknown>);
}

/**
 * pi-subagents' default provider/model from Pi settings files (project wins when trusted).
 * Missing values mean that subagents inherit the parent conversation model/provider.
 */
export async function readSubagentTarget(cwd: string, trusted: boolean): Promise<SubagentTarget> {
	const files = [
		join(getAgentDir(), "settings.json"),
		...(trusted ? [join(cwd, ".pi", "settings.json")] : []),
	];
	let provider: string | undefined;
	let model: string | undefined;
	for (const file of files) {
		const data = await readJsonObject(file);
		const subagents = data?.subagents;
		if (typeof subagents !== "object" || subagents === null || Array.isArray(subagents)) continue;
		const settings = subagents as Record<string, unknown>;
		if ("defaultProvider" in settings) {
			provider = typeof settings.defaultProvider === "string" && settings.defaultProvider.trim()
				? settings.defaultProvider.trim()
				: undefined;
		}
		if ("defaultModel" in settings) {
			model = typeof settings.defaultModel === "string" && settings.defaultModel.trim()
				? settings.defaultModel.trim()
				: undefined;
		}
	}
	return { provider, model };
}
