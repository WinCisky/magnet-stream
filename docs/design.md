# UI design

The reference for every screen of `apps/web`: UI work follows this
document, and `npm run e2e:layout -w tools/e2e` checks the app against it.
If a change and this document disagree on layout, ask the human. Don't
pick one.

Most of what the app looks like today is right: a neutral shadcn-svelte
theme, one content width, a prompt-like home, a dark video frame. This
document writes those choices down as rules, fills the gaps the new
features open, and lists the inconsistencies found so far.

## 1. Principles

1. **Minimal.** One primary action per screen. Secondary actions are
   outline or ghost buttons. Anything rare goes in a menu.
2. **Basic components.** Build from the primitives in §4 only. A new
   look needs a new primitive or variant here first, never a one-off
   class string.
3. **Similar things look the same.** A list row, an icon button, a status
   line or a badge looks identical on every screen it appears on (§4.3).
4. **No layout shift.** Text that updates (rates, percentages, counts,
   times) never moves its neighbours:
   - numbers use `tabular-nums` with a fixed number of decimals
   - lines are always rendered: a placeholder (`—`) stands in for a value that isn't known yet
   - live text refreshes at most about once a second
5. **Colour is for status only.** The UI is neutral (grey scale tokens).
   Hue appears only for meaning: destructive red, the speed tag scale, the
   piece map palette. There are no decorative accents.
6. **Honest and quiet.** Progress and problems are shown in place, as one
   line or a tag. There are no alert boxes, modals or toasts for states
   that fix themselves.

## 2. Reference viewports

| name | size | Tailwind range |
|---|---|---|
| Mobile (iPhone SE) | 375 × 667 CSS px, touch | below `sm` (< 640 px) |
| Desktop | 1920 × 1080, mouse | `md` and up; content capped at `max-w-5xl` |

- Every screen must work at both sizes in light and dark: no horizontal
  scroll, nothing clipped, nothing overlapping.
- `sm` (640 px) is the only breakpoint for layout changes such as label
  to icon, or row to column. `md` only adds vertical room, as in the
  `md:mt-6` under the top bar.
- The page width is `PAGE_WIDTH` from `page-shell.svelte`
  (`mx-auto w-full max-w-5xl px-4`). Narrow content (the home prompt,
  progress text) uses `max-w-2xl` or `max-w-3xl`, centred.
- The video is full content width, `aspect-video`. In fullscreen it fills
  the screen.

## 3. Tokens

- **Colours:** the existing oklch variables in `src/styles/global.css`
  (`--background`, `--foreground`, `--muted`, `--muted-foreground`,
  `--border`, `--primary`, `--destructive`, …) for light and dark. Raw
  Tailwind colours (`amber-500`, `red-400`, …) are not used outside the
  player frame.
- **Status scale** (new, used only by the speed tag, §5.4): a hue
  interpolated in oklch:
  - red `oklch(0.63 0.2 25)` at ratio ≤ 0.8
  - yellow `oklch(0.8 0.16 85)` at ratio 1.0
  - green `oklch(0.7 0.17 150)` at ratio ≥ 1.5

  The tag shows it as a tinted background (about 15 % alpha) and a
  coloured dot. The text stays `--foreground`, for contrast in both
  themes.
- **Player frame:** always dark, whatever the theme: black background,
  white text at 100 / 80 / 60 % opacity. Menus opened from the player use
  the `dark` class, as they already do.
- **Radius:** `--radius` (0.625 rem). Buttons and inputs use `rounded-md`,
  lists and cards `rounded-md`, the home prompt `rounded-2xl`, pills
  `rounded-full`.
- **Type scale:** four sizes and two weights:

  | use | class |
  |---|---|
  | Home headline only | `text-2xl sm:text-3xl font-medium` |
  | Page title | `text-lg font-medium` |
  | Body, list names, buttons | `text-sm` (`font-medium` for names) |
  | Secondary lines, badges, hints | `text-xs text-muted-foreground` |

  The large "% recovered" number (`text-2xl font-semibold`) is the one
  exception, and it is listed here. The home prompt's textarea is
  `text-base` below `md` (16 px keeps iOS from zooming on focus): an
  exception too (U5, Q7).
