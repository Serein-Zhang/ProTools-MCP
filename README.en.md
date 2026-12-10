<p align="right"><a href="README.md">简体中文</a> · <b>English</b></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/cover-dark.svg">
  <img src="docs/assets/en/cover-light.svg" alt="Animation: typing the request “Rename AMB tracks to AMB_Scene_NN”; four AMB tracks in the Pro Tools Edit window are renamed one by one, ending with a read-back match" width="100%">
</picture>

<p align="center"><a href="https://www.bilibili.com/video/BV1od18zLEdA">Video intro (Bilibili, Chinese)</a></p>

# Pro Tools MCP Control

**You're here to make sound, not to rename tracks.**

An AI assistant for Pro Tools. Tell it what you need in plain words; it does the chores right inside the session you have open, then checks its own work. Works with Claude Code, Codex, or any agent that speaks MCP.

[Quick start](docs/quickstart.md) · [Reference](docs/reference.md) · [Capabilities](docs/capabilities.md) · [Validation log](docs/validation.md) · [Changelog](CHANGELOG.md)

<sub>The docs are currently in Simplified Chinese. Your AI agent reads them just fine.</sub>

## Install it with one sentence

Skip the docs. Say this to Codex, Claude, Gemini, Grok, or whichever agent you use:

```text
Hey! Install https://github.com/Serein-Zhang/ProTools-MCP for me, then tell me in the plainest, simplest, most straightforward way what you can do for me now.
```

It clones, builds, and self-checks, then registers the server with the client you're using. Restart the client, open a Pro Tools session, and start handing out work.

