# Design audit (U5-01)

The app checked against `docs/design.md` at both reference viewports
(375 × 667 touch, 1920 × 1080 mouse), light and dark, after U1…U4. The
findings below are the input of the three fix tasks that run in parallel:
U5-02 (home and Library), U5-03 (player page and controls), U5-04 (lists,
dialogs, menus). Each finding has an id, a severity, the screen and
viewport (and theme when it matters), the design.md rule it breaks and the
fix. Findings in files outside the three tasks' lists are in
"Shared / other files", each assigned to exactly one task so no two tasks
edit the same file.

Severity: **must** breaks a rule in a way a user sees at once (unreadable,
overlapping, unreachable) or is an item of design.md §8; **should** breaks
a stated rule; **nit** is a small departure from a stated rule.

## How the screenshots are made

```sh
npm run e2e:layout -w tools/e2e                        # every state, checked (part of `npm run e2e`)
npm run e2e:layout -w tools/e2e -- --only '^player-'   # a subset (regexp on the state names)
```

`tools/e2e/src/layout/` (U5-01 wrote it to take the screenshots; U5-05
turned it into the layout e2e, `e2e:layout`, run by `npm run e2e` in the
`e2e:browser-2` group):

- `states.ts`: the table of states, each a name and a function that drives
  a fresh page there (its own browser context: OPFS, IndexedDB and
  localStorage of its own), plus `refresh` for what hides by itself (the
  player's control bar, an armed ConfirmDelete, a tooltip), `modal` (a
  menu or dialog is open) and `expect` (the targets the state is about,
  per viewport: they must be measured and reachable, so no state passes
  by showing nothing). Every wait is for a condition (an element, the
  control bar opaque, the peer counted), none a fixed sleep.
- `fixtures.ts`: one torrent per kind of state, served by fake peers through
  a `/peers` stub (9 noise videos in folders; the MP4 clip fast, paced or
  from a peer that never unchokes; one noise MP4; the clip as MKV with an
  SRT track; a lookup that keeps looking; one that fails; the clip under a
  152-character release name, and two noise videos with long names two
  long folders deep, for the long-name states).
- `metrics.ts`: measured in the page for each state and theme:
  horizontal overflow and every element past the viewport's edges, every
  visible interactive element with its box and effective hit area (how
  many whole pixels on the lines through its centre still take a click on
  it, through `elementsFromPoint`, so a `::before`/`::after` hit area
  counts and an open tooltip doesn't; a target out of view is scrolled to
  first, every scroll position put back after), text clipped, cut with an
  ellipsis (with the `data-cut` of the box that cuts it) or covered by
  something that paints over it (text, icon, background, border; paint
  order from hit testing with `pointer-events: auto !important` on every
  element meanwhile, so the player's pills and overlays, which take no
  pointer, are tested too), and the font sizes in use.
- `checks.ts`: the assertions, and each exclusion with its design.md
  reason (its header): no overflow; every counted target's centre lands on
  itself; at 375 every counted target's hit area at least 44 × 44 px; no
  text clipped, cut or covered, but the cuts the app marks with `data-cut`
  as design.md asks (the cast line's device name, the cast still's title
  in two lines, §6.3); the state's `modal` and `expect`. Not counted:
  targets behind an open menu or dialog, natively disabled ones (an
  `aria-disabled` one is), the player's picture (the controls sit on it),
  and a `Slider`'s thumb (its root is the target). Unit tests:
  `checks.test.ts` (`npm test`), one per rule with a negative control.
- `selftest.ts`: run first by every `e2e:layout`: a synthetic page at
  375 × 667 with one known problem per rule and a control for each
  (`::after` hit areas, `pointer-events: none` text and pills, a hit area
  that paints nothing, an allowed `data-cut`, a target in a scroll box,
  scroll positions put back). The run fails if a rule misses its case or
  flags its control.
- `layout-session.ts`: builds the site (Cast test hook on, the fake adapter
  of `cast-fake.ts` in every page), runs every state at both viewports
  (375 × 667 with `isMobile` and `hasTouch`, so `(pointer: coarse)`
  matches) and, in light then dark (mode-watcher's `system` mode follows
  the emulated colour scheme; the run checks `<html class="dark">`), lets
  animations finish, measures, checks and shoots it. A failure lists the
  offending elements (role, name, box, hit area) per state × viewport and
  ends the run with exit 1, after every state ran. Bounded: 180 s per
  state × viewport, 12 min in all (CI runs it last in the 25 min
  `e2e:browser-2` job).