- **Spacing:** a 4 px grid. Between page sections `gap-5`, inside a group
  `gap-2`, inside a row `gap-1` or `gap-2`.
- **Icons:** lucide. `size-4` in buttons, rows and menus. `size-5` in the
  player controls. `size-3` inside badges.

## 4. Component hierarchy

### 4.1 Primitives (`src/lib/components/ui/`)

| primitive | variants in use | rule |
|---|---|---|
| `Button` | `default` (the primary action, one per screen), `outline` (top bar, secondary actions), `ghost` (row actions, inline actions), `destructive` (the confirm step of a delete only) | Sizes: `sm` with a label, `icon-sm` icon-only, `sm-collapse` (a labelled top-bar button that is `sm` from `sm` up and `icon-sm` below it, its label in `max-sm:sr-only`). Nothing else outside the player. It keeps an `aria-label`. |
| `Input` / `Textarea` | default | Search and filter fields use `Input` with a leading search icon. 44 px tall on touch (`pointer: coarse`), 36 px otherwise. |
| `Switch` (new) | default | Every on/off preference or filter: preferences menu, "Complete only". There are no bare checkboxes. |
| `Slider` (new) | `default` (the speed, in menus), `player` (volume, on the player's control bar: the seek bar's white on `white/20`, a 12 px white thumb) | The playback speed and volume. |
| `Tabs` (new) | default (underline or segmented, one style app-wide) | Saved / History. |
| `Badge` (new) | `secondary` (Saved ✓), `dashed` (Partial · NN %), `outline` (Current, the file playing, in the file tree), `status` (speed tag: a coloured dot, no fill) | Replaces the hand-rolled spans of `saved-badge.svelte`. |
| `DropdownMenu` | default; checkbox, radio and switch items | Every menu: theme, diagnostics, preferences, audio, subtitles, player settings. |
| `Tooltip` (new) | default | Disabled controls explain why (the download button). Detail on the speed tag. It is never the only place where information lives on mobile: a tap opens the tooltip there. Inside the player frame (dark whatever the theme) tooltips look as they do on the page in the dark theme, and stay inside the frame. |
| `Dialog` | one style: border, `rounded-lg`, header with title, subtitle and close `ghost icon-sm` | "Other videos". Use bits-ui `Dialog` or the native `<dialog>` with this exact anatomy, not both. |

### 4.2 Composites (`src/lib/components/`)

| composite | used by | anatomy |
|---|---|---|
| `PageShell` (TopBar) | every page | Left: navigation (Home `outline icon-sm`, or Back `outline sm` with label) and page actions. Right: page-level tools, then the theme toggle. Height 32 px. |
| `ListRow` (new) | Saved, History, file tree, "Other videos" | One clickable area (`hover:bg-accent rounded-md px-2 py-1.5`): line 1 is the name (`text-sm font-medium`, `FileName` truncation) with an optional badge right-aligned (at every width: a long name wraps beside the badge, the badge never takes a line of its own); line 2 is the meta (`text-xs text-muted-foreground tabular-nums`). Trailing actions are `ghost icon-sm`, vertically centred, in a fixed-width slot so rows align. The list is `divide-y rounded-md border`. |
| `ConfirmDelete` (new, out of `saved-step`) | Saved row, "Delete all", History row, "Clear history" | Trash `ghost icon-sm` (in toolbars `ghost sm` with its label), then on click a `destructive sm` confirm for 4 s ("Delete" in rows; in toolbars it repeats the action: "Delete all", "Clear history"), then a spinner while working. Same timings everywhere; one confirm armed per page; a click within 400 ms of arming is ignored. |
| `StatusLine` | lookup progress, errors, player status | One line of `text-xs` or `text-sm`: muted for progress, `text-destructive` for errors, with an optional spinner `size-4` on the left. Inside the player frame: white 80 %. |
| `EmptyState` | Saved, History, no search match | One muted `text-sm` sentence, left-aligned, plus an action only if one helps. |
| `SpeedTag` (new) | player page | §5.4. |
| `PlayerControls` | player | §6. |
| `PreferencesMenu` (new) | home | §5.1. |
| `PlaybackSpeedPanel` (new) | player settings | §6.2. |

