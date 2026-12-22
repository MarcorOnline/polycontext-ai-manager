<div align="center">

<img src="resources/icon.png" alt="PolyContext logo" width="160" />

# PolyContext

**One panel for the skills, plugins, instructions and MCP servers of Claude, Codex and Orca.**

See what each AI assistant loads, how much context it costs and where you have duplicate copies.
Then line everything up in one click, with a preview and a backup.

> “It's basically the CCleaner of AI.”
>
> *— A colleague who somehow explained PolyContext better than I did.*

[![Release](https://img.shields.io/github/v/release/MarcorOnline/polycontext-ai-manager?include_prereleases&label=release)](https://github.com/MarcorOnline/polycontext-ai-manager/releases)
![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-4f6ef7)
![Electron](https://img.shields.io/badge/Electron-45-47848f?logo=electron&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
[![MIT License](https://img.shields.io/badge/license-MIT-22b38a)](LICENSE)

**English** · [Italiano](README.it.md)

[Features](#features) · [Install](#install) · [How to use it](#how-to-use-it) · [Safety](#safety) · [Development](#development) · [License](#license)

</div>

---

## Why

If you use more than one coding assistant, your setup gets scattered:

- the same skill is copied into `~/.claude/skills`, `~/.agents/skills` and half your repos, and the copies drift apart;
- an MCP server has to be configured by hand in `~/.claude.json` and in `config.toml`, in different formats;
- every session pays tokens for tool descriptions and schemas that the repo doesn't need;
- it's unclear what each app actually sees, and which file it comes from.

PolyContext reads all of this, shows it in one place and suggests fixes. **It never writes anything without your OK.**

## Features

| | |
|---|---|
| 🔍 **Inventory** | Skills, plugins, instructions and MCP servers at machine, user and project level. Each item is marked *linked*, *duplicate* or *diverged*, with the apps that may load it. |
| 📊 **Context weight** | Estimated tokens per app and repo, split between initial context and on-demand content. |
| 🧪 **Checks → MCP servers** | Starts an MCP server only when you ask, reads its tools and measures how much their schemas weigh. It uses a timeout and closes all the server's processes at the end. |
| 🔎 **Checks → Skills** | For each project and engine, compare **installed** skills in the inventory, including disabled ones, skills **available** in the standard CLI catalog and names **injected** into the latest context list recorded in the same folder over the past 30 days. |
| 🔗 **Sync** | A single library (`~/polycontext`, tracked with git) from which skills, instructions and MCP servers are linked or translated for each app. Secrets stay in environment variables. An MCP server you no longer need comes out of every app in one plan. |
| 🎚️ **Per-project switches** | Turn each item on or off repo by repo. Suggestions come from rules (`rules.yaml`) and from real usage read from chat histories. |
| 🤖 **Poly · AI Assistant** | An assistant inside the app that uses the Claude Code or Codex you already have, with your subscription and **no API keys**. It answers questions about your setup, reads your config files (secrets masked) and proposes plans, including any edit to those files, with a diff: you apply them. |
| 🛡️ **Skill evaluator** | Found a skill online, in a repo or in a video? Poly downloads it into quarantine without running it, compares it with the skills you already have and checks its safety, also with NVIDIA's [SkillSpector](https://github.com/NVIDIA/SkillSpector). It listens to videos too, transcribing them on your computer, and reads the screenshots you paste. Then it proposes installing it, with the recommended ones already ticked. |

### Supported apps

| App | What PolyContext reads |
|---|---|
| **Claude** (Desktop and Claude Code) | `~/.claude/`, `~/.claude.json`, `claude_desktop_config.json`, managed settings |
| **Codex** (Desktop and CLI) | `~/.codex/`, `~/.agents/skills/` |
| **Orca** | each user's Claude profiles and Codex accounts, read-only |
| **OpenCode, Cursor, GitHub Copilot, Antigravity** | their own folders and the shared ones they also load, with per-agent totals when installed. Poly Bridge can link project skills to OpenCode |
| **Your projects** | `.claude/`, `.agents/skills/`, `.codex/config.toml`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md` |

## Install

Download the installer from the [**Releases**](https://github.com/MarcorOnline/polycontext-ai-manager/releases) page and run it.

After initial setup, PolyContext checks GitHub for a new stable release on startup, every hour even while running in the system tray, and when you return to the window. It uses GitHub's public API without sending your inventory or settings. When an update is available, a box appears above the version number at the bottom left. Select **Download**: PolyContext downloads the installer without opening the browser and checks it against the SHA-256 digest published by GitHub. Then select **Restart and update**: on Windows the app closes, updates in the same folder and starts again. On macOS the dmg opens and you drag the app to Applications yourself. On Linux you get a link to the release. Nothing is downloaded or installed without a click. In **Settings → Updates**, you can turn off automatic checks or select **Check now**.

The app is developed and tested on **Windows**. macOS (`.dmg`) and Linux (`AppImage`, `.deb`) builds come from the same code but are less tested.

On **macOS**, download `PolyContext-<version>-universal.dmg` (Intel and Apple Silicon) and drag the app to Applications. The app is not signed with an Apple Developer ID, so the first launch is blocked: right-click the app › **Open**, or in System Settings › Privacy & Security choose **Open Anyway**. If macOS says the app is damaged, run `xattr -dr com.apple.quarantine /Applications/PolyContext.app`.

The AI assistant needs [Claude Code](https://docs.claude.com/en/docs/claude-code) or [Codex](https://github.com/openai/codex), installed and signed in to your account. The rest of the app works without them.

## How to use it

1. **First launch.** Pick the folders that contain your projects. PolyContext suggests the ones it finds.
2. **Dashboard.** When skills or MCP servers need attention, select **Start guide**. Poly walks you through skills to compare, available MCP measurements and suggested next steps. Open a detail and return to the same step. The guide uses local data without starting servers, CLIs or conversations. The bell beside the guide groups scan issues and differences between apps. **Advanced** groups the detailed views. **Settings** is at the bottom of the sidebar.

   Below the guide, Poly’s library spans the top of the agent columns. Select a token total to see the estimated session start cost of instructions, skills and MCP servers. Servers without valid measurements are flagged separately. Select an instruction file to see its path and imports. Click **From Poly** to see which library items are active for that agent. Inactive ones appear first.

   **New project** shows user defaults. Search for a repository by name or path to include its instructions and local overrides in the estimate. Name and type filters change the visible items while keeping the token total unchanged. Drag a compatible skill or MCP server from Claude or Codex into the library, or select it and click **Move to Poly…** to review the plan before applying it. Local skills remain enabled only in the selected project and its worktrees. Use **Sync** to centralize global instructions.

3. **Inventory and Checks.** Inventory shows the status summary and heaviest items above the list. Select a status count to filter the list. The **Source** column distinguishes copies with the same name. In **Checks → Skills**, select a Desktop or Orca profile for the inventory and file-based estimate. Expand Claude or Codex to compare names, timestamps and differences. A dash means unknown. Partial lists give a lower bound. Seeing a name in context does not prove the agent read or used the skill. The session account may be unknown. **Check** refreshes the standard CLI catalog without sending a prompt and may update caches or contact remote services. Use **MCP servers** to measure tools.
4. **Projects.** For each repo: what's on, what's worth turning off and how many tokens you save.
5. **Sync.** Bring scattered skills and MCP servers into the library. Every change comes as a **plan**: you check the preview, pick the operations and apply.
6. **Poly.** You can edit starter questions before sending them. Ask, for example, *"which skills do I never use?"* or press **Analyze**. Poly explains what it recommends and why, then prepares previews you can approve or dismiss. Plans still to decide are listed at the bottom of the chat, where you can apply several, or all, at once. Poly can also edit a setting for you (*"keep Claude Code conversations for 90 days"*): it reads the file and shows the change as a diff. Low-risk changes you ask Poly to make are applied right away, each with an **Undo** button in the chat; you can turn this off in Settings.
7. **Evaluate skills.** Open **Skill evaluator** in the menu: paste a link (a GitHub repo, skills.sh, a post or a video), choose whether it's for all your projects or just one and press **Prepare the request**. The text goes to Poly's chat next to it, where you check it and send it; if you already have a conversation open, you choose whether to start a new one or continue that one. A new chat also has examples to complete. Poly tells you whether each skill is worth it and prepares the install: you tick which ones. You can also paste a screenshot in the chat (Ctrl+V). Videos need [yt-dlp](https://github.com/yt-dlp/yt-dlp) (and ffmpeg for the frames); the first time, Poly offers to install Whisper to transcribe the audio on your computer and SkillSpector for the security pass. Videos are always downloaded without cookies first; the browser chosen in Settings is used only if the site asks for a login. On first launch PolyContext also offers the `skill-evaluator` skill for Claude Code and Codex: you see what it installs before applying.

The interface is available in English and Italian: it follows your system language and can be changed in Settings.

The app stays in the tray and rescans every 30 minutes. If a scan starts while you're working elsewhere, Poly, the mascot, pops up in a corner of the screen and tells you what it found.

### Poly Bridge for Claude, Codex and OpenCode

In **Dashboard**, select a Git repository, choose a direction and open **Poly Bridge…**. You can also ask Poly to “Adapt Codex skills for Claude in this repo”. Each plan covers one destination.

| Direction | Links in the repository |
| --- | --- |
| Claude → Codex | `.agents/skills` |
| Codex → Claude | `.claude/skills` |
| Claude / Codex → OpenCode | `.opencode/skills`, only for missing skills |

Poly checks active skills on disk, including plugin skills, against available Claude and Codex probes for that folder. Local variants, including Blueprints, take precedence. Poly flags ambiguous sources and skips existing or reserved names, system skills and skills that require explicit invocation. OpenCode also reads `.agents/skills` and `.claude/skills`. If you add a shared link after linking to OpenCode directly, preview OpenCode again to remove the redundant link.

Filter by skill, plugin or dependency. Filtering keeps hidden selections. The preview preselects organization and Blueprints skills that need no extra review. Confirm with **Apply**. Links stay local via `.git/info/exclude`. **Unlink…** affects only the selected destination. Use **Sync** to restore a backup.

A short entry file guides the agent to the original instructions and adapts paths, interactive questions and editing tools. The agent needs access to the source and compatible tools. Poly flags interpreters, agent-specific constraints and MCP dependencies, including those in `agents/openai.yaml`. It checks MCP operations against available profiles. Verify accounts and permissions in the session. Preview again after a source update.

**Optional repository-wide hooks.** In a full preview Poly converts supported plugin hooks both ways between Claude and Codex and from either to OpenCode 2. Select the hook group separately, inspect scripts and dependencies and confirm twice. Also review `/hooks` in Claude and Codex. OpenCode loads `.opencode/plugins/poly-bridge.js` automatically. To disable these hooks, unlink them in the same direction or restore the backup.

Requires Python 3.9+ and Git Bash for Bash scripts on Windows. Poly recognizes direct Python and Bash commands in plugins for active skills.

- `SessionStart` can supply context to the model. Check the output for secrets and review script side effects before enabling it. Claude and Codex preserve simple filters for `startup`, `resume`, `clear`, `compact` and `fork`. OpenCode runs the script once at first context for a new top-level session or fork observed by the plugin. Resume, clear and compaction are excluded.
- `UserPromptSubmit` receives the prompt text, including any sensitive information it contains. It can block submission or add context. Poly omits attachments and history. OpenCode handles regular prompts and keeps extra context in memory.
- `PreToolUse` checks shell commands. Between Claude and Codex it can also inspect MCP arguments for compatible names and filters. Poly keeps the reach of the original filter and accounts for the different names (`-` or `_`, plugin prefix in Claude). Check that servers have the same name in both clients. OpenCode 2 supports only the `shell` tool here. File edit filters, additional conditions and rewrites need manual adaptation.
- `PostToolUse` checks resulting files after edits. Review shell edits, permission hooks and scripts that need the full diff manually.

`PreToolUse` and `UserPromptSubmit` honor denials. Approval requests become blocks. Poly never grants permission. The launcher blocks on script failures or unsupported output. Between Claude and Codex, a launcher that fails to start or times out also blocks (Claude Code 2.1.295 or newer). An agent that skips the hook may still proceed. Keep native security controls in place.

Poly reads recognized migration notices as text only when the source cache matches. It preserves third-party hooks and original plugins. If a plugin already installed in the target agent fails at startup, check `/hooks` and update the upstream plugin.

### Native items

Dashboard and Inventory group bundled Codex skills, skills synced from claude.ai and official marketplace skills under Native. Click to expand. Their tokens still count towards context totals. Native versions can differ between agents. A personal copy with the same name still triggers a warning.

In Settings → Native items, edit the native list in settings.json, one rule per line. Rules accept sources (source:system), marketplaces (marketplace:claude-plugins-official), keys (skill:example) and path globs (~/.agents/skills/team-*). The last match wins. Prefix a rule with ! to exclude. The item detail button applies to all copies of the key. These rules leave agent files unchanged.

## Local diagnostics

Go to **Settings → App data → Show diagnostics folder** to find PolyContext’s JSON Lines logs. On Windows they live in `%APPDATA%\PolyContext\diagnostics`. Each line includes the UTC timestamp, app version, session and outcome. To investigate a problem, look for `error` or `partial` and follow the same turn (`turn`), tool call (`call`) or plan (`plan`).

Logs stay on your device. They include timings, error categories, model and tool names, without messages, arguments, text output or file contents. On the first event of each day PolyContext removes logs outside the last 30 UTC days. It keeps up to two 2 MiB files per day, with earlier entries in `YYYY-MM-DD.1.jsonl`. The sync log and saved conversations are separate.

## Safety

PolyContext touches files you use every day, so it follows strict rules:

- **No writes without an approved plan.** Every change shows up in a preview first. Whatever would be overwritten goes into a backup you can restore from the UI.
- **Scanning never starts processes.** The MCP profiler and active skill probe run only on request.
- **The assistant proposes, PolyContext applies.** Poly runs isolated: it doesn't see your plugins, skills or MCP servers and doesn't write files. It can read the config folders PolyContext scans (`~/.claude`, `~/.claude.json`, `~/.codex`, `~/.agents`, Orca profiles, and in projects `.claude`, `.codex`, `.agents`, `.mcp.json`, `opencode.json`, `AGENTS.md`, `CLAUDE.md`), with secrets masked; never chats, logs or credentials. It can only propose a plan, which appears in the chat as a preview, with the diff for file edits that leave other keys and formatting as they are. When you press Apply, PolyContext carries it out, backing up whatever changes.
- **Project access.** Ask Poly to change `skills/` or `scripts/sync_skills.py`, for example. A dialog shows the scanned project and the requested path. **Allow for this chat** lets Poly read supported text files in that project and share them with the model until you switch chats or quit the app. You always review and apply these changes yourself, even with automatic changes enabled. Git metadata, credentials, histories and logs stay out of scope. Poly does not run project scripts or commit to the repo.
- **Poly’s suggestions wait for your click. Automatic application is on by default for low-risk changes you explicitly request.** You can turn this off in Settings. Poly applies by itself only low-risk plans: every operation has a backup, no file is tracked in git, nothing is installed or uninstalled, and no commands, permissions, hooks or servers change. A plan born in a conversation where Poly read outside content (web pages, downloaded skills, videos, screenshots) always waits for your click. The chat says what was applied and offers **Undo**.
- **Secrets are never stored.** `env` values, headers and tokens are masked in logs and in the UI. The library holds only environment variable names.
- **Chat text stays out of the cache.** PolyContext extracts the names of listed or used skills, names of MCP servers called, folders and timestamps from local histories. It flags partial lists and labels Codex skills from Curated or Orca when the source is identifiable.
- **Scripts run only after you confirm.** Code blocks in the chat have a Copy button. PowerShell, Bash and cmd blocks also have Run, which shows the script in a confirmation dialog first. Run is not offered in conversations where Poly read outside content (web pages, downloaded skills, videos, pasted screenshots): there you copy the script and check it yourself.
- **Skills from the web stay in quarantine.** They are downloaded without running anything. A high-risk skill is never ticked by default, and installing it anyway asks for a second confirmation.
- **Orca's files are read-only**, and so are those of OpenCode, Cursor, GitHub Copilot and Antigravity, except for approved OpenCode project plans: `opencode.json(c)`, links in `.opencode/skills` and Poly’s own hooks in `.opencode/plugins/poly-bridge.js`.

## Development

Requirements: Node.js 22 or newer and npm.

```bash
git clone https://github.com/MarcorOnline/polycontext-ai-manager.git
cd polycontext-ai-manager
npm install
npm run dev
```

| Command | What it does |
|---|---|
| `npm run dev` | Starts the app in development, with hot reload |
| `npm test` | vitest tests, on a fake home |
| `npm run typecheck` | Type checks main, preload and renderer |
| `npm run scan` | Scan from the terminal, no UI |
| `npm run sync:dry` | Sync preview on the real paths, without applying anything |
| `npm run dist` | Builds the installer |

Stack: Electron, React 19, TypeScript, Vite, vitest, Claude Agent SDK, MCP SDK.

Work happens on `develop`; every push to `main` publishes a release for the version in `package.json`. UI text lives in the code in both languages, as `tr('italiano', 'English')`.

Architecture and design decisions are in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), per-project switches in [`docs/INTERRUTTORI.md`](docs/INTERRUTTORI.md), and the rules for contributors, people and AI agents alike, in [`AGENTS.md`](AGENTS.md). These docs are in Italian for now.

## License

[MIT](LICENSE) © 2026 Marco Rinaldi

---

<div align="center">
<sub>PolyContext is an independent project, not affiliated with Anthropic, OpenAI or Orca.</sub>
<br />
<sub>CCleaner is a trademark of Gen Digital Inc. or its affiliates. PolyContext is not affiliated with or endorsed by the owners of CCleaner.</sub>
</div>
