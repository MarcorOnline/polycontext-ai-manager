<div align="center">

<img src="resources/icon.png" alt="PolyContext logo" width="160" />

# PolyContext

**See the skills, plugins, instructions and MCP servers across your AI coding tools.**

Sync Claude Code and Codex, compare Orca profiles and bring skills and hooks into OpenCode with Poly Bridge.
Compare context estimates for these tools as well as Cursor, GitHub Copilot CLI and Antigravity.

> “It's basically the CCleaner of AI.”
>
> *— A colleague who somehow explained PolyContext better than I did.*

[![Release](https://img.shields.io/github/v/release/MarcorOnline/polycontext-ai-manager?include_prereleases&label=release)](https://github.com/MarcorOnline/polycontext-ai-manager/releases)
![Platform](https://img.shields.io/badge/platform-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-4f6ef7)
![Electron](https://img.shields.io/badge/Electron-45-47848f?logo=electron&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
[![MIT License](https://img.shields.io/badge/license-MIT-22b38a)](LICENSE)

**English** · [Italiano](README.it.md)

[Features](#features) · [Apps and test coverage](#supported-apps) · [Install](#install) · [How to use it](#how-to-use-it) · [Safety](#safety) · [Development](#development) · [License](#license)

</div>

---

![Agents view: what Claude and Codex each load, with the estimated tokens, and Poly’s chat panel with suggested questions](docs/images/dashboard-en.png)

## Why

If you use more than one coding assistant, your setup gets scattered:

- the same skill is copied into `~/.claude/skills`, `~/.agents/skills` and half your repos, and the copies drift apart;
- an MCP server has to be configured by hand in `~/.claude.json` and in `config.toml`, in different formats;
- every session pays tokens for tool descriptions and schemas that the repo doesn't need;
- it's unclear what each app actually sees, and which file it comes from.

PolyContext brings these files together in one view and suggests fixes. See [Safety](#safety) for which changes can run automatically.

## Features

| | |
|---|---|
| 🔍 **Agents and Items** | See which apps may load each item at machine, user and project level. Compare linked copies, duplicates and versions that have drifted apart. |
| 📊 **Context weight** | Estimated tokens per app and repo, split between initial context and on-demand content. For Claude and Codex, MCP tool schemas count as on demand, because both load them only when needed. Next to the estimate you see the context **measured** in your recent sessions, split into what you configure, account connectors, memory and the app’s fixed part. |
| 🧪 **Probe → MCP servers** | Starts an MCP server only when you ask, reads its tools and measures what it adds to every session and how much its schemas weigh on demand. It uses a timeout and closes all the server's processes at the end. In the menu, the number next to **Probe** shows how many projects and servers are left: one click reads them all, with no further confirmation. If a server fails, **Ask Poly** prepares a chat request with the error and its configuration. If Claude Code only needs your sign-in or approval, the probe says so: approve the server with a plan, press **Sign in** and complete the page in the browser. |
| 🔎 **Probe → Skills** | For Claude Code and Codex, compare **installed** skills in the inventory, including disabled ones, skills **available** in the standard CLI catalog and names **injected** into the latest context list recorded in the same folder over the past 30 days. For OpenCode, compare inventory and CLI catalog by enabling **Settings → Tools to show → Enable the OpenCode skill probe**. It is off by default. Even from the quick counter, OpenCode can run global and project plugins with your permissions. |
| 🔗 **Items → Library and backups** | Manage skills, instructions and MCP servers for Claude Code and Codex in one library (`~/polycontext`, with local commits if Git is available). MCP servers can also go to OpenCode, Cursor and GitHub Copilot CLI. Remove a managed server from its writable destinations in one plan. |
| 🎚️ **Per-project switches** | Enable or disable skills, plugins and MCP servers where the client supports it. Suggestions use rules (`rules.yaml`) and usage recorded in local chat histories over the last 90 days. Those based only on low usage start unselected: **Have Poly evaluate** checks purpose, quality, references and overlaps. |
| ☁️ **Your computers** | Keep your skills, MCP servers, instructions, rules and switches in a **private GitHub repo of yours**. After formatting a PC you get everything back, and several computers stay aligned. PolyContext has no server and never stores your GitHub sign-in. |
| 🤖 **Poly · AI Assistant** | Ask about your setup using your Claude Code or Codex subscription, with **no API keys**. Poly reads supported configuration files with secrets masked and prepares plans with diffs for file edits. If troubleshooting needs a command, press **Run** under the block and confirm: Poly gets the result and continues. |
| 🛡️ **Skill evaluator** | Found a skill online, in a repo or in a video? Poly downloads it into quarantine without running it, compares it with the skills you already have and checks its safety, also with NVIDIA's [SkillSpector](https://github.com/NVIDIA/SkillSpector). It listens to videos too, transcribing them on your computer, and reads the screenshots you paste. Then it proposes installing it, with the recommended ones already ticked. |

### Supported apps

OpenCode, Cursor, GitHub Copilot CLI and Antigravity appear when PolyContext detects their configuration folders. In **Settings → Tools to show** you can also hide Claude, Codex and Orca. Orca covers both profiles.

- **Shared files.** Changes to shared files such as those in `.agents/skills` can also affect read-only integrations.
- **What counts.** PolyContext counts one MCP server per name and one skill per name. For Cursor, it counts both the user and project skills if they share a name but point to different folders.
- **Cursor plugins.** Cursor also counts skills from local plugins and explicitly enabled Claude Code plugins, assuming third-party imports are on. Each plugin can add a skill with the same name. Links to the same skill directory count once. PolyContext skips marketplace caches without evidence of activation and assumes project MCP servers have been approved.

The skill probe runs for visible Claude and Codex engines. OpenCode, Cursor, GitHub Copilot CLI and Antigravity have separate switches, all off by default:

- **Cursor and Antigravity** open ACP sessions without a prompt, including from the quick counter. Both probes return partial lists by matching installed skills against command names. Names may collide and missing names remain unknown. Cursor requires a signed-in CLI and a trusted project. PolyContext never grants workspace trust.
- **GitHub Copilot CLI.** When you enable it, the quick counter can also run `copilot skill list --json` in your projects. The CLI may use the network. PolyContext compares enabled names, including built-in skills, without reading conversations.

The MCP probe remains available for other tools. Files and Poly’s chat engine stay unchanged.

#### Test coverage by app

| App | What PolyContext can do | Automated tests with temporary data | Checks with real clients |
|---|---|---|---|
| **Claude Code / Desktop** | Skill, instruction and MCP sync for Claude Code, plus Poly and Bridge. Read-only access to `claude_desktop_config.json`. | [Sync and restore](test/sync.test.ts), switches, [skill catalog](test/skill-probe.test.ts) | Claude Code chat and plan previews. Hooks from Codex. Desktop UI outside test scope. |
| **Codex CLI / Desktop** | Sync via `~/.codex/` and `~/.agents/skills/`. Poly and Bridge with the CLI. | [Project switches](test/scope.test.ts), skill catalog, [simulated app-server](test/copilot-codex.test.ts) | CLI chat and plan previews. Hooks from Claude Code. Desktop UI outside test scope. |
| **Orca** | Compare Claude profiles and Codex accounts in read-only mode, including which library MCP servers are really on in each one. | [Account isolation and session comparison](test/orca-accounts.test.ts), [MCP servers per profile](test/orca-mcp.test.ts), duplicates and token totals | Orca 1.4.314 on Windows; how it copies MCP servers read in the 1.4.324 source. Checked MCP servers in Claude and Codex profiles and the skill list in a live Codex chat. |
| **OpenCode** | Library MCP servers go into the user `opencode.json(c)`, with a preview. The rest of the user configuration is read-only. Project plans can edit root `opencode.json(c)` and add skills and hooks via [Bridge](#poly-bridge-only-in-one-project). | [MCP formats and skill precedence](test/tools.test.ts), [MCP servers from the library](test/mcp-opencode.test.ts), Bridge from both sources: [skills](test/bridge-skills.test.ts), [hooks](test/bridge-hooks.test.ts) | CLI skill lists and precedence, MCP configuration, [library servers loaded by 2.5.1](test/mcp-opencode-e2e.test.ts). Bridge hooks from Claude Code only. |
| **Cursor** | Library MCP servers go into the user `mcp.json`, with a preview. Read-only access to skills (including plugin skills), project instructions and the remaining MCP settings. | [Plugin selection, skill precedence, instructions and MCP switches](test/tools.test.ts), [MCP servers from the library](test/mcp-cursor-copilot.test.ts) | [Library servers loaded by CLI 2026.12.23](test/mcp-tools-e2e.test.ts). CLI 2026.12.15 matched 55 skill entries (37 names) and four instruction files. Verified MCP disable, re-enable and project precedence after approval. In the classic desktop editor (Grok Build 3.35.11), chat matched 12 project skills and all four instruction files on the free plan. We also verified a third copy of a skill from a plugin. |
| **GitHub Copilot CLI** | Library MCP servers go into the user `mcp-config.json`, with a preview. Read-only access to the other settings in `~/.copilot/`, `.github/` and shared files. | [Skills, instructions, MCP precedence and switches](test/tools.test.ts), [MCP servers from the library](test/mcp-cursor-copilot.test.ts) | CLI 1.0.129. Verified skill and MCP server lists, project precedence over user copies and [library servers loaded in a session](test/mcp-tools-e2e.test.ts). |
| **Antigravity** | Read-only access to user and project skills, instructions and MCP settings. | [Skill and server precedence, disabled servers](test/tools.test.ts) | `agy` 1.6.2. A signed-in session matched 16 test skills across five folders, six instruction files and three local MCP servers, including project settings in `.agents/mcp_config.json`. |

In signed-in tests, Cursor CLI, Cursor Desktop and Antigravity CLI each read the expected copy of a test skill and called a local project MCP tool. On Cursor Desktop, the server started after we enabled it manually.

On 22 December 2026 we [checked the CLIs](docs/ARCHITECTURE.md#altri-strumenti-di-coding-sola-lettura-dal-12122026) on Windows with temporary configurations. The table identifies checks that used a signed-in session. We last ran the [Bridge tests](test/bridge-e2e.test.ts) on 30 December 2026 with Claude Code 2.1.358, Codex 0.180.0 and OpenCode 2.5.1, using a simulated local model. They skip Codex’s hook trust prompt.

For [Orca](docs/ARCHITECTURE.md#orca) we compared files with a live session. Chat can include extra skills or omit predicted ones. Compare both lists in **Probe → Skills**. A live Claude session and account switching in the UI remain unverified.

## Install

On Windows and macOS, download the installer from the [**Releases**](https://github.com/MarcorOnline/polycontext-ai-manager/releases) page and run it.

After initial setup, PolyContext checks GitHub for a new stable release on startup, every hour even while running in the system tray, and when you return to the window. It uses GitHub's public API without sending your inventory or settings. When an update is available, a box appears above the version number at the bottom left. Select **Download**: PolyContext downloads the installer without opening the browser and checks it against the SHA-256 digest published by GitHub. Then select **Restart and update**: on Windows the app closes, updates in the same folder and starts again. On macOS the dmg opens and you drag the app to Applications yourself. On Linux you get a link to the release. Nothing is downloaded or installed without a click. In **Settings → Updates**, you can turn off automatic checks or select **Check now**.

[Release builds](.github/workflows/release.yml) include a Windows installer and a universal macOS disk image. Windows is the main test platform. On Linux, build an AppImage and a `.deb` from source with `npm run dist` after installing the development dependencies.

On **macOS**, download `PolyContext-<version>-universal.dmg` (Intel and Apple Silicon) and drag the app to Applications. The app is not signed with an Apple Developer ID, so the first launch is blocked: right-click the app › **Open**, or in System Settings › Privacy & Security choose **Open Anyway**. If macOS says the app is damaged, run `xattr -dr com.apple.quarantine /Applications/PolyContext.app`.

To chat with Poly, sign in to [Claude Code](https://docs.claude.com/en/docs/claude-code) or [Codex](https://github.com/openai/codex). **Probe → Skills** uses the corresponding CLI to refresh its catalog. Inventory and context estimates work without either CLI.

## How to use it

1. **First launch.** Pick the folders that contain your projects. PolyContext suggests the ones it finds.
2. **Poly’s guide and Agents.** The guide sits at the top of the sidebar. When skills or MCP servers need attention, select **Start guide**. Poly walks you through skills to compare, available MCP measurements and suggested next steps. Open an item: the guide stays beside it, at the same step. The guide uses local data without starting servers, CLIs or conversations. The bell in the guide groups scan issues, differences between apps and tools your agents keep looking for and can’t find, such as Python packages: **Install** adds them, **Don’t suggest again** hides them. **Agents** and **Items** show the same things from two sides: what each agent has, and where each item is on. **Settings** is at the bottom of the sidebar.

   In **Agents**, Poly’s library spans the top of the agent columns. Select a token total to see the estimated session start cost of instructions, skills and MCP servers. Servers without valid measurements are flagged separately. Select an instruction file to see its path and imports. Click **From Poly** to see which library items are active for that agent. Inactive ones appear first.

   **New project** shows user defaults. Search for a repository by name or path to include its instructions and local overrides in the estimate. Name and type filters change the visible items while keeping the token total unchanged. Drag a skill or MCP server from Claude or Codex into the library and Poly picks the technique. **Local** items are your files: they move to the library after a preview. **Installed** items come from plugins and claude.ai and stay where they are. If the other agent can have the same plugin too, Poly offers to [install it there](#plugins-on-every-agent), after a preview. Otherwise their skills are [mirrored](#mirroring) right away. Every item in the library says how it gets to the agents: **Installed on every agent**, **Mirrored from Claude** or **Kept by Poly**. Skills found only in a project remain enabled only in that project and its worktrees. Use **Items → Library and backups** to centralize global instructions.

3. **Items and Probe.** Search by skill or plugin name, here or in **Agents**. In **Items → List**, **In projects** shows where an item is on: **All**, **All but 2**, **Only 2** or **None**. The switch applies to every project, new ones included, except those that choose otherwise. Hover it or open the row to see which ones. For managed skills and MCP servers, blue circles show selected destinations even when the switch is off. Click a circle to preview a change. MCP servers also have a circle for each of OpenCode, Cursor and GitHub Copilot CLI, if installed. These only follow the general setting: per-project exceptions do not apply there. Green dots show where an agent detects an item. A lock marks the protected claude.ai source. For claude.ai and plugin skills, the other agent’s circle installs the plugin there too, after a preview, or mirrors the skills in the library for everyone. Choose a project first to link them only there. Select hooks separately in **Agents**.

   The status summary and the three heaviest items are always above the list; **Show more** opens the top ten. Select a status count to filter the list, and select it again to clear the filter. If a diverged or duplicate item is intentional, open its row and press **ignore…** with a reason: it leaves counts and questions, and comes back if its status, folders or contents change. **Show ignored** lists them, **restore** brings them back. The **Source** column distinguishes copies with the same name. In **Probe → Skills**, select the local inventory and detected Orca profiles together for each enabled engine. A new scan refreshes the profiles. **Shared skills** indicates that the profile uses the local inventory. Expand the engine to compare installed and expected skills per profile. Available account emails stay in the view. The CLI catalog and latest session are shown per engine. A dash means unknown. Partial lists give a lower bound. Seeing a name in context does not prove the agent read or used the skill. The session account may be unknown. **Check** refreshes the standard CLI catalog without sending a prompt and may update caches or contact remote services. Use **MCP servers** to measure tools.

   To delete a skill, MCP server or plugin, press the **trash button**, or right-click → **Delete…**. It works in **Agents**, **Items**, **Projects**, **Probe → MCP servers** and **Library and backups**. Poly picks the way: it moves the folder to the backup, removes the entry from the configuration, or runs the Claude Code or Codex uninstaller for plugins. You always see the preview first, and you can restore from **Library and backups**. Where Poly can’t delete, for example in Orca profiles or for claude.ai skills, the right-click menu says why.

   ![Items view: diverged and duplicate counts, the heaviest items in tokens and the list showing which app sees each one](docs/images/items-en.png)

4. **Projects.** For each repo: what's on, what's worth turning off and how many tokens you save.

   ![Projects view: four sample repositories with suggestions to turn items off and their estimated and measured context](docs/images/projects-en.png)

5. **Items → Library and backups.** Bring scattered skills and MCP servers into the library. Review the plan, choose the operations and apply. Once an item is managed, **Realign automatically** keeps it in sync by default. You can turn it off in the same tab.
6. **Poly.** For new chats, Poly prefers Opus 5.6 with Claude and GPT-6.3-Astra with Codex when available in the engine’s catalog. You can edit starter questions before sending them. Ask, for example, *"which skills do I never use?"* or press **Analyze**. Poly explains what it recommends and why, then prepares previews you can approve or dismiss. When more than one fix is possible you get a card with the options: one click opens the preview, ignores the report or leaves everything as it is, and **Other…** lets you answer in words. Plans still to decide are listed at the bottom of the chat, where you can apply several, or all, at once. Poly can also edit a setting for you (*"keep Claude Code conversations for 90 days"*): it reads the file and shows the change as a diff. Low-risk changes you ask Poly to make are applied right away, each with an **Undo** button in the chat; you can turn this off in Settings. **Attach → Screenshot** adds what you’re looking at in the app to your message, so you can show Poly what seems wrong.
7. **Evaluate skills.** Open **Skill evaluator** in the menu: paste a link (a GitHub repo, skills.sh, a post or a video), choose whether it's for all your projects or just one and press **Prepare the request**. The text goes to Poly's chat next to it, where you check it and send it; if you already have a conversation open, you choose whether to start a new one or continue that one. A new chat also has examples to complete. Poly tells you whether each skill is worth it and prepares the install: you tick which ones. You can also paste a screenshot in the chat (Ctrl+V). Videos need [yt-dlp](https://github.com/yt-dlp/yt-dlp) (and ffmpeg for the frames); the first time, Poly offers to install Whisper to transcribe the audio on your computer and SkillSpector for the security pass. Videos are always downloaded without cookies first; the browser chosen in Settings is used only if the site asks for a login. On first launch PolyContext also offers the `skill-evaluator` skill for Claude Code and Codex: you see what it installs before applying.

The interface is available in English and Italian: it follows your system language and can be changed in Settings.

By default, the app stays in the tray and rescans every 30 minutes. If a scan starts while you're working elsewhere, Poly, the mascot, pops up in a corner of the screen and tells you what it found.

### Plugins on every agent

Many plugins work in both Claude and Codex. Drag any part of one to the library, and Poly offers to install the whole plugin in the agent that lacks it, from the same marketplace. Each agent then uses and updates its own. The library only records that you want it on both.

- **You see everything first.** The preview lists the source, skills, hooks, MCP servers, extra tokens per session and the exact commands. It also says when the plugin has no version made for the other agent, and what gets lost.
- **Poly checks the result.** If the downloaded hooks, servers or commands differ from the preview, Poly uninstalls the plugin and stops. A plugin that would bring other plugins along, or a packaged server Poly can’t read, isn’t offered at all. Only a verified installation ends mirroring or moves copies with the same name to the backup. Copies in your projects are never ticked for you.
- **Codex hooks wait for you.** Codex runs them only after you approve them by typing `/hooks`. Poly does not approve them.
- **In Orca**, Codex accounts get the plugin when Orca realigns them. Poly shows which ones don’t have it yet.

If the plugin is already on both agents, nothing gets installed. **Plugins on one agent only**, in **Agents**, lists the ones that are on in one agent and available for the other, with their token cost. **Fine as it is** puts a suggestion away. **Stop managing** removes the entry and leaves the plugins installed.

### Your computers

Open **Your computers** and connect a private GitHub repo. With GitHub CLI signed in, PolyContext creates it for you; otherwise it opens the GitHub page already filled in. Access is the one Git already has on your PC.

- **Nothing leaves before you confirm.** You first see the full list and untick what should stay on this PC. What goes up is a clean copy: no local paths, no history of your library, no values of environment variables. An item that looks like it contains a secret stops there, and you decide.
- **On a new PC** connect the same repo, choose what to bring and review the preview. PolyContext then lists the environment variables and plugins still missing. **Install** adds a plugin with one click, **Install all** adds them all. The source of each one is always shown: install only what you recognize.
- **Small things arrive by themselves**: switches, exclusions, rules, shared settings and text changes to skills you already have. You get a notice and a backup to undo them. New skills, scripts, MCP servers, instructions and removals wait for your click. You can turn this off.
- **Changed on two computers?** Poly changes nothing and asks which version to keep.
- **Projects are matched by their Git remote**, so the folders can be different on each PC. If Poly can’t find one, it asks you.

The repo must stay private: PolyContext checks before every upload and stops if it’s public or can’t be verified.

### Mirroring

Skills from claude.ai, and from plugins the other agent can’t install, belong to whoever distributes them, so Poly never moves them. Drop one on the library and Poly writes a short reference there, then links it for the other agents. The reference points to the original and adapts paths, questions and tools.

| From | Also reaches |
| --- | --- |
| Claude | Codex, Orca · Codex, OpenCode, Cursor, GitHub Copilot, Antigravity |
| Codex | Claude, Orca · Claude, OpenCode, Cursor |

There is no preview, because mirroring only adds Poly’s own files and links. You still get one when there is something to decide. Mirroring leaves out a plugin’s hooks and MCP servers. If the plugin later becomes available for the other agent, Poly suggests installing it there instead. With **Realign automatically** on, Poly refreshes the reference when the original changes. If the original disappears or the other agent gets a skill with the same name, mirroring pauses and Poly says why. **Remove from library** ends it and leaves the original alone.

### Poly Bridge: only in one project

Use the Bridge for plugin hooks and for skills you want in one repository only. In **Agents**, select a Git repository, open **Only in this project** and choose **Link…** next to a direction. You can also ask Poly to “Adapt Codex skills for Claude in this repo”. Each plan covers one destination.

| Direction | Links in the repository |
| --- | --- |
| Claude → Codex | `.agents/skills` |
| Codex → Claude | `.claude/skills` |
| Claude / Codex → OpenCode | `.opencode/skills`, only for missing skills |

Poly checks active skills on disk, including plugin skills, against available Claude and Codex probes for that folder. Local variants, including Blueprints, take precedence. Poly flags ambiguous sources and skips existing or reserved names, system skills and skills that require explicit invocation. OpenCode also reads `.agents/skills` and `.claude/skills`. If you add a shared link after linking to OpenCode directly, preview OpenCode again to remove the redundant link.

Skills with a better route sit in closed groups, unselected: install a plugin that also supports the destination there, and move your own user skills to the library. If a plugin already active in the destination contains a skill but leaves it off, Poly says so and does not suggest it. To link one anyway, ask Poly for it by name.

Filter by skill, plugin or dependency. Filtering keeps hidden selections. The preview preselects organization and Blueprints skills that need no extra review. Confirm with **Apply**. Links stay local via `.git/info/exclude`. **Unlink…** affects only the selected destination. Use **Items → Library and backups** to restore a backup.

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

Agents and Items group bundled Codex skills, skills synced from claude.ai and official marketplace skills under Native. Click to expand. Their tokens still count towards context totals. Native versions can differ between agents. A personal copy with the same name still triggers a warning.

In Settings → Native items, edit the rules in the text box, one rule per line. Rules accept sources (`source:system`), marketplaces (`marketplace:claude-plugins-official`), keys (`skill:example`) and path globs (`~/.agents/skills/team-*`). The last match wins. Prefix a rule with `!` to exclude. The item detail button applies to all copies of the key. These rules leave agent files unchanged.

### Protected items

PolyContext never suggests turning off protected items, even with no recorded use. The built-in list (`skill-evaluator`, `skill-creator`) updates with the app. Add your own with **protect** next to a suggestion or in Settings → Protected items, one key per line, `*` wildcards allowed. Prefix a line with `!` to remove protection.

### Introduce agents to PolyContext

The guide is on by default during setup and on first launch after upgrading. You can opt out during onboarding. To disable it globally, use **Settings → Introduce agents to PolyContext**. For one repository, open its switches in **Projects** and turn **polycontext** off. Claude enforces the local override. Other clients can still list the skill and are instructed to respect the same override.

Claude Code gets its own skill and global reminder. Codex gets a reminder and shares the skill in `~/.agents/skills` with OpenCode, Cursor, GitHub Copilot and Antigravity when they read that folder. Orca receives the files its profile inherits. Start a new session after changes.

The removal preview preserves personal instructions and flags modified content. Find backups in **Items → Library and backups**.

## Local diagnostics

Go to **Settings → App data → Show diagnostics folder** to find PolyContext’s JSON Lines logs. On Windows they live in `%APPDATA%\PolyContext\diagnostics`. Each line includes the UTC timestamp, app version, session and outcome. To investigate a problem, look for `error` or `partial` and follow the same turn (`turn`), tool call (`call`) or plan (`plan`).

Logs stay on your device. They include timings, error categories, model and tool names, without messages, arguments, text output or file contents. On the first event of each day PolyContext removes logs outside the last 30 UTC days. It keeps up to two 2 MiB files per day, with earlier entries in `YYYY-MM-DD.1.jsonl`. The sync log and saved conversations are separate.

## Safety

PolyContext touches files you use every day, so it follows strict rules:

![Switches preview: the list of changes to a project, to check before pressing Apply](docs/images/plan-en.png)

- **Sync and backups.** Review the plan before adding items to the library. By default, **Items → Library and backups → Realign automatically** can recreate missing links and import changes made by an app if the library copy is unchanged. You resolve conflicts. You can restore backups from **Items → Library and backups**.
- **Your computers uses only a private repo of yours.** The check runs before every upload, together with a search for secrets. The library itself is never pushed. Updates from GitHub are checked and go through a plan with a backup; anything that could run code waits for your click.
- **Scanning never starts processes.** The MCP profiler and active skill probe run only on request. If checking the state in Claude Code may start local servers, PolyContext lists them and asks for confirmation.
- **Missing tools are installed only when you click.** PolyContext suggests items from a fixed list when they were missing in at least three sessions in the past 30 days. It shows the command first: `pip` with prebuilt packages only, `winget` or `brew`.
- **Plugins are installed only after your click**, never automatically, and with a preview of what they contain. The exception is plugins you have on another computer: there is no copy here to preview, so **Your computers** shows source and commands and installs with one click. Commands are built only from marketplaces you already registered, in the other agent or on the other computer, never from a README. The configuration entries they change go into the backup first.
- **Poly works in an isolated session.** It uses PolyContext tools to inspect your inventory and propose changes. It can read supported configuration files in `~/.claude`, `~/.claude.json`, `~/.codex`, `~/.agents`, Orca profiles and project paths (`.claude`, `.codex`, `.agents`, `.mcp.json`, `opencode.json(c)`, `AGENTS.md`, `CLAUDE.md`). PolyContext masks secrets, excludes chats, logs and credentials, and applies file edits through plans with diffs and backups.
- **Project access.** Ask Poly to change `skills/` or `scripts/sync_skills.py`, for example. A dialog shows the scanned project and the requested path. **Allow for this chat** lets Poly read supported text files in that project and share them with the model until you switch chats or quit the app. You always review and apply these changes yourself, even with automatic changes enabled. `.git`, credentials, histories and logs stay out of scope. Poly does not run project scripts or commit to the repo.
- **Poly’s suggestions wait for your click. Automatic application is on by default for low-risk changes you explicitly request.** You can turn this off in Settings. Poly applies by itself only low-risk plans: every operation has a backup, no file is tracked in git, nothing is installed or uninstalled, and no commands, permissions, hooks or servers change. A plan born in a conversation where Poly read outside content (web pages, downloaded skills, videos, screenshots) always waits for your click. The chat says what was applied and offers **Undo**.
- **Sensitive settings.** PolyContext masks `env` values, headers and tokens in logs and in the UI. The library stores references to environment variables for these secrets.
- **Chat text stays out of the cache.** PolyContext extracts the names of listed or used skills, names of MCP servers called, missing tools from its fixed list, token counts, folders and timestamps from local histories. It flags partial lists and labels Codex skills from Curated or Orca when the source is identifiable.
- **Run in chat** uses the folder Poly suggested or your home folder if omitted. Confirming **Run and send to Poly** shares and saves the command, folder, exit status and up to the last 8,000 characters of output in the chat, with recognized secrets masked. A secret without a recognizable name or format may stay visible: to review the output first, copy the command and run it in your own terminal.
- **Every command asks for confirmation.** A dialog shows the shell, folder and command, and warns you if Poly read third-party text in that chat. Poly cannot start it by itself. The command runs with your permissions for at most 5 minutes, so it can change files without a backup. **Stop** closes all its processes and sends nothing to Poly.
- **Skills from the web stay in quarantine.** They are downloaded without running anything. A high-risk skill is never ticked by default, and installing it anyway asks for a second confirmation.
- **Orca's files are read-only**, and so are those of OpenCode, Cursor, GitHub Copilot and Antigravity, except for approved plans. Library MCP servers go into the user files of OpenCode (`opencode.json(c)`), Cursor (`mcp.json`) and GitHub Copilot CLI (`mcp-config.json`), one entry per server. In projects, only for OpenCode, plans can change the root `opencode.json(c)`, links in `.opencode/skills` and Poly’s own hooks in `.opencode/plugins/poly-bridge.js`. When an Orca profile keeps an MCP server you turned off, or copies one without its credentials, **Items → Library and backups** shows it with the command to run yourself.

## Development

Requirements: Node.js 22.12 or newer and npm.

```bash
git clone https://github.com/MarcorOnline/polycontext-ai-manager.git
cd polycontext-ai-manager
npm install
npm run dev
```

| Command | What it does |
|---|---|
| `npm run dev` | Starts the app in development, with hot reload |
| `npm test` | Run the standard Vitest suite with temporary data. CI skips the real-client tests. |
| `npx vitest run test/bridge-e2e.test.ts` | Set `POLYCONTEXT_E2E=1` first. Tests Bridge hooks with installed CLIs, temporary homes and a local mock model. Missing clients are skipped. |
| `npx vitest run test/mcp-login-e2e.test.ts` | Set `POLYCONTEXT_E2E=1` first. Tests signing in to an MCP server with the installed Claude Code, a temporary home and a mock OAuth server. |
| `npx vitest run test/mcp-opencode-e2e.test.ts` | Set `POLYCONTEXT_E2E=1` first. Checks that the installed OpenCode loads the MCP servers written from the library, using a temporary home and mock servers. |
| `npx vitest run test/mcp-tools-e2e.test.ts` | Set `POLYCONTEXT_E2E=1` first. Same check for the installed Cursor CLI and GitHub Copilot CLI, without an account. |
| `npx vitest run test/orca-mcp-e2e.test.ts` | Set `POLYCONTEXT_E2E=1` first. Runs the commands shown in the “MCP servers in Orca” card with the installed Claude Code, on a temporary profile. Orca is not needed. |
| `npx vitest run test/tool-loading-e2e.test.ts` | Set `POLYCONTEXT_E2E=1` first. Checks which MCP tools the installed Claude Code and Codex send in their first request, using a local mock model. |
| `npm run upstream` | Checks whether the repos that inspired some features have changed since our last review |
| `npm run typecheck` | Type checks main, preload and renderer |
| `npm run scan` | Scan from the terminal, no UI |
| `npm run sync:dry` | Sync preview on the real paths, without applying anything |
| `npm run dist` | Builds the installer |

Stack: Electron, React 19, TypeScript, Vite, vitest, Claude Agent SDK, MCP SDK.

Development happens on `develop`. A push to `main` publishes the version in `package.json` if its tag does not already exist. UI text lives in the code in both languages, as `tr('italiano', 'English')`.

Architecture and design decisions are in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), per-project switches in [`docs/INTERRUTTORI.md`](docs/INTERRUTTORI.md), and the rules for contributors, people and AI agents alike, in [`AGENTS.md`](AGENTS.md). These docs are in Italian for now.

## License

[MIT](LICENSE) © 2026 Marco Rinaldi

---

<div align="center">
<sub>PolyContext is an independent project, not affiliated with Anthropic, OpenAI or Orca.</sub>
<br />
<sub>CCleaner is a trademark of Gen Digital Inc. or its affiliates. PolyContext is not affiliated with or endorsed by the owners of CCleaner.</sub>
</div>
