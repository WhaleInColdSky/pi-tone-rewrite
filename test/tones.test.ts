import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
	configPath,
	DEFAULT_CONFIG,
	detectLanguage,
	findTone,
	isOff,
	languageOrderFor,
	loadTones,
	modelConfigProviders,
	OFF,
	PRESETS,
	PROVIDER_CURRENT,
	PROVIDER_SUBAGENT,
	promptFor,
	readConfig,
	readSubagentTarget,
	saveConfig,
	syncBundledTones,
	toneArgumentCompletions,
	toneDirs,
	toneId,
} from "../src/tones.ts";

const agentDir = await mkdtemp(join(tmpdir(), "pi-tone-rewrite-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => assert.ok(configPath().startsWith(agentDir)));

test("ships presets that actually carry instructions", async () => {
	const { tones, broken } = await loadTones([PRESETS]);
	assert.deepEqual(broken, []);
	assert.deepEqual(
		tones.map(tone => tone.name).sort(),
		["catgirl", "engineer", "no-fluff"].sort(),
	);
	for (const tone of tones) {
		assert.ok(tone.description.length > 0, `${tone.name} needs a description`);
		assert.ok(tone.prompt.trim().length > 50, `${tone.name} needs a real body`);
	}
});

test("strips frontmatter out of the prompt body", async () => {
	const catgirl = findTone((await loadTones([PRESETS])).tones, "catgirl");
	assert.ok(catgirl);
	assert.ok(!catgirl.prompt.includes("name:"));
	assert.ok(!catgirl.prompt.includes("description:"));
});

test("matches tone names case-insensitively and trims", async () => {
	const { tones } = await loadTones([PRESETS]);
	assert.ok(findTone(tones, " Catgirl "));
	assert.ok(findTone(tones, " BUILTIN/catgirl "));
	assert.equal(findTone(tones, "nope"), undefined);
});

test("keeps tones with the same name in different packs separate", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-tone-rewrite-tones-"));
	for (const [pack, body] of [["builtin", "内置猫娘提示词。"], ["custom", "自定义猫娘提示词。"]] as const) {
		const dir = join(root, pack, "zh-CN");
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "catgirl.md"), `---\nname: catgirl\ndescription: ${pack}\n---\n\n${body}\n`);
	}
	const { tones } = await loadTones([root]);
	assert.deepEqual(tones.map(toneId).sort(), ["builtin/catgirl", "custom/catgirl"]);
	assert.equal(promptFor(findTone(tones, "builtin/catgirl")!, languageOrderFor("zh-cn")), "内置猫娘提示词。");
	assert.equal(promptFor(findTone(tones, "custom/catgirl")!, languageOrderFor("zh-cn")), "自定义猫娘提示词。");
	assert.ok(findTone(tones, "builtin/catgirl") !== findTone(tones, "custom/catgirl"));
});

test("ignores missing preset directories", async () => {
	assert.deepEqual((await loadTones([join(agentDir, "nope")])).tones, []);
});

test("loads tones recursively and picks the session language", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-tone-rewrite-tones-"));
	const zh = join(root, "pack", "zh-CN");
	const en = join(root, "pack", "en");
	await mkdir(zh, { recursive: true });
	await mkdir(en, { recursive: true });
	await writeFile(join(zh, "demo.md"), "---\nname: demo\ndescription: 中文\n---\n\n中文提示词，放得足够长以通过检查。\n");
	await writeFile(join(en, "demo.md"), "---\nname: demo\ndescription: English\n---\n\nEnglish prompt body, long enough to pass.\n");

	const previous = process.env.LANG;
	try {
		process.env.LANG = "zh_CN.UTF-8";
		const zhTone = findTone((await loadTones([root])).tones, "demo");
		assert.ok(zhTone?.prompt.includes("中文提示词"));
		assert.equal(zhTone?.sourceDir, root);

		process.env.LANG = "en_US.UTF-8";
		const enTone = findTone((await loadTones([root])).tones, "demo");
		assert.ok(enTone?.prompt.includes("English prompt"));
	} finally {
		if (previous === undefined) delete process.env.LANG;
		else process.env.LANG = previous;
	}
});

test("detects the conversation language from its text", () => {
	assert.equal(detectLanguage("先把结论写在第一行，然后再解释。"), "zh-cn");
	assert.equal(detectLanguage("Put the conclusion first, then explain."), "en");
	assert.equal(detectLanguage("結論を最初に書きます。"), "ja");
	assert.equal(detectLanguage("12345"), undefined);
});