Output in `tools/e2e/results/layout/` (git-ignored; CI keeps it in the
`measurements-browser-2` artifact; a full run clears the last one's
screenshots and `metrics.json` first, `--only` replaces its own states'
and merges `metrics.json`):
`<state>-<375|1920>-<light|dark>.png` (full page; the viewport when a menu,
dialog or tooltip is open; `-FAILED.png` where an unreached state stopped)
and `metrics.json` (per state, viewport and theme: the metrics and the
violations).

Reading `metrics.json`: a hit area of 0 × 0 means the click at the centre
lands elsewhere (`landsOn` says on what); `null` means not probed (behind
an open menu or dialog: `underOverlay`).

### States captured

The audit shot 36 states × 2 viewports × 2 themes = 144 screenshots, all
reached (72/72 state × viewport, 297 s). U5-05 added five states (long
names, the armed diagnostics delete): 41 states, 82 state × viewport,
each checked in light and dark (three runs in a row on 2026-12-19: 82/82 green, 290 s each, of which 3 s for the site build):

| area | states |
|---|---|
| Home | `home-idle`, `home-looking-up`, `home-error`, `preferences-menu` |
| Library | `library-saved-empty`, `library-history-empty`, `library-history-empty-incognito`, `library-saved` (one complete, one partial), `library-saved-complete-only`, `library-saved-delete-armed`, `library-history`, `library-history-incognito` (entries, Incognito on), `library-history-search`, `library-history-no-match`, `library-history-clear-armed` |
| File select | `file-select` (9 videos: filter shown), `file-select-filtered` |
| Player | `player-loading` (speed tag measuring), `player-playing` (speed tag with a rate), `player-complete` (speed tag Complete), `player-error` (can't play: overlay with Download), `speed-tag-tooltip` (a tap on mobile), `download-tooltip` (disabled Download), `settings-menu`, `speed-panel` (sub-menu on desktop, panel in place of the list on mobile), `player-subtitled` (libmedia, subtitles control on desktop), `subtitles-menu` (the bar's menu on desktop; ⚙ › Subtitles, the panel in place of the list, on mobile, U5-05), `settings-menu-subtitled` (the mobile ⚙ menu with its "Subtitles · …" row) |
| Cast | `cast-available`, `cast-connecting`, `cast-menu` (Cancel), `cast-playing` ("Playing on …"), `cast-failure` (the 5 s line, held by a long error timeout) |
| Dialogs and menus | `other-videos-dialog`, `diagnostics-menu`, `diagnostics-menu-delete-armed` (a visit recorded, "Delete diagnostics" armed; U5-05), `theme-menu` |
| Long names (U5-05) | `long-names-file-select`, `long-names-player` (title block: a long folders line and file name), `long-names-library-saved`, `long-names-cast` (a 64-character device name: the still's title in two lines) |

Not captured, and why:

- **Audio menu and the mobile "Audio · Track 2" row:** no fixture has two
  audio tracks (`mkv-from-mp4.ts` writes one video track and an optional
  SRT track), so the player shows no audio control. (At the audit the
  mobile ⚙ menu had no audio or subtitles row, P-05; U5-03 added both, and
  the Subtitles row and panel are captured since U5-05.)
- **Speed tag red and yellow:** only the green rate is captured (the paced
  peer is about twice the video's bitrate); few-seeders-session.ts covers
  the colours.
- **Transient states** (Library "Loading…", "Fetching torrent metadata…"
  in the first second of a lookup, cast "Loading…" on the receiver,
  "Turn on sound"): not in the list; cast-session.ts shoots the last two
  with `CAST_SCREENSHOTS`.

No state was faked with DOM edits: only OPFS (a partial saved video,
`plantSaved`), the Preferences' localStorage keys and the fake Cast
adapter.

### What the metrics say overall

- No horizontal overflow anywhere (`overflowX` 0 in all 72 runs).
- No text clipped without an ellipsis, except the Download tooltip cut by
  the frame's right edge (S-07). Two texts cut with an ellipsis: the lookup
  progress at 375 (A-01) and the cast failure line at 375 (S-08).
- No text covered by a control outside open overlays. The one overlap the
  metric can't see (the covered text takes no pointer) is in the
  screenshots: "Reading the video's header…" under the play button (P-02).
- Touch targets at 375: every `Button` `sm`/`icon-sm` is 32 px tall (top
  bar, row actions, Retry, `.torrent`, Preferences, dialog Close), tabs
  29 px, the "Complete only" switch 54 × 34, inputs 36 px, player controls
  36 × 36, the seek bar 17 px, the speed tag 20 px, menu items 32 px.
  Only list rows with two lines, the textarea and switch rows of the
  Preferences menu reach 44 px.
- Type scale outside the player: 12 / 14 / 18 / 24-30 px (headline) and
  the 24 px "% recovered" number, as §3 lists, plus two 16 px texts:
  "recovered" (P-13) and the Other videos dialog title (P-17).

## Findings

### U5-02 Home and Library

Files: `magnet-*.svelte`, `library-step.svelte`, `preferences-menu.svelte`.

- **A-01 should** · Home looking up · 375 · §1.6, §4.2 StatusLine (one line, progress shown in place).
  The lookup progress is cut with an ellipsis: "Looking for the file list… 1 p…"
  (metrics: `ellipsis`, 177 px wide); the counts never show on a phone.
  Fix (`magnet-form.svelte`): while `verifying`, don't render the `.torrent`
  button (it is disabled then anyway), so the line gets the row; below `sm`
  use a short label: `File list… N found · N tried · N connected`
  (`<span class="max-sm:hidden">Looking for the file list…</span>` +
  `<span class="sm:hidden">File list…</span>`, "peer(s)" dropped on mobile).
- **A-02 should** · Home · 375 · §4.1 Button (labelled → `icon-sm` on mobile), §4.3 top bars, §8 item 5.
  The Library button collapses through the `max-sm:w-8 max-sm:px-0` hack
  (`magnet-input-step.svelte:35`), Diagnostics beside it not at all (L-05).
  Fix: use the shared collapsing size of S-02 (`size="sm-collapse"`, label in
  `max-sm:sr-only`, `aria-label` kept) once U5-04 has added it; drop the
  hack classes.
- **A-03 should** · Library Saved · both · §4.2 ListRow (line 2 is the meta), §5.2 ("Show / S1 · 1.4 GB").
  For a one-file torrent the meta line repeats the name:
  "Example.Clip.2024.1080p.WEB.mp4 · 780.74 KB" under the same name; at 375
  it doubles the row's height. Fix (`library-step.svelte` `where()`): when
  the torrent is the file itself (`f.path === f.torrentName`, no folders)
  the meta is the size alone ("780.74 KB", or "896.00 KB of 2.50 MB").
- **A-04 nit** · Library History · both · §5.2 (the meta reads "opened … · last: file name").
  For a one-file torrent "last: Example.Clip.2024.1080p.WEB.mp4" repeats
  the row's name. Fix (`historyMeta()`): leave `last:` out when it equals
  `entryName(entry)`.
- **A-05 nit** · Home idle · both · §7 Focus (disabled icon-only controls explain why in a tooltip), §4.1 Tooltip.
  The Search button is `disabled` with an empty prompt and has only a
  native `title`. Fix (`magnet-form.svelte`): `aria-disabled` instead of
  `disabled` while the prompt is empty (submit ignored), and a `Tooltip`
  "Paste a magnet link first".
- **A-06 nit** · Library Saved · both · §1.3, §4.3 (one component per kind of thing).
  The Saved / Partial badges are written inline (`library-step.svelte:315-317`)
  while the file tree uses `SavedBadge`. Fix: once L-02 has rebuilt
  `saved-badge.svelte` on `Badge`, use `<SavedBadge progress={…} />` here.

No finding for the Preferences menu: `ghost sm` trigger under the prompt,
`align="start"`, `w-80` (full width minus the margins at 375), three switch
rows with sub-lines, stays open, changes kept at once (§5.1).

### U5-03 Player page and controls

Files: `file-view-step.svelte` (also the "Other videos" `<dialog>` markup),
`player/video-player.svelte`, `speed-tag.svelte`, `piece-map.svelte`, and
from the shared files `download-button.svelte`, `cast/cast-overlay.svelte`
(+ `cast/view.ts`) (S-06…S-08).

- **P-01 must** · Player error · both · light · §3 Player frame (always dark, white text).
  "This video can't be played here" is black on black in the light theme
  (`player-error-*-light.png`): the overlay's title inherits the page's
  `--foreground`. Fix (`video-player.svelte:490`): put `dark text-white` on
  the `.player-frame` root, so everything in the frame (and what is
  portaled into it) is dark whatever the theme.
- **P-02 must** · Player loading · 375 · §2 (nothing overlapping), §4.2 StatusLine / §6.3 (in-frame status is a `FramePill` in the top slot).
  "Reading the video's header…" (`absolute bottom-16`, plain text) sits
  under the 64 px play button at 375 (`player-loading-375-*.png`). Fix
  (`video-player.svelte:572-576`): render it as
  `<FramePill icon="spinner">Reading the video's header…</FramePill>` in
  `CastOverlay`'s children, next to "Turn on sound" (the frame's one top slot).
- **P-03 must** · Player, all states · 375 · §6 (44 × 44 on `pointer: coarse`), §8 item 11.
  Every `.control` is 36 × 36 on touch (metrics: Pause, Mute, Download,
  Settings, Full screen, Cast 36 × 36, hit 36 × 36). Fix (`video-player.svelte`
  `<style>`): `@media (pointer: coarse) { .player-frame :global(.control) { width: 2.75rem; height: 2.75rem; } }`,
  with P-04 and P-05 so the bar fits: play, time, cast, download, ⚙, full
  screen = 5 × 44 + the time (~70 px) + gaps ≈ 315 px of the 343 px bar
  (today at 375 the bar holds play, mute, time, cast or subtitles,
  download, ⚙, full screen: 7-8 controls).
- **P-04 must** · Player · 375 · §6 table (Mute + volume: "— (device volume)" on mobile).
  Mute shows below `sm` (only the slider is hidden). Fix: `max-sm:hidden`
  on the mute button. Note: cast-session.ts step 2 checks mute at 375 while
  casting (aria-disabled, tooltip on a tap); that check has to move to the
  desktop width with this fix (see "For the tech lead").
- **P-05 must** · Player with subtitles · 375 · §6 table (Subtitles and Audio "in ⚙ menu" on mobile), §6.1.
  The subtitles control stays in the bar at 375 and the ⚙ menu lists only
  "Speed" (`player-subtitled-375`, `settings-menu-subtitled-375`). Fix:
  below `sm` hide the Subtitles and Audio triggers (`max-sm:hidden`), and in
  the `narrow.current` branch of the settings menu add rows
  "Subtitles · English" (when tracks exist) and "Audio · Track 2" (when > 1),
  each opening its radio list in place of the list, with a back row, as the
  speed panel does (`settingsPanel = "subtitles" | "audio"`).
- **P-06 should** · Player · 1920 · §6 table (Back / forward 10 s on desktop).
  There are no back / forward buttons (only the arrow keys). Fix: two
  `.control` buttons after Play, `max-sm:hidden`, `aria-label` "Back 10
  seconds" / "Forward 10 seconds", lucide `rotate-ccw` / `rotate-cw`
  `size-5`, calling `seekTo(position ∓ SKIP_MS)`.
- **P-07 should** · Player · 1920 · §4.1 Slider ("the playback speed and volume"), §8 item 3.
  The volume is a native `<input type="range" class="accent-white">`.
  Fix: the `Slider` primitive (`w-20`, a player-look class: white range on
  a `white/20` track), keeping `aria-disabled`, the input guard and the
  "Volume is set on the TV" tooltip while casting.
- **P-08 should** · Player menus and error overlay · both · §1.5, §3, §8 item 4.
  Raw colours: `text-amber-300` for the menu notes ("Subtitles can't show
  until the page is reloaded", the cast audio note), `text-red-400` for the
  subtitle error and the overlay's alert icon (`video-player.svelte:539,740,784,789`).
  Fix: notes `text-muted-foreground`, errors and the alert icon
  `text-destructive` (the menus carry `dark`; with P-01 the frame does too).
- **P-09 should** · Subtitles menu · both · §6.1 (menus inside the frame).
  The subtitles (and audio) menu opens downward, out of the frame, over the
  progress block (`subtitles-menu-*`); in full screen it would leave the
  screen. Fix: `side="top" align="end" collisionBoundary={frame} collisionPadding={8}`
  on both `DropdownMenu.Content`s, as the settings menu has.
- **P-10 should** · Player · 375 · §7 Touch targets.
  The seek bar is 16 px tall (metrics: Seek 319 × 16, hit 319 × 17). Fix:
  on `pointer: coarse` the bar's box is `h-11` (or `py-3.5` with a
  negative margin), the track stays `h-1`.
- **P-11 should** · Player page · 375 · §7 Touch targets, §4.1 Tooltip (a tap opens it).
  The speed tag is a 20 px tall tap target (metrics 112 × 20, hit 113 × 21).
  Fix (`speed-tag.svelte`): the button gets
  `relative pointer-coarse:after:absolute pointer-coarse:after:-inset-y-3 pointer-coarse:after:inset-x-0 pointer-coarse:after:content-['']`
  (20 + 24 = 44); the pill stays 20 px.
- **P-12 should** · Player page · both · §4.3 Loading (`LoaderCircle animate-spin size-4`).
  The status line of the progress block uses `size-3.5`
  (`file-view-step.svelte:559`), the subtitle loading spinner in the menu too
  (`video-player.svelte:809`). Fix: `size-4`.
- **P-13 nit** · Player page · both · §3 Type scale (four sizes; the large number is the one exception).
  "recovered" is `text-base` (16 px; metrics fonts). Fix
  (`file-view-step.svelte:488`): `text-sm`.
- **P-14 nit** · Player error · both · §3 Player frame (white at 100 / 80 / 60 %).
  "Recovery carries on." is `text-white/50`. Fix: `text-white/60`.
- **P-15 nit** · Player loading · 1920 · §5.4 (progress block centred).
  With fewer pieces than a row (13 here) the piece map sits at the left of
  the 768 px block under centred text (`player-loading-1920-*`). Fix
  (`piece-map.svelte`): when `rows === 1`, the canvas is
  `cols × (cell + gap) − gap` wide and centred (`mx-auto`).
- **P-16 nit** · Player page · both · §1.2, §1.3, §4.1 Tooltip.
  The piece map's hover detail is a hand-built popover (`bg-popover border
  shadow-lg`), unlike the app's `Tooltip` look, and has no touch or keyboard
  way in. Fix: give it the Tooltip content's classes (`bg-foreground
  text-background rounded-md px-3 py-1.5 text-xs`), and on touch show it on
  tap (`pointerdown` with `pointerType !== "mouse"`).
- **P-17 nit** · Other videos dialog · both · §3 Type scale.
  The dialog title "Choose another video" is `font-medium` at 16 px
  (`file-view-step.svelte:595`). Fix: `text-lg font-medium` (the page title
  size). The rest of the dialog matches §4.1 / §5.5 (see §8 item 7 below);
  its rows are L-01.

### U5-04 Lists, dialogs, menus

Files: `list-row.svelte`, `file-tree.svelte`, `file-select-step.svelte`,
`saved-badge.svelte`, `diagnostics-menu.svelte`, `mode-toggle.svelte`, and
from the shared files `ui/button`, `ui/toggle`, `ui/tabs`, `ui/switch`,
`ui/slider`, `page-shell.svelte`, `lib/magnet/files.ts` (S-01…S-05, S-09).

- **L-01 must** · File select, Other videos dialog · both · §4.2 ListRow, §5.3 ("the file tree, made of ListRows"), §8 item 2.
  File-tree rows are built apart from `ListRow`: one 32 px line, the size
  on a wrapped line of its own at 375 (`file-select-375`), no list border or
  dividers, while Saved and History use `ListRow`. Fix: `ListRow` gains an
  optional `leading` snippet (the tree guides, chevron and folder / film
  icon) and a `current` flag (`aria-current`, `bg-accent`); file rows: name
  line with the badge slot (Saved / Partial / Current), meta line "256.00 KB";
  folder rows: name, meta "2 videos · 320.00 KB", `aria-expanded`; the list
  is `LIST_CLASS`.
- **L-02 must** · File select, Other videos dialog · both · §4.1 Badge, §8 item 1.
  `saved-badge.svelte` still hand-rolls two spans with `leading-5` and
  `leading-[18px]`. Fix: `<Badge variant="secondary"><CheckIcon />Saved</Badge>`
  and `<Badge variant="dashed" class="tabular-nums">Partial · {partialPercent(…)}</Badge>`,
  the markup Library uses today (A-06 then switches Library to it).
- **L-03 should** · File select, Other videos dialog · both · §4.1 Input (search and filter fields have a leading search icon), §1.3.
  The filter has no search icon and is `type="search"` (Chromium's own
  clear ×), while History's search is `type="text" role="searchbox"` with
  the icon. Fix (`file-tree.svelte`): the same wrapper as `library-step.svelte`
  (relative box, `SearchIcon` `absolute left-2.5 size-4`, `pl-8`), `type="text"`,
  `role="searchbox"`, `enterkeyhint="search"`.
- **L-04 should** · File select · both · §4.3 Titles, §5.3, §8 item 8.
  The title is centred with `md:mt-6`, and the subtitle reads
  "9 videos · select one". Fix (`file-select-step.svelte`): left-aligned
  block (drop `text-center md:mt-6`), subtitle "N videos · pick one".
- **L-05 should** · Home · 375 · §4.3 (labelled top-bar buttons collapse to icons on mobile), §5.1, §8 item 5.
  Diagnostics keeps its label at 375 (121 × 32 beside the 32 × 32 Library
  icon). Fix (`diagnostics-menu.svelte`): S-02's `size="sm-collapse"`,
  label in `<span class="max-sm:sr-only">`, `aria-label="Diagnostics"`.
- **L-06 should** · Diagnostics menu · both · §4.3 (destructive actions always use ConfirmDelete), §1.6 (no modals).
  "Delete diagnostics" asks with `window.confirm()`. Fix: the item stays
  open on select (`closeOnSelect={false}`) and turns into a `destructive`
  "Delete" item for 4 s, driven by `ConfirmState`
  (`confirm-delete-state.ts`: same timings, the 400 ms guard).
- **L-07 should** · Theme menu · both · §4.1 DropdownMenu (radio items), §5.5 (a label heads a group).
  Light / Dark / System are plain items: no label, the current choice not
  shown. Fix (`mode-toggle.svelte`): `DropdownMenu.Label` "Theme", then a
  `DropdownMenu.RadioGroup value={userPrefersMode.current}` (mode-watcher)
  with three `RadioItem`s calling `setMode`.
- **L-08 nit** · File select, Other videos dialog · both · §4.3 (a status word is a Badge).
  "Current" is plain `font-medium` text in the row. Fix: a `Badge` once Q4
  settles which variant.

### Shared / other files

Each assigned to one fix task.

- **S-01 must → U5-04** · every screen · 375 · §7 Touch targets (44 × 44, from padding or `::after`), §8 item 10.
  `Button` `sm` and `icon-sm` are 32 px with no hit area beyond: top bar
  (Home, Library, Back, theme: 32 × 32 / × 32), row actions (Remove,
  Delete, Download: 32 × 32), Retry, `.torrent`, Search, Preferences,
  Expand / Collapse all, the dialog's Close, the speed panel's back, − and
  +, and the presets (`Toggle` `sm`, 54 × 32). Fix (`ui/button/button.svelte`,
  `ui/toggle/toggle.svelte`): `sm` and `icon-sm` (toggle `sm`) get
  `relative pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5 pointer-coarse:after:content-['']`
  (32 + 12 = 44, the look stays 32 px); where two such buttons sit closer
  than 12 px, `pointer-coarse:gap-3` (ListRow's action slot and its widths in
  `list-row.svelte`, the top bar `header` and its right group in
  `page-shell.svelte`, the speed panel rows).
- **S-02 should → U5-04** · Home and every top bar · 375 · §4.1 Button ("On mobile a labelled button may become `icon-sm` (`max-sm:` label `sr-only`)"), §1.2 (one variant, no one-off classes), §8 item 5.
  No shared way to collapse a labelled top-bar button. Fix
  (`ui/button/button.svelte`): a size `sm-collapse` = the `sm` classes plus
  `max-sm:w-8 max-sm:gap-0 max-sm:px-0` (documented in design.md §4.1, Q8);
  used by Library (A-02) and Diagnostics (L-05). Land it first: A-02 waits
  for it.
- **S-03 should → U5-04** · Library · 375 · §7 Touch targets.
  Tab triggers are 29 px tall (Saved 59 × 29, History 66 × 29). Fix
  (`ui/tabs/tabs-trigger.svelte`, whose `after:` draws the line variant):
  `pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:-inset-y-2 pointer-coarse:before:content-['']`.
- **S-04 should → U5-04** · Library Saved · 375 · §7 Touch targets.
  The "Complete only" switch's hit area is 54 × 34 (`after:-inset-y-2` on an
  18 px track). Fix (`ui/switch/switch.svelte`): `after:-inset-y-3.5` (18 + 28 = 46).
- **S-05 nit → U5-04** · Speed panel · 375 · §7 Touch targets.
  The slider thumb is 16 × 16 and the slider root as thin. Fix
  (`ui/slider`): on `pointer: coarse` the root gets `py-3.5` (the track
  keeps its height), so a press anywhere 44 px tall moves it; P-07 reuses it
  for the volume.
- **S-06 nit → U5-03** · Library rows, player · both · §3, §8 items 4 and 5.
  `download-button.svelte` keeps an unused labelled branch with the
  `max-sm:w-8 max-sm:px-0` hack (only `iconOnly` and `inPlayer` are used:
  `library-step.svelte`, `video-player.svelte`), and a failed save shows the
  icon in raw `text-red-400`. Fix: drop the labelled branch; the error icon
  `text-destructive`.
- **S-07 must → U5-03** · Download tooltip · both · §2 (nothing clipped).
  The disabled Download's tooltip is cut by the frame's right edge (metrics:
  `clipped by div "Video player"`, a 250 px tooltip at x = 1221 in a frame
  ending at 1456; at 375 the same). Fix (`download-button.svelte`, and the
  volume tooltips in `video-player.svelte`): `Tooltip.Content`
  `collisionBoundary={inPlayer.portal} collisionPadding={8}`, as the
  settings menu.
- **S-08 should → U5-03** · Cast failure · 375 · §6.3 ("A failure line says what happened…; a long name is cut, never ': playing here'").
  At 375 the line cuts what happened, not the name: "Living Room TV
  couldn't play thi…: playing here" (metrics `ellipsis`). Fix
  (`cast/cast-overlay.svelte` + `cast/view.ts`): only the device name goes in
  the truncating span; " couldn't play this video: playing here" is the
  non-shrinking tail; below `sm` the pill may wrap to two lines
  (`max-sm:whitespace-normal max-sm:line-clamp-2`).
- **S-09 nit → U5-04** · Library, file tree · both · §4.1 Badge ("Partial · NN %").
  `partialPercent` (`lib/magnet/files.ts:31`) gives "35%" where design.md
  and the rest of the app write "35 %" (download tooltip "· 28 %",
  "(12.6 %)"). Fix: `${n} %` and `<1 %`, and its unit test.

## design.md §8, item by item

| # | item | status after U1…U4 | evidence / finding |
|---|---|---|---|
| 1 | `saved-badge.svelte` hand-rolls two badges | Half fixed: Library uses `Badge` `secondary` / `dashed` (`library-step.svelte:315-317`); `saved-badge.svelte` (file tree) still hand-rolled | L-02 (and A-06) |
| 2 | Rows built separately | Half fixed: `ListRow` (`list-row.svelte`) for Saved and History; the file tree still has its own rows | L-01 |
| 3 | `.control` class and native range | Half fixed: every player control (cast, download included) uses the one `.control` class; speed uses `Slider` (`playback-speed.svelte`); the volume is still a native range | P-07 |
| 4 | Raw colours in the player; the page's amber alert | Half fixed: the page's alert is gone (U3-03; no raw colour in `file-view-step.svelte`); the player still uses `amber-300` / `red-400` | P-08, S-06 |
| 5 | Top bars collapse differently | Open: `max-sm:w-8` on Library, nothing on Diagnostics | S-02, A-02, L-05, S-06 |
| 6 | Share toggle as a bordered native checkbox | Fixed (U2-01): "Share with peers" is a `Switch` row of the Preferences menu (`preferences-menu.svelte`); no toggle in the top bar (`home-idle-*`) | none |
| 7 | "Other videos" hand-built `<dialog>` | Fixed for the anatomy: native `<dialog>` only (no bits-ui Dialog in `ui/`), header with title, torrent name and `ghost icon-sm` Close, border `rounded-lg`, `w-[min(42rem,calc(100vw-2rem))]`, `max-h-[85dvh]`, sticky filter (`file-view-step.svelte:585-610`, `other-videos-dialog-*`) | P-17 (title size), L-01 (rows) |
| 8 | Titles: file select centred | Library fixed (left `text-lg`); file select still centred | L-04 |
| 9 | Progress block adds and removes lines | Fixed (U3-02): every line always rendered, `—` until known (`player-loading-*`: "ETA —", "video — Mbit/s"); stream-session.ts asserts the block's height within 0.5 px from first snapshot to complete | none |
| 10 | Top-bar buttons 32 px on mobile | Open: Home, Library, Back, theme 32 × 32 hit area at 375 (metrics) | S-01 |
| 11 | Player controls 36 × 36 on every pointer | Open: 36 × 36 at 375 with `pointer: coarse` (metrics); the mobile control set not done | P-03, P-04, P-05 |

## Questions for the human: decisions (2026-12-17)

Asked by the tech lead after the audit; the answers are in design.md
(§3, §4.1, §4.2, §4.3, §5.5, §6, §7). Each one that needs work is a
finding of its task:

| # | decision | work |
|---|---|---|
| Q1 | Menu items are 44 px tall on touch (`pointer: coarse`); 32 px with a mouse. | **D-01 must → U5-04**: `ui/dropdown-menu` items (item, checkbox, radio, sub-trigger) get `pointer-coarse:py-3` (or `min-h-11`); the speed panel and switch rows keep their own height if already ≥ 44. |
| Q2 | Text inputs are 44 px on touch. | **D-02 must → U5-04**: `ui/input` gets `pointer-coarse:h-11`. |
| Q3 | The badge stays right-aligned on line 1 at every width; a long name wraps beside it. | **D-03 should → U5-04**: `list-row.svelte` line 1 `flex-nowrap` at all widths (name `min-w-0 flex-1`, badge `shrink-0 self-start`). |
| Q4 | "Current" is an `outline` Badge. | **L-08 → U5-04**, now `should`: `<Badge variant="outline">Current</Badge>` in the row's badge slot. |
| Q5 | (tech lead) The placeholder must not split words. | **D-04 nit → U5-02**: `placeholder-shown:break-normal` on the home textarea. |
| Q6 | The can't-play overlay shows a plain sentence; the raw player error goes to the Diagnostics report only. | **D-05 should → U5-03**: map the player's error to a sentence (format not supported by this browser / the file looks damaged / generic), keep the raw text out of the overlay and add it to the Diagnostics report (no file names). |
| Q7 | (tech lead) `text-base` in the home textarea below `md` is a listed exception (iOS zoom). | none (design.md §3) |
| Q8 | `sm-collapse` is a Button size, written in design.md §4.1. | S-02 done by the tech lead before the fix wave. |
| Q9 | Back keeps its label on mobile: the one exception to collapsing. | none (design.md §4.3) |
| Q10 | Tooltips inside the player frame look as the page's tooltips in the dark theme, whatever the page theme, and stay inside the frame. | **D-06 should → U5-03**: with P-01 (`dark` on the frame) and S-07 (tooltips portaled into the frame with its collision boundary), check every player tooltip (Download, volume, speed tag is outside the frame) in the light theme. |

Landed by the tech lead before the fix wave (so U5-02 and U5-04 can run
in parallel): **S-02** (`sm-collapse` in `ui/button/button.svelte`) and
**L-02** (`saved-badge.svelte` on `Badge`). U5-02 uses both (A-02, A-06);
U5-04 still owns `ui/button` for S-01.

## For the tech lead

- **Order inside U5-04 / between tasks:** S-02 (`sm-collapse`) must land
  before A-02 (U5-02) uses it; S-01 changes `ui/button`, which every task's
  screens use, so their screenshots change too.
- **P-04 and the Cast e2e:** hiding mute below `sm` breaks cast-session.ts
  step 2's 375 px check (mute aria-disabled with a tooltip on a tap). §6's
  table (no mute on mobile) and §6.3 ("both controls stay in the bar")
  agree only if the mobile bar has no mute at all; the check should then
  assert mute is hidden at 375 and keep the tooltip check at 1280.
- **The dialog's file:** the "Other videos" `<dialog>` is in
  `file-view-step.svelte` (U5-03), its rows in `file-tree.svelte` (U5-04):
  P-17 and L-01 touch the same screen from two files.

## Status after the fixes (U5-02 … U5-04)

Every finding is fixed. Where the fix differs from the one proposed above,
the reason is given. The layout e2e of U5-05 (`e2e:layout`) checks the
touch targets, overflow and clipping at both viewports.

| finding | task | status |
|---|---|---|
| A-01 … A-06, D-04 | U5-02 | Fixed as proposed. A-05: the Search button is `aria-disabled` with a Tooltip; `ui/button` dims `aria-disabled` (`aria-disabled:opacity-50`, no press feedback), so no one-off class. |
| P-01 … P-09, P-11 … P-17 | U5-03 | Fixed as proposed. P-04 hides mute and volume with `{#if}` rather than `max-sm:hidden` (the scoped `.control` display rule wins over Tailwind's `hidden`); cast-session.ts checks them absent at 375 and disabled with the tooltip at 1280. P-05: the three ⚙ panels (Speed, Subtitles, Audio) share one header ("Back to settings" row, title, value). |
| P-10 | U5-03 | Fixed differently: the seek bar keeps its 16 px box and gets a 44 px `::before` hit area on touch (a taller box pushed the bar's layout). |
| §6.1 on mobile | U5-03 | With 44 px rows the ⚙ menu doesn't fit in the 190 px frame at 375. Human decision (2026-12-18): below `sm` and outside fullscreen it opens over the page, still `dark` (design.md §6.1). |
| S-06, S-07, S-08, D-05, D-06 | U5-03 | Fixed as proposed. S-08: the line is at most two lines at 375, only the device name truncates. D-05: `player/errors.ts` (three sentences); the raw text already reaches the Diagnostics report (scrubbed). |
| L-01, L-03 … L-08 | U5-04 | Fixed as proposed. L-01: `ListRow` gained `leading`, `current`, `expanded`, `disabled`. L-06: the armed item repeats the action ("Delete diagnostics"), as §4.2 asks of labelled confirms. |
| L-02, S-02 | lead | Landed before the fix wave (`SavedBadge` on `Badge`; `sm-collapse`). |
| S-01 | U5-04 | Fixed with a 7 px `::after` (not 6): the pseudo-element is placed from the padding box, inside the 1 px border. Neighbouring 32 px buttons sit 14 px apart on touch (`pointer-coarse:gap-3.5`). |
| S-03 | U5-04 | Fixed with `-inset-y-2.25` (border, as S-01): 45 px. |
| S-04, S-09, D-01, D-02, D-03 | U5-04 | Fixed as proposed. |
| S-05 | U5-04 | Fixed with `min-h-11` on the slider root on touch (`py-3.5` gave 34 px: the thumb is absolute). The 16 px thumb itself is not the target; the root is. |
| U5-05 (found by `e2e:layout`) | lead | Subtitles were drawn inside the control bar (over the time, under the gradient) while it showed: fixed in `video-player.svelte` (cues lifted above the bar; docs/player.md › Tracks and subtitles). The other first-run failures were the tool's: the volume Slider's root found by bits-ui's `data-slider-root` (a Tooltip trigger merged into it replaces `data-slot`), and accessible names kept whole for matching (a 64-character device name). |