### 4.3 Consistency rules

- One component per kind of thing. A row of a list is a `ListRow`, a
  yes/no is a `Switch`, a status word is a `Badge`.
- **Top bars:**
  - every navigation button sits on the left: Home `outline icon-sm`, Back `outline sm` with label
  - page tools sit on the right
  - labelled top-bar buttons collapse to icons on mobile, the same way everywhere (`sm-collapse`); Back is the one exception: it keeps its label
- **Titles:** pages without a player (Library, file select) have a
  left-aligned `text-lg` title. The player page centres the file name under
  the video. Home has the headline.
- **Destructive actions** always use `ConfirmDelete`.
- **Loading** always uses `LoaderCircle animate-spin size-4` plus a
  muted word ending in "…".

## 5. Screens

### 5.1 Home

```
Mobile (375)                         Desktop (1920, content max 1024)
+-------------------------------+    +----------------------------------------------+
|[Library] [Diag]          [o]  |    |[Library] [Diagnostics]                   [o] |
|                               |    |                                              |
|   * What do you want to       |    |        * What do you want to watch?          |
|     watch?                    |    |  +----------------------------------------+  |
| +---------------------------+ |    |  | Paste a magnet link, or drop a .torrent|  |
| | Paste a magnet link...    | |    |  | Enter to search      [.torrent]  (^)   |  |
| | Enter to search [^] (^)   | |    |  +----------------------------------------+  |
| +---------------------------+ |    |  [Preferences v]                             |
| [Preferences v]               |    |                                              |
+-------------------------------+    +----------------------------------------------+
```

- **Top bar:**
  - "Library" (`outline sm`, icon plus label; icon only on mobile), then Diagnostics.
  - The theme toggle sits on the right.
  - The "Share with peers" toggle is gone from the top bar.
- **Preferences:** a `ghost sm` button with a settings icon, the label
  "Preferences" and a chevron. It sits directly under the prompt,
  left-aligned with it. It opens a `DropdownMenu` (`align="start"`,
  `w-80`, full width minus the margins on mobile) with three switch rows:

  | row | sub-line (text-xs muted) | default |
  |---|---|---|
  | Share with peers | Upload pieces you have to peers that send you pieces. | off |
  | Save partial video chunks | Keep what you watched on this device to resume later. Off: deleted when you close the video. | off |
  | Incognito | Don't add what you open to History. | off |

  Each row is a whole clickable area, with the label on the left, the
  `Switch` on the right and the sub-line under the label. The menu stays
  open while switches are toggled. Changes save at once; there is no
  "Save" button.
- Lookup progress and errors stay where they are: the status line inside
  the prompt, and the error with Retry under it. The error sits under the
  Preferences button so the button doesn't jump.

### 5.2 Library (`?library=saved|history`)

```
Mobile                                 Desktop
+-------------------------------+      +--------------------------------------------+
|[<- Back]                 [o]  |      |[<- Back]                               [o] |
| Library                       |      | Library                                    |
| [ Saved | History ]           |      | [ Saved | History ]                        |
| 3 videos . 4.2 GB . 1 partial |      | 3 videos . 4.2 GB . 1 partial              |
| (o) Complete only  [Delete..] |      |          (o) Complete only   [x Delete all]|
|+-----------------------------+|      |+------------------------------------------+|
||Name.mkv     [Saved]  [v] [x] ||      || Name.mkv            [Saved]     [v] [x]  ||
||Show / S1 . 1.4 GB           ||      || Show / S1 . 1.4 GB                       ||
|+-----------------------------+|      |+------------------------------------------+|
+-------------------------------+      +--------------------------------------------+
```

