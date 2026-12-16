# pi-tone-rewrite

[中文说明](doc/readme-zh_cn.md)

Restyle Pi's replies **after** they exist. The work is unaffected, the tone never enters the context.

```
🎀 Tone rewrite · catgirl
Fixed it, nya: `pool_size` now defaults to 50, requests no longer time out, and all tests pass (｡･ω･｡)
```

## Why another tone plugin

Putting a tone in the system prompt is the traditional way, but...

- the tone and the engineering approach get mixed together in the system prompt, inevitably sapping the model's attention
- the model starts narrating `read` and `bash` calls in character
- after changing the tone, `system prompt + tools + prefix` shift, so the prompt cache and compaction both absorb it

And you cannot predict the future: knowing in advance whether a request is the *last* one of a turn is far too hard, so "inject the tone only on the final reply" is not a reasonable approach either.

So pi-tone-rewrite does not inject anything up front. The plain answer is produced normally and stays canonical. Then one extra request asks the model to rewrite **that** answer in the chosen tone. Only the rewrite is for you.

## What this plugin does

- system prompt and tool set are left untouched; the tone is achieved through a rewrite request
- the extra rewrite request carries only the answer it restyles and nothing else, so tools, system prompt and the transcript stay home
- the plain answer is still above the styled one, so nothing is lost if the rewrite mangles a detail
- the rewrite streams text into the block, with the wait shown in the status bar
- click a block to fold it shut, click again to open it
- if you abort the reply, or the answer is shorter than `minChars`, nothing extra happens

## Display only, twice over

The styled block is a `custom` entry with a renderer, not a message. That means it is not in the model context **and** not an entry in `/tree` either — the tree keeps one answer per turn, so branch navigation stays readable. `/tree` with the `all` filter still shows the blocks, and `/resume` redraws them.

## Install

```sh
pi install npm:pi-tone-rewrite          # from npm
pi install ~/path/to/pi-tone-rewrite    # from a checkout, live edits, no copy
```

## Use

| Command | Effect |
| --- | --- |
| `/tone` | Pick a tone (id `<folder>/<name>`, active marked `[current]`) |
| `/tone <id>` | Switch now, e.g. `/tone builtin/catgirl` (bare name still accepted when unique) |
| `/tone off` | Plain replies again |
| `/tone:minchar <n>` | Leave replies shorter than `n` characters alone (default 80) |
| `/tone:provider` | Choose the rewrite provider (current conversation, subagent, or configured provider) and its model |
| `/tone:rewrite` | Rewrite the last reply again with the current tone, deleting the old block |

## Tones

Bundled: `catgirl`, `engineer`, `no-fluff` in `builtin/`. Write your own as Markdown with frontmatter:

```markdown
---
name: telegram
description: Short sentences, no filler, facts only
---

Trim every sentence to the minimum. Remove all filler and pleasantries.
```

The folder layout is `<pack>/<language>/<tone>.md`:

```
tones/
└── builtin/
    ├── zh-CN/
    │   └── catgirl.md
    └── en/
        └── catgirl.md
```

Folders are read recursively, and loose `tones/<tone>.md` files still work. When the same tone name appears in several language folders, the matching language wins; if there is no match, English is used, then any available variant.

Bundled tones are released to `~/.pi/agent/extensions/pi-tone-rewrite/tones/` on session start, then read from there. On a package update, unmodified released files are refreshed; files you edited are kept (`tones/.bundled.json` tracks the hashes).

Search folders, later wins on a name clash:

| Folder | Scope |
| --- | --- |
| `~/.pi/agent/extensions/pi-tone-rewrite/tones/` | released presets + your tones |
| `.pi/tones/` in a project | that project, when Pi trusts it |

The tone is re-read for each prompt, so edits apply without a reload. The choice lives in `~/.pi/agent/extensions/pi-tone-rewrite/config.json`:

```json
{ "tone": "builtin/catgirl", "minChars": 80, "provider": "current", "model": null, "emote": "🎀", "overrideHint": null }
```

`"tone": "off"` disables it. `provider` can be `current` (the conversation's model/provider), `subagent` (the default provider/model from pi-subagents settings, falling back to the conversation model), a provider id declared in `models.json`, or any authenticated/extension-registered provider in Pi's model registry. When choosing an explicit provider, `/tone:provider` prompts for a model from that provider and stores it in `model`; `null` lets the rewrite auto-pick a model. `emote` is the emoji prefix in the block title (default `🎀`; `null` or `""` omits it), and `overrideHint` replaces the default localized title (`Tone rewrite`, or its Chinese equivalent when the system locale is Chinese).

## How it works

`turn_end` is a boundary Pi only offers for a turn that finished with an answer and no pending tool calls. pi-tone-rewrite makes its extra request there.

It uses the selected provider's model (default: the current conversation model), and the request holds only one user message with the tone and the reply.

The wait is not silent. An empty draft entry is appended first, so the block is on screen from the first moment and the streaming text fills it; the status bar and the working row say `Rewriting…` with the interrupt key. When the rewrite lands, the finished entry is appended and the draft drops out, leaving one block that a click folds shut.

Because the rewrite is a custom entry, it never reaches the provider and is never a session tree entry. Nothing has to be stripped from later requests, and a human prompt afterwards simply starts from the canonical conversation. The session file keeps the block (visible in `/tree` with `all`, and in exports), the model never sees it.

## Limits

- one extra request per reply.
- each rewrite writes two session entries: the draft that carried the stream and the finished block. The draft draws nothing and only keeps the entry history longer.
- the folded state is per session, not saved; a resumed session shows blocks open again, and a draft interrupted by a restart draws nothing.
- TUI only. `--print` and RPC runs stay plain.
- `/tree` with the default filters hides the blocks. Switching to `all` and navigating onto one is possible but works on a display-only entry.

## Test

```sh
npm test     # request building + tone loading + config
npm run check
```

## Special Thanks

[LINUX DO](https://linux.do/)

[UfoMiao/zcf](https://github.com/UfoMiao/zcf) catgirl enlightment...

## License

MIT
