# PT Direct Bridge — local preview

Original macOS Accessibility menu adapter. It contains no Avid SDK, extracted
command descriptors, SoundFlow code or downloaded application artwork.

Build from the repository root with `zsh native/build.sh`. The output is
`native/build/PTUIBridge.app/Contents/MacOS/PTUIBridge` (Apple Silicon,
macOS 13+, ad-hoc signed for local development). Developer ID signing,
notarization and other architectures are not part of this preview build.

The helper reads one JSON object per stdin line and writes one JSON response per
stdout line. Starting it never opens Pro Tools or requests permissions. Passive
snapshots never activate Pro Tools.

Permissions: Accessibility (shown as "System & App Protection Override" in
System Settings on macOS 27; still `kTCCServiceAccessibility`) and Full Disk
Access (`kTCCServiceSystemPolicyAllFiles`). Missing Accessibility permission
still uses the macOS system request. A manual `requestPermission` JSON request
(without `automatic`) retains the prior response, including its Pro Tools
`state` snapshot. The explicit `--request-permissions` CLI remains manual and
its output is unchanged.

The MCP may send `{"op":"requestPermission","automatic":true}` at most once per
Node process. This internal automatic request does not create a Pro Tools
snapshot. It opens the Full Disk Access settings page only when the helper
definitely detects that access is missing. Before opening, it atomically creates
and synchronizes this per-user marker shared by builds and processes:
`~/Library/Application Support/ProToolsMCP/PTDirectBridge/automatic-full-disk-access-page-opened`.
If the marker exists or cannot be created, the automatic settings-page launch is
skipped. If `NSWorkspace.open` explicitly reports failure, the helper removes
only its own marker so a later automatic request can retry. Manual requests
bypass the marker and retain the prior behavior of opening Settings and selecting
the app in Finder. The offline self-test (including concurrent marker checks)
can be run with `native/build/PTUIBridge.app/Contents/MacOS/PTUIBridge --self-test-l10n`;
it uses a temporary directory and does not request permissions.
## Experimental workflow protocol

`op:"workflow"` uses `workflowVersion:1` and one of `clip_gain`, `send`, `plugin`, `track_structure`, or `atmos_object`. The server supplies fresh PID, session token, selected-track evidence, stopped/unarmed transport timestamp, an eight-second native deadline, and explicit foreground acknowledgement. Arguments are fixed domain fields; callers cannot supply scripts, coordinates, menus, keystrokes, or AX paths. JSONL requests remain limited to 16384 bytes.

Each request runs one bounded workflow. Guards and semantic AX identity checks are repeated; only the workflow's own identifiable dialogs and text fields are allowed. Stages distinguish foreground, navigation and target effects. A timeout, partially delivered action, changed session or uncertain AX result is `outcome_unknown`; do not replay or automatically cancel/undo. The service retains its UI lock until the matching helper reply or helper exit. An older helper without workflow support reports `unknown_command`.

These workflows have not been tested on a live Pro Tools session. A missing or ambiguous structure is refused, not guessed. Point insertion or update requires identifiable sample-bound controls, visible ruler anchors and a successful hit test; multi-track drag is refused when preserving selection cannot be established. Atmos output verification is not a claim of external Renderer connectivity.


Requests:

```json
{"id":"s1","op":"snapshot"}
{"id":"p1","op":"requestPermission"}
{"id":"a1","op":"invoke","command":"window_mix","expectedPid":12345,"expectedSessionToken":"<token from snapshot>","deadline":1793310000000}
```