- Title "Library", then `Tabs`, then a toolbar row, then the list.
- **Saved toolbar:**
  - on the left, the summary (`text-xs muted`)
  - on the right, the "Complete only" `Switch` with its label, then "Delete all" (`ConfirmDelete`)
  - on mobile the toolbar wraps onto two lines: the summary, then the controls
  - "Complete only" filters the list only; the summary always counts everything
- **History toolbar:**
  - a search `Input` (full width on mobile, `max-w-sm` on desktop), then "Clear history" (`ConfirmDelete`)
  - each row: the torrent name; the meta line reads "opened 2 h ago · last: file name" (or the info-hash prefix when there is no name)
  - row actions: remove (`ConfirmDelete`)
  - a click on the row opens the magnet
- **Empty states:**
  - Saved: "Nothing saved yet. Turn on 'Save partial video chunks' in Preferences to keep what you watch."
  - Saved with "Complete only" on and nothing complete: "No complete video yet."
  - History: "Nothing here yet." In incognito it adds: "Incognito is on: nothing is being added."
    With entries and Incognito on, the same sentence sits above the list as a `text-xs` muted line.
  - No match: "No match for '…'."
  - A tab's toolbar is hidden while that tab is empty.
- Switching tab replaces the URL (`replaceState`). It does not add a
  history entry.

### 5.3 File select

- The top bar holds Home only.
- The left-aligned `text-lg` title is the torrent name, with the subtitle
  "N videos · pick one".
- Below it, the file tree, made of `ListRow`s with the folder rows' tree
  lines. The filter `Input` appears from 8 videos up, as today.

### 5.4 Player page

```
Mobile                                  Desktop
+-------------------------------+       +----------------------------------------------+
|[H] [= 12]                [o]  |       |[H] [= Other videos 12]                   [o] |
|+-----------------------------+|       |+--------------------------------------------+|
||           VIDEO             ||       ||                  VIDEO                     ||
||> 0:12/45:00    [C][v][*][F] ||       ||> << >> vol- 0:12/45:00 [C][v][S][A][*][F]  ||
|+-----------------------------+|       |+--------------------------------------------+|
|        Show / Season 1        |       |               Show / Season 1                |
|        Episode 01.mkv         |       |               Episode 01.mkv                 |
|  42.3 % recovered  * 2.1 MB/s |       |        42.3 % recovered  * 2.1 MB/s          |
|  [piece map]                  |       |  [piece map]                                 |
|  legend                       |       |  legend                                      |
|  296 / 702 . 0.6 of 1.4 GB    |       |  296 / 702 pieces of 2 MB . 0.6 of 1.4 GB    |
|  peers . details              |       |  peers . playback window . requests          |
+-------------------------------+       +----------------------------------------------+
Controls: C cast, v download, S subtitles, A audio, * settings, F fullscreen.
```

- **Top bar:**
  - left: Home and "Other videos" (the count only on mobile)
  - right: the theme toggle only
  - the search button is gone, and so is the top-bar download: download lives in the player (§6)
- **Order:** the video first (under the top bar), then the title block,
  then the progress block.
- **Title block:** under the video, centred. Folders in `text-sm muted`
  (only when the file is in a folder), the file name in `text-lg
  font-medium`. The size and piece count are in the progress block only.
- **Progress block** (`max-w-3xl`, centred, fixed height):
  1. "NN.N % recovered" (the percent always has one decimal, in a
     fixed-width box sized for "100.0", right-aligned), with the **speed
     tag** on the same line to the right, at every width.
  2. The piece map, then the legend.
  3. The details lines (`text-xs muted`), each always rendered:
     "verified / total pieces of P · X of Y · ETA m:ss" (every field
     always present, "pieces of P" from `sm` up; while complete it reads
     "· complete"; the rate is not in this line: it is in the tag), peers,
     playback window, requests. Errors (storage, swarm) take the last line
     in `text-destructive` and replace no other line.