test("selects the tone prompt by conversation language, independent of display language", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-tone-rewrite-tones-"));
	const zh = join(root, "pack", "zh-CN");
	const en = join(root, "pack", "en");
	await mkdir(zh, { recursive: true });
	await mkdir(en, { recursive: true });
	await writeFile(join(zh, "demo.md"), "---\nname: demo\ndescription: 中文\n---\n\n中文提示词。\n");
	await writeFile(join(en, "demo.md"), "---\nname: demo\ndescription: English\n---\n\nEnglish prompt body.\n");

	const previous = process.env.LANG;
	try {
		process.env.LANG = "zh_CN.UTF-8";
		const tone = findTone((await loadTones([root])).tones, "demo");
		assert.ok(tone);
		assert.equal(tone.description, "中文");
		assert.equal(promptFor(tone, languageOrderFor("en")), "English prompt body.");
		assert.equal(promptFor(tone, languageOrderFor("zh-cn")), "中文提示词。");
	} finally {
		if (previous === undefined) delete process.env.LANG;
		else process.env.LANG = previous;
	}
});

test("releases bundled tones and refreshes unmodified files without clobbering edits", async () => {
	const source = await mkdtemp(join(tmpdir(), "pi-tone-rewrite-src-"));
	const target = await mkdtemp(join(tmpdir(), "pi-tone-rewrite-dst-"));
	const dir = join(source, "builtin", "zh-CN");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "a.md"), "v1 a");
	await writeFile(join(dir, "b.md"), "v1 b");

	await syncBundledTones(source, target);
	assert.equal(await readFile(join(target, "builtin", "zh-CN", "a.md"), "utf8"), "v1 a");
	assert.equal(await readFile(join(target, "builtin", "zh-CN", "b.md"), "utf8"), "v1 b");

	await writeFile(join(target, "builtin", "zh-CN", "b.md"), "user edit");
	await writeFile(join(dir, "a.md"), "v2 a");
	await writeFile(join(dir, "b.md"), "v2 b");
	await syncBundledTones(source, target);

	assert.equal(await readFile(join(target, "builtin", "zh-CN", "a.md"), "utf8"), "v2 a");
	assert.equal(await readFile(join(target, "builtin", "zh-CN", "b.md"), "utf8"), "user edit");
});

test("completes folders first, then annotated tone paths", () => {
	const tones = [
		{ name: "猫娘", description: "猫娘", prompt: "p", pack: "builtin" },
		{ name: "前辈", description: "前辈", prompt: "p", pack: "builtin" },
		{ name: "loose", description: "", prompt: "p" },
	];

	const partial = toneArgumentCompletions(tones, "built", "猫娘", "【当前】");
	assert.deepEqual(
		partial.map(item => [item.value, item.label]),
		[
			["builtin/猫娘", "【当前】builtin/猫娘"],
			["builtin/前辈", "builtin/前辈"],
		],
	);

	const exactFolder = toneArgumentCompletions(tones, "builtin", null, "【当前】");
	assert.deepEqual(exactFolder.map(item => item.value), ["builtin/猫娘", "builtin/前辈"]);

	const byName = toneArgumentCompletions(tones, "猫", "猫娘", "【当前】");
	assert.deepEqual(byName.map(item => item.value), ["builtin/猫娘"]);
	assert.equal(byName[0]?.label, "【当前】builtin/猫娘");

	const special = toneArgumentCompletions(tones, "o", null, "【当前】");
	assert.deepEqual(special.map(item => item.label), ["【当前】off"]);
	assert.deepEqual(toneArgumentCompletions(tones, "min", null, "【当前】"), []);
});

test("recognises off", () => {
	for (const value of [OFF, "OFF", " off ", null, undefined]) assert.ok(isOff(value));
	for (const value of ["猫娘", "offbeat"]) assert.ok(!isOff(value));
});

test("trusted projects get their own tone directory, untrusted do not", () => {
	assert.ok(!toneDirs("/repo", false).some(dir => dir.startsWith("/repo")));
	assert.ok(toneDirs("/repo", true).includes(join("/repo", ".pi", "tones")));
});

test("missing config falls back to the defaults", async () => {
	assert.deepEqual(await readConfig(), DEFAULT_CONFIG);
});

test("config round-trips, including off, provider, model, emote, and overrideHint", async () => {
	const base = { minChars: 42, provider: PROVIDER_CURRENT, model: null, overrideHint: null };
	await saveConfig({ tone: "前辈", ...base, emote: "🐱" });
	assert.deepEqual(await readConfig(), { tone: "前辈", ...base, emote: "🐱" });
	assert.match(await readFile(configPath(), "utf8"), /"minChars": 42/);

	await saveConfig({ tone: null, ...base, provider: PROVIDER_SUBAGENT, emote: null });
	assert.deepEqual(await readConfig(), { tone: null, ...base, provider: PROVIDER_SUBAGENT, emote: null });

	await saveConfig({
		tone: "猫娘",
		...base,
		provider: "new-api",
		model: "deepseek/deepseek-chat",
		emote: "",
		overrideHint: "Custom hint",
	});
	assert.deepEqual(await readConfig(), {
		tone: "猫娘",
		...base,
		provider: "new-api",
		model: "deepseek/deepseek-chat",
		emote: null,
		overrideHint: "Custom hint",
	});
});