`deadline` is an epoch-millisecond number no more than 10 seconds in the future.
Every invoke requires the exact fresh PID and session token returned by snapshot.
The token hashes a helper-process nonce, the PID, the document identity and a
document-window generation. AXDocument is preferred; if it is unavailable, a
title match must also share a live editor-window generation. Public WindowServer
IDs uniquely matched by PID/title/bounds take precedence over AX proxy equality;
AX equality is used only before server identity has been established. A same-named
document with newly created windows advances the generation. Restarting the helper invalidates all previous tokens. Tokens
never contain names/paths and do not depend on which editor window has focus.
A verified absence of a session uses `no-session`; unknown identity blocks
commands. Actual same-name document replacement was not tested on the production
session; the implemented identity guard was reviewed and focus changes tested.
Unknown commands,
missing permissions, stale identities, dialogs, focused text fields, absent menu
paths and disabled menu items fail closed. Invokes may activate Pro Tools.

The response `ok`/`delivered` means the AX action was accepted, not that an edit,
save, export or render has finished. `verified` requires a matching post-action
session identity and a directly observed menu/control/window transition.
AX action errors are reported as unknown outcomes
and are never retried. The caller must also never replay them automatically.

Snapshot command records contain `available`, `state` (`null` for unknown), and a
reason when unavailable. Menu identities are refreshed at most every five seconds
while polling and every explicit invoke. Enabled states are read freshly. English
menu labels are supported; an unmatched/localized label stays unavailable.

Four edit modes and five editing tools use exact observed toolbar cluster and
control identifiers. Pro Tools 26.4.1 reports their actual state through AXValue
(`Selected` or empty); its always-false AXSelected attribute is deliberately not
used. Their identities, enabled states, AXPress capability and state reads were
observed, but no tool/mode mutation was sent to the user's production session.

Native transport, selected-track renaming/hiding, group suspension and clip export
remain unavailable until a reliable native control mapping and readback are
validated. Horizontal and waveform zoom now use exact observed Zoom Controls
and the bounded HID path described below. No spacebar or single-letter shortcut is synthesized as a substitute.
Other menu actions are dynamically available only when the exact English path is
present and enabled. Availability is not an assertion of end-to-end action testing.

The explicit window-navigation smoke test successfully invoked Mix then Edit and
read back both expected window types, preserving the session token and restoring
the original Edit window. No editing or playback command was sent. Pro Tools can
briefly withdraw its AX window tree during activation/window changes; those
snapshots report an unknown token, never a guessed identity. An immediate
transient snapshot stays unverified until separate readback becomes available.
See `build/window-navigation-validation.json` for navigation evidence.

## Preview 0.2 native additions

The adapter now matches the observed Pro Tools 26.4 menu names `Edit > Trim`
and `Edit > Separate`, while retaining the earlier alternate labels. Added
allowlisted menu entries cover trim start/end to insertion, fade start/end,
clip mute, clip gain display/bypass, Automation Follows Edit, RX 12 modules,
Hush Mix/Split and FabFilter AudioSuite windows. An AudioSuite command opens
the named processor or closes its uniquely identified window on a second press.
The window title and plugin selector must match exactly; ambiguous windows fail
closed. Window state is read from Pro Tools. A close request can return
`audio_suite_close_requested` with delivery and outcome unverified when AX
reports an error and the window tree has not recovered; later snapshots provide
fresh state. Actions never press Render or process audio automatically. Unmatched or disabled paths remain unavailable.

A selected-track snapshot reports `selectedTrackName`, `selectedTrackToken` and
`controls.selected_fader` / `controls.selected_pan`. The token binds the one
explicitly selected Track List row to the matching visible Edit-window track
header and current session. A stereo/surround panner with multiple controls is
not accepted as a mono pan target. Values come from the host; fader internal
AX units are never treated as dB or directly written.

The explicit `adjust` operation accepts a bounded integer `ticks` in [-10, 10]
(excluding zero), `control`, the normal PID/session/deadline fields, a fresh
`expectedSelectedTrackToken`, and `transportStopped: true`. The caller must
supply that last flag only after observing stopped and unarmed PTSL transport.
Each tick performs one host AXIncrement/AXDecrement action on the same control,
then reads it back. Identity changes, failed readback or an uncertain AX result
stop further ticks. A no-op at a host boundary is never retried.