- **Speed tag:** a `Badge` `status`: a coloured dot and the text, no fill.

  | state | text |
  |---|---|
  | Measuring | the rate so far, "0.0 KB/s" until there is one (neutral dot) |
  | rate | "2.1 MB/s" (no ratio) |
  | Complete | "Complete" (green) |

  - It has a fixed width, text left-aligned, so changes in the number don't move it.
  - The tooltip (tap on mobile) shows the rate, the rate needed at the
    current speed, and the relay server status ("asking the relay server
    to join…", "relay joined · N peers").
- Nothing else on the page shows "slower than the video". The tag's colour
  is the signal.

### 5.5 Dialogs and menus

- **"Other videos":** one dialog, header (title, torrent name, close),
  then a scrolling file tree with a sticky filter. Width
  `min(42rem, 100vw - 2rem)`, height at most `85dvh`.
- **Menus:** item height and padding from the `DropdownMenu` defaults,
  44 px tall on touch (`pointer: coarse`, §7). A label
  (`DropdownMenu.Label`) heads a group. Switch rows and radio rows
  don't mix in one group.

## 6. Player controls

The control bar sits over a gradient at the bottom of the frame, with the
seek bar above it, as today. Controls are 36 × 36 px (`.control`) and
44 × 44 px on touch (`pointer: coarse`), with `size-5` icons. They are
ordered left to right:

| control | desktop | mobile (< 640 px) |
|---|---|---|
| Play / pause | ✓ | ✓ |
| Back / forward 10 s | ✓ | — (double-tap sides is not planned; use the seek bar) |
| Mute + volume slider | ✓ | — (device volume) |
| Time "0:12 / 45:00" | ✓ | ✓ (`tabular-nums`) |
| *spacer* | | |
| Cast | ✓ when available | ✓ when available |
| Download | ✓ (disabled until complete) | ✓ (disabled until complete) |
| Subtitles | ✓ when tracks exist | in ⚙ menu |
| Audio track | ✓ when > 1 | in ⚙ menu |
| Settings ⚙ (speed, plus subtitles and audio on mobile) | ✓ | ✓ |
| Fullscreen | ✓ | ✓ |

- **Download:**
  - The icon button is always shown.
  - Until the file is complete it is disabled (50 % opacity). Its tooltip
    reads "Available when fully downloaded · NN %", and it is reachable by
    keyboard (`aria-disabled`, not `disabled`), so the tooltip can show.
  - While saving, a spinner replaces the icon. A failed save shows the icon
    in red with the error in the tooltip.
  - When the video can't be played, the error overlay keeps the Download
    control under its message (same states and tooltip). The message is a
    plain sentence ("This video can't be played here", then why in words);
    the player's raw error text goes to the Diagnostics report only.
- **Mute + volume:** while casting they are disabled, not hidden: §6.3.
- **Cast:** see §6.3.

### 6.1 Settings menu (⚙)

It is a `DropdownMenu` inside the frame (`portalProps={{ to: frame }}`,
`dark`). The first level is a list of rows with label and value:
"Speed · 1.25×", plus "Subtitles · English" and "Audio · Track 2" on
mobile. A row opens its panel in the same menu (a sub-menu on desktop, the
panel replacing the list on mobile, with a back row).

Below `sm` and outside fullscreen the frame is too short for 44 px rows
(about 190 px at 375), so there the menu opens over the page, upward from
⚙, still `dark` (decided by the human, 2026-12-18, U5). In fullscreen
and from `sm` up it stays inside the frame.

### 6.2 Playback speed panel

```
+----------------------------------+
| < Speed                  1.35x   |
| [-] -------o---------------- [+] |   slider 1-3, step 0.05
| [1] [1.25] [1.5] [2] [3]         |   presets: toggle-group, current highlighted
+----------------------------------+
```

- The value is shown with two decimals, trailing zeros trimmed (`1×`,
  `1.25×`, `1.35×`).
- − and + are `ghost icon-sm` buttons, a 0.05 step each, disabled at the
  ends. Presets highlight only on an exact match.
- Keyboard: arrows on the slider. Shift+> and Shift+< anywhere in the
  player step by 0.25.

### 6.3 Cast

Settled before U4-05 (UX-Q1 path B, docs/decisions/cast.md: the Cast SDK
and our own receiver, so the device's name is known):

- The cast icon appears whenever a device is available, whatever the
  file's container or codecs (every file is tried: docs/decisions/cast.md,
  2026-12-16). A file the TV rejects ends the cast with the line "This
  video can't play on <device>: playing here" and hides the icon for that
  file only. It never shows as a dead button.
- **While connecting:**
  - the icon pulses (off with `prefers-reduced-motion`)
  - the status line in the frame reads "Connecting to <device>…"
  - "Cancel" is in the cast menu
- **While casting:**
  - the frame shows a dark still with "Playing on <device>" centred
  - the controls drive the remote; the speed tag and progress block go on
    as before
- **On failure:**
  - one status line in the frame, for example "Lost the connection to the Chromecast: playing here", for 5 s
  - local playback continues from the same position
  - there is no modal

How U4-05 builds it (`src/lib/cast/view.ts` maps every state of the Cast
machine to what shows; `cast-button.svelte`, `cast-overlay.svelte`):

- The icon is a `.control` (lucide `cast`). Its accessible name is "Cast
  to a device", then "Connecting to <device>: cast menu" / "Playing on
  <device>: cast menu". While connecting or casting it opens the cast
  menu: a label ("Connecting to <device>…" / "Playing on <device>") and
  one action, "Cancel" or "Stop casting".
- The line reads "Connecting…" until a device is picked, with a spinner.
  While connecting the page's picture stays, paused.
- The dark still covers the picture; "Playing on <device>" and, under it,
  what the receiver does ("Loading…", "Waiting for data…", "Reconnecting…"
  with a spinner; "Paused", "Ended") sit centred in the space above the
  control bar. Below `sm` the icon is left out and the title is `text-sm`,
  at most two lines. The controls stay shown while casting.
- A failure line says what happened, then ": playing here" ("the
  Chromecast" when the device has no name); a long name is cut, never
  ": playing here". Local playback continues from the receiver's last
  known position.
- When the cast button goes (Stop, Cancel, a failure) while it had focus,
  focus goes to the play control.

**Confirmed (2026-12-16, human; first proposed in U4-05):**

- **Where the status line sits:** the player's in-frame pill (`FramePill`,
  the same as "Loading…": `rounded-full bg-black/60`, white 80 %, `text-xs`,
  `text-sm` from `sm`, spinner or alert icon), centred at the top of the
  frame, in a polite live region.
- **One top slot for in-frame pills.** The cast line and the in-frame
  "Turn on sound" never overlap, at 375 px or any width: both sit in one
  container at the top centre of the frame (`flex-col items-center gap-2`),
  the cast line first, then "Turn on sound", each the shared `FramePill`
  ("Turn on sound" is its light button variant: white 90 % with black
  text, so it reads as something to press). "Turn on sound" alone sits
  where the cast line would (it moved from the top left).
- **The button while a cast ends:** hidden during the 5 s error line and
  while the session closes (`disconnecting`), rather than shown disabled.
  A file the receiver refused gets no button again.
- **A session ended elsewhere** (Chrome's Cast menu, the TV, another
  sender): a plain line without the alert icon, "Casting ended: playing
  here", rather than no line (docs/decisions/cast.md R5 expects "no error
  line"). Diagnostics count it apart from failures.
- **Volume and mute while casting:** the receiver protocol has no volume,
  so both controls stay in the bar (the layout doesn't shift) but are
  disabled: `aria-disabled` (not `disabled`, as the Download control), with
  the tooltip "Volume is set on the TV" (a tap shows it too). The `m` key
  is ignored while casting (there is no volume shortcut). The page's own
  volume is untouched and applies again when playback comes back.
- **The audio language while casting:** the audio menu sends the pick to
  the TV. When the TV can't pick a track (its browser lacks
  `audioTracks`; the receiver says so), the menu keeps its list but
  disables it under one note in the menu's note style (as "Subtitles can't
  show until the page is reloaded"): "Audio language is set by the file
  on the TV", tied to the menu and its list by `aria-describedby`. No
  modal, no status line in the frame.
- **The receiver screen (TV, 1920×1080):** the remote's controls (Enter /
  play-pause toggles, ←/→ and rewind / fast-forward ±10 s) show a bottom
  bar for 3.5 s after a key and while paused: the play state's icon (64 px),
  a position bar and the time in `text-4xl`, white on the player's
  gradient (`from-black/85`); the status line moves above it. A small
  `text-2xl` line at the top right (white 60 %, inside the 5 % overscan
  margin), shown with the controls only, says the protocol version and
  whether the TV can pick the audio track ("audioTracks: yes/no"), for
  whoever tests on the device. A sender page of another protocol version
  gets "Update the page and cast again" on the TV. No names anywhere.