test("clamps nonsense minChars and defaults a missing tone", async () => {
	await writeFile(configPath(), JSON.stringify({ minChars: -5 }));
	assert.deepEqual(await readConfig(), {
		tone: DEFAULT_CONFIG.tone,
		minChars: 0,
		provider: PROVIDER_CURRENT,
		model: null,
		emote: DEFAULT_CONFIG.emote,
		overrideHint: null,
	});

	await writeFile(configPath(), JSON.stringify({
		tone: "off",
		minChars: 12.7,
		provider: "  new-api  ",
		model: "  model-a  ",
		emote: "   ",
		overrideHint: "  keep me  ",
	}));
	assert.deepEqual(await readConfig(), {
		tone: null,
		minChars: 13,
		provider: "new-api",
		model: "model-a",
		emote: null,
		overrideHint: "keep me",
	});
});

test("normalizes reserved provider names case-insensitively", async () => {
	await writeFile(configPath(), JSON.stringify({ provider: "Current" }));
	assert.equal((await readConfig()).provider, PROVIDER_CURRENT);
	await writeFile(configPath(), JSON.stringify({ provider: "SUBAGENT" }));
	assert.equal((await readConfig()).provider, PROVIDER_SUBAGENT);
	await writeFile(configPath(), JSON.stringify({ provider: "MyProvider" }));
	assert.equal((await readConfig()).provider, "MyProvider");
});

test("falls back to en, then any available variant, when no language matches", async () => {
	const root = await mkdtemp(join(tmpdir(), "pi-tone-rewrite-tones-"));
	const zh = join(root, "pack", "zh-CN");
	const en = join(root, "pack", "en");
	await mkdir(zh, { recursive: true });
	await mkdir(en, { recursive: true });
	await writeFile(join(zh, "demo.md"), "---\nname: demo\ndescription: 中文\n---\n\n中文提示词。\n");
	await writeFile(join(en, "demo.md"), "---\nname: demo\ndescription: English\n---\n\nEnglish prompt body.\n");

	const fallbackOnly = await mkdtemp(join(tmpdir(), "pi-tone-rewrite-tones-"));
	const zhOnly = join(fallbackOnly, "pack", "zh-CN");
	await mkdir(zhOnly, { recursive: true });
	await writeFile(join(zhOnly, "solo.md"), "---\nname: solo\ndescription: 只有中文\n---\n\n中文提示词。\n");

	const keys = ["LC_ALL", "LC_MESSAGES", "LANGUAGE", "LANG"] as const;
	const previous = new Map(keys.map(key => [key, process.env[key]]));
	try {
		for (const key of keys) delete process.env[key];
		process.env.LANG = "de_DE.UTF-8";
		const tone = findTone((await loadTones([root])).tones, "demo");
		assert.ok(tone);
		assert.equal(tone.description, "English");
		assert.equal(promptFor(tone, languageOrderFor("de")), "English prompt body.");

		const solo = findTone((await loadTones([fallbackOnly])).tones, "solo");
		assert.ok(solo);
		assert.equal(solo.description, "只有中文");
		assert.equal(promptFor(solo, languageOrderFor("de")), "中文提示词。");
	} finally {
		for (const key of keys) {
			const value = previous.get(key);
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

test("lists providers declared in models.json", async () => {
	await writeFile(join(agentDir, "models.json"), JSON.stringify({
		providers: {
			"new-api": { baseUrl: "https://example.test/v1", models: [] },
			local: { baseUrl: "http://localhost:1234/v1", models: [] },
		},
	}));
	assert.deepEqual(await modelConfigProviders(), ["new-api", "local"]);
});

test("reads the subagent default provider/model from settings files", async () => {
	await writeFile(join(agentDir, "settings.json"), JSON.stringify({
		subagents: { defaultProvider: "global", defaultModel: "global/model" },
	}));
	const cwd = await mkdtemp(join(tmpdir(), "pi-tone-rewrite-project-"));
	await mkdir(join(cwd, ".pi"), { recursive: true });
	await writeFile(join(cwd, ".pi", "settings.json"), JSON.stringify({
		subagents: { defaultProvider: "project" },
	}));

	assert.deepEqual(await readSubagentTarget(cwd, false), { provider: "global", model: "global/model" });
	assert.deepEqual(await readSubagentTarget(cwd, true), { provider: "project", model: "global/model" });
});

test("a broken config file throws for the caller to report", async () => {
	await writeFile(configPath(), "{not json");
	await assert.rejects(readConfig());
});
