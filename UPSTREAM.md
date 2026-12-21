# Upstream: the -axi line

Kaya tracks [kunchenguid](https://github.com/kunchenguid)'s AXI work so it does not drift far from it.
Lavish ships roughly every two days, so a one-off parity pass goes stale within a week.
This file is the memory between checks: what was reviewed, and what was decided.

Run `npm run upstream` to see only what changed since the baselines below.
After reviewing a delta, record decisions in the table, then run `npm run upstream -- --mark` to move the baselines forward.

This happens on its own every Monday: `scripts/upstream-auto.sh` (a launchd job) has Claude Code work through the delta in a throwaway worktree, following `scripts/upstream-auto.md`.
The script then re-checks the result itself (clean commit, baselines moved, tests pass, version bumped if code changed) before it fast-forwards master, pushes and tags.
If any check fails, master is left alone, the work stays on its `upstream/...` branch, and a GitHub issue explains why.
Items marked `open` below are the ones the agent left for a human decision.

## Baselines

The check script reads and rewrites this block. Keep the format.

```upstream
lavish-axi: 0.1.102
axi-sdk-js: 0.1.14
axi-spec: 88d998280b0f
reviewed: 2026-12-21
```

| Source | What it is | Where the check reads it |
| --- | --- | --- |
| `lavish-axi` | Kaya's direct comparison, listed in the AXI catalog as the AXI for human review | `kunchenguid/lavish-axi` CHANGELOG.md |
| `axi-sdk-js` | The runtime Kaya's CLI is built on, so most AXI conformance arrives from here | `kunchenguid/axi` packages/axi-sdk-js/CHANGELOG.md |
| `axi-spec` | The ten principles | commits to `principles.yaml` and the AXI skill in `kunchenguid/axi` |

## Decisions

Declined items stay declined. They are recorded so the same question is not re-argued on every check.

| Item | Source | Decision | Why |
| --- | --- | --- | --- |
| Atomic batched submit | lavish-axi | adopted | A partial send lost every note queued behind a failure |
| next_step in every poll | lavish-axi | adopted | Agents answered in their own chat instead of in the review |
| Unmistakable multi-item delivery | lavish-axi | adapted | `[item n/N]` numbering instead of a JSON array; same intent in Kaya's plain-text poll |
| Agent presence shown to the reviewer | lavish-axi | adopted | A dead or absent agent was invisible from the review panel |
| browser_disconnected poll status | lavish-axi 0.1.67 | adopted | Polls hung on closed tabs |
| Guidance lives in the CLI, skill is a pointer | lavish-axi | adopted | The skill file drifted twice from the code |
| DOM snapshot with feedback | lavish-axi | adapted | Written to disk and passed as a path, not inlined, so it never buries the notes |
| Image attachments | lavish-axi | adopted | |
| One server on a fixed port | lavish-axi | adopted | Root cause of dead URLs, stranded notes and stale servers. Port 41731, not Lavish's 4387, so both can run |
| Superseding pollers | lavish-axi 0.1.75 | adopted | 25 concurrent pollers piled up on one session. Only JSON-speaking clients take part, so old ones cannot ping-pong |
| `reply` command with acceptance receipt | lavish-axi 0.1.80 | adopted | A reply could only ride on a poll |
| Per-item receipts for batches | lavish-axi | adapted | Applied to every batch, not just tracked forms; skipped ids are named back on the next poll or reply |
| Full AXI compliance via axi-sdk-js | axi-spec | adopted | Building on the same SDK keeps Kaya close without re-implementing it |
| AXI 3: truncate large fields | axi-spec | adapted | Notes are never truncated: they are the payload, and a skimmed batch is how only the first note got answered. The DOM snapshot is passed as a path instead |
| AXI 7: session hooks, then a skill | axi-spec | adopted | `kaya setup hooks` via the SDK; `skills/kaya/SKILL.md` ships as a pointer to `kaya --help` |
| Idle auto-stop | lavish-axi | adopted | 30 minutes; an open tab keeps the server alive, so a review never dies under someone reading it |
| Server replaces older running code | own | adopted | A running server used to keep its old code forever; open and poll now swap it for the current one, never a downgrade |
| Stop refuses while notes are unsent | own | adopted | Restarting a per-file server stranded typed notes; `--force` to override |
| Constrain sessions and assets to the artifact tree; refuse foreign hosts and cross-site requests | lavish-axi 0.1.84 | adopted | Reproduced on Kaya: a website could register any local file as a review and read it back via DNS rebinding |
| Per-note delivery receipts (seen, working, done) | lavish-axi 0.1.83 | adapted | Text status on each of the reviewer's notes (waiting, seen, working, then the receipt's outcome) instead of emoji |
| Edit queued annotations in place | lavish-axi 0.1.81 | adopted | Click a queued note or its element to edit it before sending |
| Cmd/Ctrl-click follows a link in annotate mode | lavish-axi 0.1.83 | adopted | A plain click on a link used to navigate away from the review |
| Interactive ARIA widgets pass through annotation | lavish-axi 0.1.82 | adopted | Same role list as Lavish, with its exception for a real link inside a widget |
| Artifact declares initial annotation mode | lavish-axi 0.1.86 | adapted | `<html data-kaya-annotate="on">`; Kaya's default stays off, since its pages are mostly choices to click |
| Configurable browser-disconnect grace | lavish-axi 0.1.90 | adopted | `KAYA_DISCONNECT_GRACE_MS`; default stays 15s |
| Adopt a running server newer than the CLI | lavish-axi 0.1.87 | already had | Kaya never replaces a newer running server with an older one, since 0.3.0 |
| Ignore the Enter that confirms an IME conversion | lavish-axi 0.1.89 | adopted | Reproduced on Kaya: Enter confirming a Chinese/Japanese word queued a half-typed note |
| Cmd-click follows links on macOS only, Ctrl-click elsewhere | lavish-axi 0.1.88 | adopted | On a Mac Ctrl-click is right-click; on Windows/Linux only Ctrl should follow |
| Inject at the body end tag a parser would see | lavish-axi 0.1.96 | adopted | Reproduced on Kaya: an artifact script mentioning `</body>` got the overlay pasted into its string, breaking both. Same fix for the Mermaid runtime and the favicon's `</head>` |
| Artifact key handlers cancelled annotation typing | lavish-axi 0.1.93 | adopted | Reproduced on Kaya: a slide deck that cancels Space and letters turned "make it look better" into "maeitloobetter" and flipped slides. Keys stop at Kaya's panel now |
| Warn that unsent notes stay in their own tab | lavish-axi 0.1.95 | adapted | Reproduced on Kaya: an empty Send & End in a second tab ended the review and stranded the first tab's notes. The banner says where they are, an empty Send says so, and Send & End holds off. A closing tab now signs off at once so a reload is not counted as a second tab |
| Name End session in the empty Send & End hint | lavish-axi 0.1.91 | adapted | Kaya had no such hint; its new "other tab holds notes" hint names End session as the way to end anyway |
| Collapsible conversation sidebar on desktop | lavish-axi 0.1.94 | adopted | Gives the artifact the full width; the navbar button that brings it back shows queued notes and new replies. Remembered per tab; the narrow-screen bottom dock is unchanged |
| Artifact updates the tab title and icon live | lavish-axi 0.1.94 | already had | The artifact is the page itself, so `document.title` already names the tab. The icon stays Kaya's on purpose |
| Name the allowed-hosts setting in the home help | lavish-axi 0.1.91 | adapted | Kaya has no allowed-hosts setting (loopback only, by design); `kaya --help` now names the settings Kaya does read. Not in bare `kaya`, which every session start prints and is kept small |
| Repair every stale managed SessionStart hook, not only the first | axi-sdk-js 0.1.14 | adopted | Reproduced on Kaya: with two old `kaya` entries in Claude's settings, `kaya setup hooks` fixed the first and left the second, so every new session ran Kaya twice. SDK bumped to 0.1.14; the same fix covers the Codex hooks file |
| Keep annotation selectors unique so a click reopens only its own queued note | lavish-axi 0.1.97 | adopted | Reproduced on Kaya: two look-alike cards nested seven deep, or two elements sharing an id, got the same selector, so clicking the second opened the first one's note for editing. Ids are used only when unique, the depth cap is gone, and the full path from `<body>` is the fallback |
| Place the reveal marker on the settled target after the smooth scroll | lavish-axi 0.1.97 | adapted | Kaya's only scroll-and-mark is the layout-issue jump. Reproduced: on a long page the marker was placed on a 320ms timer while the scroll took 1.5s, leaving it ~9,600px off. It now follows the element each frame until it holds still |
| Flow diagrams as hand-authored inline SVG; Mermaid follows the page theme | lavish-axi 0.1.98 | adapted | Hud asked for it: Kaya drew every Mermaid diagram dark, hand-drawn and at 52% width, so a flowchart on a light page was unreadable. The diagram playbook is condensed into `kaya --help` (no `playbook` command), Mermaid stays read-only with no whiteboard, and a click on an SVG node is named by its `<title>` |
| Never-stop disconnect setting (`LAVISH_AXI_DISCONNECT_GRACE_MS=0` or `off`) | lavish-axi 0.1.90 | adapted | Hud asked for it: a background poll ended whenever the tab closed or dropped, and notes sent later sat unread under "No agent listening". Kaya makes it a per-poll `--keep-waiting` flag, not a server setting, because the shared server inherits whichever session's environment starts it. A keep-waiting poll started with no tab open also waits, where a plain one still answers disconnected at once |
| Run the shared server from the state dir, not the caller's folder | lavish-axi 0.1.98 | adopted | Reproduced on Kaya: started from a mounted disk, the server kept that disk from ejecting ("Resource busy") though no review was on it, and it pinned deleted worktrees the same way. The state dir is handed to it absolute, so a relative `KAYA_STATE_DIR` still means the same folder |
| Stop discovery from retiring the kept server through a proxy alias | lavish-axi 0.1.98 | adapted | Kaya has no proxy aliases, but it trusted whatever answered at a recorded address. Reproduced: a leftover per-file record handed out another review's URL and `kaya stop` took that review down; a leftover shared-server record in another state folder made `kaya stop --all` shut that folder's server. Discovery now checks the answering server's file or process id |
| Ignore HTML comments when reading the artifact title | lavish-axi 0.1.98 | adapted | Kaya reads the title only to decide whether to name the tab after the file. Reproduced: a `<title>` in a comment, or inside an inline SVG diagram, left the tab showing the bare address. The same scan puts Kaya's title and dark default in the real `<head>`, never inside a comment that mentions one |
| Discover the server on loopback only unless the interface sweep is enabled | lavish-axi 0.1.99 | already had | Kaya never sweeps network interfaces: it probes only the address its own record names, and it only ever records and listens on 127.0.0.1. Observed with every outbound connection logged: open from cold, list and stop all connected to 127.0.0.1 and nothing else |
| Keep lone surrogates out of persisted snapshot text | lavish-axi 0.1.101 | adapted | Kaya keeps no snapshot text, but it clips element text into the label saved with each note. Reproduced: an emoji at the 70th character was cut in half, the history file kept a lone `\ud83d`, and Python's JSON reader then failed to print it. Clipping now cuts between characters, the server makes all sent text whole on the way in, and histories saved by older Kaya are healed on load |
| Keep stale layout selections from blocking feedback | lavish-axi 0.1.102 | declined | Not applicable: Kaya's layout check only jumps to each issue; the reviewer never picks issues into a send, so there is no selection to go stale. Stale notes already send, marked `[stale]` |
| Keep reviews open when Tailscale times out | lavish-axi 0.1.102 | declined | Not applicable: Kaya is loopback-only and never probes Tailscale, like the declined Tailscale binary skip |
| Navigate the artifact frame from one place | lavish-axi 0.1.93 | declined | Not applicable: Kaya serves the artifact as the page, there is no frame |
| Skip unresolved Tailscale binaries | lavish-axi 0.1.96 | declined | Kaya is local-only and never probes Tailscale |
| Public session URL origin for links through a reverse proxy (`LAVISH_AXI_PUBLIC_URL`) | lavish-axi 0.1.100 | declined | Kaya is loopback-only by design, like the declined Tailscale binding and allowed-hosts setting: a proxied link needs a non-loopback host let past the DNS-rebinding check, and that server can read local files |
| Design reference: Lavish modifies served files | lavish-axi 0.1.92 | declined | Playbook content, declined with playbooks; Kaya's README already says it injects an overlay |
| Excalidraw libraries in the whiteboard | lavish-axi 0.1.85 | declined | Whiteboard itself is declined |
| Fatal render detection (`artifact_failures`) | lavish-axi | open | Not yet reviewed in depth |
| Per-harness guidance | lavish-axi | open | Lavish special-cases Codex; not yet needed |
| Whiteboard / Excalidraw editing | lavish-axi | declined | About 8MB of runtime for diagram redrawing nobody has asked for |
| Share to third-party hosting | lavish-axi | declined | Kaya is local-only by design; `export` covers portability |
| Usage telemetry | lavish-axi | declined | Lavish reports every command to an analytics host; Kaya sends nothing anywhere |
| Herdr readiness chime | lavish-axi 0.1.74 | declined | Niche; tied to a specific harness |
| Playbooks and `design` command | lavish-axi | declined for now | Content, not plumbing; `kaya --help` carries condensed guidance |