- **Touch targets:** 44 px for every player control stays an item of the
  U5 audit (§8, item 11), not done in U4.

## 7. States, accessibility, motion

- **Loading:** a spinner plus a word, in place: never a full-page overlay
  outside the player.
- **Empty:** an `EmptyState` (§4.2).
- **Errors:** a `StatusLine` in `text-destructive` where the action
  happened, with Retry when one exists.
- **Focus:**
  - focus rings come from the primitives (`ring-3 ring-ring/50`)
  - inside the player, a 2 px white outline
  - every icon-only control has an `aria-label`; disabled ones explain why in a tooltip
- **Touch targets:** at least 44 × 44 px on mobile, for top-bar buttons,
  menu items and text inputs too. This can come from the hit area
  (padding or `::after`) while the visual size stays 32 px.
- **Motion:** transitions under 200 ms, colour and opacity only. Spinners
  only while work is happening. `prefers-reduced-motion` turns off the
  pulse animations.
- **Text overflow:** file and torrent names go through `FileName`
  (wrapping at separators, never clipped silently). Numbers never wrap
  inside a value.

## 8. Known inconsistencies (input for the U5 audit)

Found while writing this document. Each one breaks a rule above:

1. `saved-badge.svelte` hand-rolls two badges with different line heights
   (`leading-5` vs `leading-[18px]`) instead of `Badge` (§4.1).