```json
{"id":"a2","op":"adjust","control":"selected_fader","ticks":1,"expectedPid":12345,"expectedSessionToken":"<snapshot token>","expectedSelectedTrackToken":"<selected track token>","transportStopped":true,"deadline":1793310000000}
```

Protocol tests now include malformed adjustment, missing track identity and
non-stopped transport refusal. Actual adjustment verification is recorded
separately from menu discovery and protocol validation.

`{"id":"g1","op":"guard"}` performs a passive, light identity/context read for
the caller's pre-write check. It does not scan the menu tree, toolbar controls or
track headers. It returns no command catalog or numeric controls and never
activates Pro Tools. Optional `expectedPid` and `expectedSessionToken` fields
return a known non-delivery failure when they do not match. A first call may
inspect File's direct Close Session item to establish open-session state.

A verified no-session state can have no focused AX element and can refuse app
activation. Exact `needsSession: false` menu commands are allowed to open setup
or new/open-session UI from that empty background state. This exception requires
fresh `sessionOpen == false`, the `no-session` identity and no modal dialog; it
never applies to editing or parameter adjustments. Playback Engine was opened
and confirmed through CUA without changing its settings.


Horizontal and waveform zoom use the observed `ZmQC` toolbar cluster. Show
**Zoom Controls** in the Pro Tools toolbar first. Horizontal zoom uses the exact
`ZmOu` / `ZmIn` buttons; waveform zoom uses the observed upper/lower regions of
`ZmAu`. Before HID events the helper requires a frontmost Edit window and a
systemwide AX hit-test proving the target or its descendant, with the same PID.
No arbitrary coordinates are accepted. Cursor position is restored only if it
still equals the helper's click position. These controls report delivery without
inventing a numeric zoom level. The live +/- tests are in
`build/zoom-adjustments-validation.json`.

Session identity prefers public WindowServer numbers uniquely matched by PID,
AX title and bounds. This keeps a normal zoom redraw from being confused with a
new document merely because Pro Tools rebuilt an AX proxy. Missing or ambiguous
matches fail closed once WindowServer identity has been established; no screen
recording permission is automatically requested.

The fixed `clip_gain` adjustment requires a fresh selected track token, an
Edit Counter token and stopped/unarmed transport evidence. The caller validates
a nonzero exact PTSL edit selection on precisely that selected track. The toolbar
counters can follow timeline insertion independently of the API edit range, so
equal counters are permitted as a race token. It posts only Avid's documented default
Control+Shift+Up/Down nudge shortcuts. Users must retain those standard Pro Tools
bindings; runtime gain values are not read or claimed to be verified. The native
snapshot value is the label **Clip Gain**, with units **steps**.

Selected-track parameter adjustments accept fresh `transportState`
(`TransportStopped` or normal `TransportPlaying`), `recordArmed:false` and
`transportObservedAt` evidence from PTSL. Initial evidence must be at most one
second old; each tick refuses evidence older than 1.5 seconds. Clip Gain remains
stopped-only. The earlier `transportStopped:true` input is retained for the local
preview's compatibility, and callers must obtain it from a fresh query.

`op:"activate"` is an explicit user-triggered navigation operation. It unhides
Pro Tools and activates all its windows, returning a light context read. Passive
snapshots and guards never activate it.

The six selected-track automation commands use the exact `auto` popup and one
uniquely matching enabled mode item. AXPress is the primary route; scrolled track
headers can expose screen frames in content coordinates, so no coordinate fallback
is attempted. Each choice requires fresh transport and unchanged session, selected
row, track name and original mode. Mode readback permits a transient unknown UI
state, but never waits through a changed nonnull session identity. The observed
`t/ltch` display abbreviation maps to Touch/Latch. Trim is a toggle, preserving
the base mode; the Read command selects Read without promising to clear Trim.
Global automation enable/preview controls remain unavailable in this preview.