<sub>The install steps written for the AI are in [docs/ai-install.md](docs/ai-install.md). Prefer doing it yourself? Jump to [Manual install](#manual-install).</sub>

## Sound familiar?

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/pain-dark.svg">
  <img src="docs/assets/en/pain-light.svg" alt="It's 3 a.m. and you're renaming track 47. Beside it, a phone lock screen at 3:17 a.m. with four chat messages: the director wants to hear the final mix at 9 and may tweak the opening again, the assistant left the AMB tracks named Audio 1.dup3, QC rejected a file for being 3.4 LU too loud, and the producer has sent a new EDL" width="100%">
</picture>

## Before and after

```diff
- Inherit a 💩 mountain of a session and dig around for ages to find out what's in it
+ "Give this session a checkup"

- Double-click the track name, type, Enter, next track, sixty more times
+ "Rename the AMB tracks to AMB_Scene_NN. Show me the plan first"

- Click through I/O menus from the last century to check each track's main output
+ "Which tracks have no main output?"

- The director recut it. Again. Compare two EDLs line by line until your eyes blur
+ "Compare these two EDLs and give me a conform list"

- The night before delivery, play every file start to finish to check loudness
+ "Check this folder against Netflix specs"
```

## Hand it the grunt work

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/poster-routing-dark.svg">
  <img src="docs/assets/en/poster-routing-light.svg" alt="Routing check: six tracks wired to three buses, with two tracks flagged as having no main output assigned" width="100%">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/poster-conform-dark.svg">
  <img src="docs/assets/en/poster-conform-light.svg" alt="The director recut it again: old and new EDL timelines side by side, marking segments that were kept, moved earlier, deleted, and added" width="100%">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/poster-qc-dark.svg">
  <img src="docs/assets/en/poster-qc-light.svg" alt="Delivery night? Go to sleep: a loudness dot plot of five files against a −23 LUFS target, with one file 3.4 LU over" width="100%">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/poster-automation-dark.svg">
  <img src="docs/assets/en/poster-automation-light.svg" alt="Automation (experimental, not yet verified in a live session): a smooth volume fade-in curve next to the stair-stepped curve you get riding the fader by hand" width="100%">
</picture>

## Why it won't wreck your session

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/flow-dark.svg">
  <img src="docs/assets/en/flow-light.svg" alt="Workflow: you talk to an AI agent, which calls the local MCP server; the server first verifies the session, then works on Pro Tools through PTSL, the UI bridge, or the virtual HUI, or processes files with offline tools, and finally reads back to check the result" width="100%">
</picture>

Before touching anything, it confirms that the session you have open is the one you agreed on, and refuses if it isn't. After a change it reads everything back; if something doesn't match, it reports an error and stops instead of retrying on its own. Write access is split into 11 categories: enable them one at a time, or switch them all off for read-only.

## How far along it is

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/en/coverage-dark.svg">
  <img src="docs/assets/en/coverage-light.svg" alt="Validation coverage: all reads, plus writes to tracks, markers, selections, and main outputs, are verified on real Pro Tools; track states and UI commands are partly verified; editing, import/export, and the virtual HUI are not yet verified in a live session" width="100%">
</picture>

The date, test method, and every pitfall behind each cell are in the [validation log](docs/validation.md). Tested on Pro Tools 26.4.1 and 26.11.1.

## Know this first

- All 11 session-write categories are enabled by default. If you want read-only access, set `PT_MCP_PERMISSIONS=` (empty) in `.env.local` and reconnect the client.
- macOS system permissions are separate: missing permissions are requested automatically only when the UI bridge is first used; virtual HUI and pure offline tools do not trigger this. macOS decides whether to grant access, and the user must approve it in System Settings. Set `PT_MCP_REQUEST_PERMISSIONS=0` or `false` to disable automatic requests; manually calling `ui_request_permission` can still reopen the permission flow. Full Disk Access settings are opened automatically at most once.
- When groups are active in the session, mute and solo follow the group. In one test, a group covering every track turned "mute one track" into "mute everything". Before a mute or solo write the server now reads the Edit window Group List and refuses, sending nothing, while any group is in effect; suspend groups in Pro Tools and call again. If a change still spreads, the error lists each affected track's previous state so it can be restored. (Verified live on a disposable session.)
- "Read-back matches" only means the fields it checked line up. Whether it sounds right is still up to your ears.
- PTSL commands that need the Avid Private API are not offered: reading playlist elements, reading or writing automation breakpoints, scrubbing, and menu handlers. Pro Tools 26.11.1 and 26.11.2 both answered "Private API has not been enabled in this session", so an ordinary Pro Tools installation can't use them, and the server blocks them before sending. Write volume automation with the virtual HUI's `hui_write_fader_ramp`; reading an automation curve back over time is not possible yet.
- The five tools that read from disk (`inspect_session_file`, `compare_session_files`, `list_session_backups`, `read_transcripts`, `read_waveform_cache`) see what the files held when they were last written, never unsaved edits. They only read. Automation, plug-in settings, sends, clip gain and tempo are not decoded. Word positions in transcripts are samples inside the media file; the unit was confirmed on 48 kHz media only.
- `get_session_changes` compares two reads: Pro Tools 26.11.1 accepts event subscriptions but was not seen to deliver events, so a change that was made and undone between calls is not reported.
- Playlist reads are read-only: `get_track_playlists` selects a track by `track_id` or by an exact, unique `track_name` match in the full track snapshot and returns that track's playlist metadata. Pagination defaults to `offset=0`, `limit=50` (maximum 500); advance by the number of rows returned, since a full page does not mean the end. The host's `UnsupportedCommand` maps to `unsupported_command`; MCP errors use `isError:true`, `verified:false` and preserve the original PTSL details. The clips inside a playlist can't be read; use `get_timeline_clips` for what sits on the timeline.
- `create_signal_path_experimental` attempts native creation: Pro Tools 26.11 previously reported Bus creation as unimplemented and required the built-in renderer for Object/Bed. It does not create an external Atmos mapping. Five experimental UI workflows address clip gain, sends, plug-ins, track structure and external Renderer Objects; foreground interaction requires the user's consent and stops when Accessibility controls cannot be identified. `acknowledge_foreground_control` and `acknowledge_host_limitations` may be omitted, but must be `true` when supplied. Omitting `confirm_audio_processing` means consent; explicit `false` refuses. None has been live-verified. `QuitProTools` remains hard-blocked.
- Descriptions of new tools and parameters are not claims of new live-session tests. Offline checks and historical host records do not count as live Pro Tools verification for this round; see the [validation log](docs/validation.md) for status.
- The server itself never goes online, but the track names, markers, and paths it reads are passed through your agent to the model behind it.
- This is an independent project, not an official Avid product.

<details>
<summary>Everything it can do</summary>

| Use case | What it does |
| :--- | :--- |
| Taking over a session | Reads the session format, tracks, playlists, Clip List, timeline clips, markers, selection, and transport state; generates a session report listing offline files and plug-ins in use |
| Batch cleanup | Creates, renames and deletes tracks and changes track states; new tracks can be inserted at an explicit position. An experimental UI workflow attempts to move existing tracks into folders or reorder them when the controls can be identified |
| Playlists | `get_track_playlists` reads a track's raw playlist metadata, with pagination |
| Locating and routing | Sets selections by timecode or samples; shows and changes track main outputs |
| Conforming to a recut | Parses EDLs, compares old and new versions, and generates a conform change list |
| Delivery QC | Checks loudness, true peak, silent stretches, and file formats, and generates a delivery manifest; runs offline, no Pro Tools needed |
| Saves and history | `inspect_session_file` reads a saved `.ptx` without opening Pro Tools: tracks and folder nesting, timeline placements, clips, media and markers. `list_session_backups` lists every backup and marks where the counts change. `compare_session_files` compares two versions, matching tracks by id so a rename is not mistaken for a delete and an add |
| Dialogue and waveforms | `read_transcripts` searches the Pro Tools speech-to-text cache for a word or phrase and returns its position in the media file; `read_waveform_cache` reads the waveform peak cache to find where there is signal and how loud the peaks are. Both read cache files in the session folder, offline |
| Change tracking | `get_session_changes` reports what changed in the open session since you last looked: tracks, track state, markers, selection, transport, the clip list and optionally timeline placements |
| Menu commands | Runs 129 menu, window, and AudioSuite commands that PTSL doesn't expose, including RX Connect send and render |
| Fader control | Controls faders, selection, mute, and solo through a virtual HUI, and writes volume automation live during playback. Not yet verified on a live session |

- 77 tools are registered, including six experimental tools. These have not been validated in a live Pro Tools session and may be refused because of the host or UI structure.
- Of the 168 PTSL commands in the Pro Tools 26.11.1 descriptor, 152 have a dedicated tool or action and 16 are hard-blocked (nine of them need the Avid Private API). Run `npm run ptsl:coverage` to see the routes and version differences against your local descriptor. Coverage does not imply host authorization or live validation.
</details>

<details>
<summary>For developers: what it adds on top of calling PTSL directly</summary>

- Session check before writes: every write must carry the session path returned by `get_session_info`, and is refused if a different session is open.
- Read-back after writes: a mismatch with the expected result is reported as an error, and failures are never retried automatically.
- Use the same MCP process to subscribe, poll and unsubscribe with `event_command`. Polling uses a bounded server stream and returns at most one event per call. A timeout does not confirm event delivery; native errors are preserved.
- Tiered permissions: all 11 write categories are enabled by default and can be configured individually. Unclassified native commands use `advanced` and the policy marks them unclassified; execution requires transport stopped and not armed. `QuitProTools`, registration/authorization/activation commands, and batch execution/control commands remain hard-blocked; `GetBatchJobStatus` is read-only. Known private queries are sent to the host and an authorization refusal is not bypassed. Writes for commands `146`/`150` remain limited to their dedicated experimental tools.
- Beyond PTSL: menu commands go through an Accessibility-based UI bridge, faders and live volume automation during playback go through a virtual HUI, and delivery QC is an offline tool that doesn't depend on Pro Tools.
- Localized UI: tested on the Chinese-language Pro Tools, with fixes for localization issues such as the clip list only recognizing English column headers and the marker ruler having a different name.

</details>

### Security level

Besides permission categories you can choose how strict the tools are. Type `/security FULL` in the client (in Claude Code, run `npm run install-skill -- --client claude` once to install the command), or just tell the assistant "set the security level to FULL"; it calls `set_security_level`. The choice is stored in `~/.protools-mcp-control/security.json`, shared by every client on the machine, and takes effect at once without a restart.

| Level | Effect |
| --- | --- |
| `READONLY` | Read-only: every write is refused |
| `GUARDED` (default) | Every guard on: writes need the session path and a stopped transport, nothing is retried; the assistant confirms first and stops on a mismatch, as the skill says |
| `RELAXED` | Fewer interruptions: the session path is filled in; UI actions refused before anything was sent (focus lost, you moved the pointer, a menu still open) are retried 3 times; the assistant stops asking item by item, does not save backup copies itself (the server keeps a pre-write snapshot, see below), skips what does not match and reports it at the end |
| `FULL` | Full control: also writes while the transport runs or is record-armed, no block after an unsettled write, policy-blocked commands (QuitProTools, batch jobs, Private API commands) go to the host, 8 UI retries; the assistant decides everything itself |

`PT_MCP_SECURITY` sets the level at startup and `PT_MCP_SECURITY_MAX` caps what can be chosen at run time. At every level: a write with an unknown outcome is never resent automatically, the UI helper's own checks are retried but not skipped, and connection registration and API activation stay internal. What `FULL` unlocks has only been tested offline, not in a live session.

Pre-write snapshots: at every level that allows writes, before the first write on each saved version the server copies the `.ptx` on disk to `~/.protools-mcp-control/snapshots/` (the newest 20 per session are kept; `PT_MCP_SNAPSHOTS=off` turns this off). The copy holds the state as last saved, not unsaved changes; the result's `warnings` carry `PRE_WRITE_SNAPSHOT`, and `compare_session_files` can diff it. A failed copy only warns and never blocks the write. This layer has offline tests only.

## Manual install

Requires macOS, Node.js 24+, Python 3, and Pro Tools installed on the same machine.

```sh
git clone https://github.com/Serein-Zhang/ProTools-MCP.git
cd ProTools-MCP
npm ci --ignore-scripts
npm run build
```

Extract the command catalog from your local Pro Tools installation. This step only reads descriptor files; it doesn't connect to Pro Tools or modify any session:

```sh
python3 -m venv .local/catalog-venv
.local/catalog-venv/bin/python -m pip install protobuf
.local/catalog-venv/bin/python scripts/discover-ptsl.py
```

Offline self-check:

```sh
npm run doctor -- --offline
```

### Connect an AI client

Claude Code (include `--scope user`, otherwise it only applies to the current directory):

```sh
claude mcp add --scope user protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
```

Codex:

```sh
codex mcp add protools-mcp-control -- "$(node -p 'process.execPath')" "$PWD/scripts/launch.mjs"
```

Claude desktop app: build the extension bundle, then drag the `.mcpb` from `artifacts/` into Settings → Extensions. Write-permission categories and PTSL settings are under the extension's Configure button.

```sh
npm run pack-mcpb
```

The extension runs on the Claude desktop app's built-in Node (24.x). The server requests no system permissions at startup; missing permissions are requested automatically only on first use of the UI bridge. Virtual HUI and pure offline tools do not trigger this. macOS decides whether to grant access, and the user must approve it in System Settings. Set `PT_MCP_REQUEST_PERMISSIONS=0` or `false` to disable automatic requests; manually calling `ui_request_permission` can still reopen the permission flow. Full Disk Access settings are opened automatically at most once (Accessibility is named System & App Protection Override on macOS 27). The user may also explicitly run `native/build/self-responsible native/build/PTUIBridge.app/Contents/MacOS/PTUIBridge --request-permissions` from the repository root; this opens the system prompt or Settings, so do not run it unless the user explicitly asks. `npm run pack-mcpb -- --with-catalog` also bundles this Mac's PTSL command descriptors; use it only for your own install.

Other clients that support local stdio servers: set the command to the absolute path of Node, and the argument to the absolute path of `scripts/launch.mjs`.

### Give the AI its instructions

Connecting the tools doesn't mean the AI knows how to use them. It has to know how selections, folders and groups behave in Pro Tools, and in what order to call these tools. The repo ships a skill written for the AI ([skills/protools-control](skills/protools-control/SKILL.md), in Simplified Chinese). Install it into the client you use:

```sh
npm run install-skill -- --client codex      # or claude, antigravity, omp, agents; separate several with commas
```

Restart the client afterwards. The skill covers Pro Tools, all 77 tools, parameters, UI limits and error handling. After updating the repo or adding a tool, reinstall/update the skill in your client with `npm run install-skill -- --client <client>`, then restart the client. Add `--check` to see whether the installed copy is current.

### First query

Open a saved session in Pro Tools, then run:

```sh
npm run doctor
npm run call -- get_session_info
```

If it returns the session name and sample rate, you're connected. Then try this in your AI client:

> Read the current session's tracks, markers, and transport state and give me an overview. Don't change anything.

See [Quick start](docs/quickstart.md) for enabling permissions as needed and fixing common errors.

## UI commands and the virtual HUI

These two tool groups need the native components built first:

```sh
zsh native/build.sh
```

All of the UI bridge's source lives in this repository under `native/ui-bridge/`; it depends on no other project. `zsh native/build.sh --test` also runs the bridge's unit test. Once a local signing certificate is configured (`PT_MCP_SIGN_KEYCHAIN`, `PT_MCP_SIGN_IDENTITY`, `PT_MCP_SIGN_PASSWORD_FILE`), rebuilding no longer requires granting Accessibility access again.

The virtual HUI's MIDI port is created and destroyed with the MCP process, so it disappears when the client quits. Until there's a persistent setup, don't add this controller under Pro Tools' Peripherals; otherwise Pro Tools may complain that it can't communicate with the HUI when the client quits.

Limits of the virtual HUI: fader values are raw HUI positions (0–16383), not dB; it has no sampling entry, so it can't read back an existing automation curve; volume automation can only be written live during playback. None of this has been verified on a live session yet.

## Development

```sh
npm run check     # type check + offline tests
npm run build     # clients run dist/; rebuild after changing src and reconnect the client
```

PTSL connection parameters are defined by `contract/ptsl-contract.json`, and `npm test` checks that the implementation matches the contract. With Pro Tools running and a saved session open, `npm run smoke` runs the full read-only check.

Session files, audio, `.env.local`, and reports under `.local/` stay out of Git. When filing an issue, you can attach the output of `npm run --silent doctor -- --json`; remove session names, paths, and media details before submitting.

What's next is in the [roadmap](docs/roadmap.md).

## License

Original code and documentation in this project are licensed under the [MIT License](LICENSE). The PTSL command ID/name catalog in `contract/ptsl-commands-26.11.1.json` and related Avid PTSL descriptor material are not covered by the MIT license; those rights remain with Avid Technology, Inc. See [NOTICE.md](NOTICE.md) for the source and scope.

---

<sub>[Avid Developer](https://developer.avid.com/) · [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) · Feature assessment informed by [skrul/protools-mcp-server](https://github.com/skrul/protools-mcp-server)</sub>