2. Rows: `saved-step.svelte` and `file-tree.svelte` build list rows
   separately, with different paddings and action alignment (§4.2
   `ListRow`).
3. The player's own controls use a custom `.control` class and native
   `<input type=range>`, while the rest of the app uses `Button` and will
   use `Slider` (§4.1). Keep the player look, but derive it from one
   variant.
4. Status colours inside the player use raw Tailwind colours
   (`text-amber-300`, `text-red-400`) and the page uses an
   `amber-500/40` alert box (§1.5, §3). The alert goes in U3-03.
5. Top bars mix `outline icon-sm` Home with `outline sm` labelled buttons
   that collapse differently on mobile (`max-sm:w-8` hacks vs `sr-only`)
   (§4.3).
6. The share toggle is a bordered `<label>` with a native checkbox, unlike
   any other control (§4.1 `Switch`). It moves in U2-01.
7. The "Other videos" picker is a hand-built `<dialog>`. It must keep the
   dialog anatomy of §4.1.
8. Titles: the Saved page uses a left `text-lg` h1, while file select
   uses a centred one (§4.3: left on non-player pages).
9. The progress block adds and removes lines (ETA, resting and banned
   peers, the playback window, "not saved"), so the page jumps (§1.4).
   This is fixed in U3-02.
10. Top-bar buttons are 32 px tall: below the 44 px touch target on mobile
    (§7).
11. Player controls (`.control`, the Cast button included) are 36 × 36 px
    on every pointer: §6 asks for 44 × 44 px on touch (`pointer: coarse`).
    Making them all 44 px overflows the bar at 375 px with today's
    controls; to fix with the mobile control set (U5-03, U5-05).
