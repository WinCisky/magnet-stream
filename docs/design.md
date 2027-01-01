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
   piece map palette, seeders and leechers of a search result. There are no
   decorative accents. The flags of the audio languages (§5.6) are pictures.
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
  `md:mt-3` above the video.
- The page width is `PAGE_WIDTH` from `page-shell.svelte`
  (`mx-auto w-full max-w-5xl px-4`). Narrow content (the home prompt)
  uses `max-w-2xl`, centred. Only the top bar is as wide as the window
  (§4.3).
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
- **Seeders and leechers** (`--seeders` green, `--leechers` red, one value
  per theme): text and icon of the two counts of a search result, at least
  4.5:1 on the page and on a hovered row. A count of 0 is muted.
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
| `Button` | `default` (the primary action, one per screen), `outline` (secondary actions), `ghost` (top bar, row actions, inline actions), `destructive` (the confirm step of a delete only) | Sizes: `sm` with a label, `icon-sm` icon-only, with an `aria-label`. Nothing else outside the player. |
| `Input` / `Textarea` | default | Search and filter fields use `Input` with a leading search icon; the plugin address field (§5.7) has none. A field that needs a button has it on its right, `gap-2`, on the same line at every width. 44 px tall on touch (`pointer: coarse`), 36 px otherwise. |
| `Switch` (new) | default | Every on/off preference or filter: preferences menu, "Complete only", a search plugin. There are no bare checkboxes. |
| `Slider` (new) | `default` (the speed, in menus), `player` (volume, on the player's control bar: the seek bar's white on `white/20`, a 12 px white thumb) | The playback speed and volume. |
| `Tabs` (new) | default (underline or segmented, one style app-wide) | Saved / History. |
| `Badge` (new) | `secondary` (Saved ✓), `dashed` (Partial · NN %), `outline` (Current, the file playing, in the file tree; what the title of a search result says), `default` (the resolution of a search result) | Replaces the hand-rolled spans of `saved-badge.svelte`. |
| `DropdownMenu` | default; checkbox, radio and switch items | Every menu: theme, diagnostics, preferences, audio, subtitles, player settings, the order and the filter of search results. |
| `Tooltip` (new) | default | Disabled controls explain why (the download button, the search button of an empty bar). It is never the only place where information lives on mobile: a tap opens the tooltip there. Inside the player frame (dark whatever the theme) tooltips look as they do on the page in the dark theme, and stay inside the frame. |
| `Dialog` | one style: border, `rounded-lg`, header with title, subtitle and close `ghost icon-sm` | "Other videos". Use bits-ui `Dialog` or the native `<dialog>` with this exact anatomy, not both. |

### 4.2 Composites (`src/lib/components/`)

| composite | used by | anatomy |
|---|---|---|
| `TopBar` | once, above every page (`magnet-flow.svelte`) | Left: Home and Library, words only. Right: Diagnostics and the theme, icons only. §4.3. |
| `PageShell` | every page | The page's content, at `PAGE_WIDTH`, under the top bar. |
| `ListRow` (new) | Saved, History, file tree, "Other videos", search results, search plugins (added, and found at an address) | One clickable area (`hover:bg-accent rounded-md px-2 py-1.5`): line 1 is the name (`text-sm font-medium`, `FileName` truncation) with an optional badge right-aligned (at every width: a long name wraps beside the badge, the badge never takes a line of its own); line 2 is the meta (`text-xs text-muted-foreground tabular-nums`). Trailing actions are `ghost icon-sm` (on the plugins page also a `Switch`, or an `outline sm` "Add", §5.7), vertically centred, in a fixed-width slot so rows align. The list is `divide-y rounded-md border`. |
| `ConfirmDelete` (new, out of `saved-step`) | Saved row, "Delete all", History row, "Clear history", search plugin row | Trash `ghost icon-sm` (in toolbars `ghost sm` with its label), then on click a `destructive sm` confirm for 4 s ("Delete" in rows; in toolbars it repeats the action: "Delete all", "Clear history"), then a spinner while working. Same timings everywhere; one confirm armed per page; a click within 400 ms of arming is ignored. |
| `StatusLine` | lookup progress, errors, player status, a search's progress and its failed plugins | One line of `text-xs` or `text-sm`: muted for progress, `text-destructive` for errors, with an optional spinner `size-4` on the left. Inside the player frame: white 80 %. |
| `EmptyState` | Saved, History, no search match, no search results, no plugins | One muted `text-sm` sentence, left-aligned, plus an action only if one helps. |
| `SpeedTag` (new) | player page | §5.4. |
| `PlayerControls` | player | §6. |
| `PreferencesMenu` (new) | home | §5.1. |
| `PlaybackSpeedPanel` (new) | player settings | §6.2. |

### 4.3 Consistency rules

- One component per kind of thing. A row of a list is a `ListRow`, a
  yes/no is a `Switch`, a status word is a `Badge`.
- **Top bar:** one, the same on every page and at every width. A page adds
  nothing to it: its own actions are in its content.
  - As wide as the window, 56 px tall, with margins of 16 px (24 px from
    `sm` up). The words and the icons sit on the margins, not their hover
    boxes. No border and no background. It scrolls away with the page.
  - Left: Home and Library, links (`ghost sm`) without an icon. The link of
    the page shown is in `--foreground`, with `aria-current="page"`; a link
    to another page is muted. Search results, file select, player and search
    plugins have no link of their own.
  - Right: Diagnostics (lucide `activity`), then the theme (lucide
    `contrast`), both `ghost icon-sm`. Their menus are aligned to the right
    (`align="end"`).
  - A plain click on a link changes page in place. Any other is the
    browser's, such as a new tab. A click on the page shown adds no history
    entry; on Home it also gives up a lookup and empties the box.
  - Library from the player closes the torrent, as Home does.
  - There is no Back button: Home and the browser's own do it.
- **Titles:** file select, search results and search plugins have a
  left-aligned `text-lg` title. The Library's is `sr-only`: the top bar
  already says where you are. On the player page the file name is under
  the video, on its left edge. Home has the headline.
- **Destructive actions** always use `ConfirmDelete`.
- **Loading** always uses `LoaderCircle animate-spin size-4` plus a
  muted word ending in "…".

## 5. Screens

### 5.1 Home

```
Mobile (375)                         Desktop (1920, content max 1024)
+-------------------------------+    +----------------------------------------------+
|Home  Library          (~) (%) |    |Home  Library                         (~) (%) |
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

In the drawings `(~)` is Diagnostics and `(%)` the theme (§4.3).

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

**Two modes.** With no search plugin on, the home is as drawn above
(*magnet mode*). With at least one on, the same box is a search bar
(*search mode*). Nothing moves between the two: only words change.

```
Mobile (375), search mode            Desktop (1920), search mode
+-------------------------------+    +----------------------------------------------+
|Home  Library          (~) (%) |    |Home  Library                         (~) (%) |
|                               |    |                                              |
|   * What do you want to       |    |        * What do you want to watch?          |
|     watch?                    |    |  +----------------------------------------+  |
| +---------------------------+ |    |  | Search for a video, or paste a magnet  |  |
| | Search for a video, or    | |    |  | link                                   |  |
| | paste a magnet link       | |    |  | Enter to search      [.torrent]  (^)   |  |
| | Enter to search [^] (^)   | |    |  +----------------------------------------+  |
| +---------------------------+ |    |  [Preferences v] [Search plugins · 2]        |
| [Preferences v]               |    |                                              |
|          [Search plugins · 2] |    |                                              |
+-------------------------------+    +----------------------------------------------+
```

| | magnet mode | search mode |
|---|---|---|
| placeholder | Paste a magnet link, or drop a .torrent file here | Search for a video, or paste a magnet link |
| accessible name of the box | Magnet link | Search for a video |
| hint, box empty or with a term | Enter to search | Enter to search |
| hint, box with a magnet | Enter to search | Enter to open the magnet |
| tooltip of the round button while the box is empty | Paste a magnet link first | Type what to search for first |
| accessible name of the round button | Search | Search |
| Enter, or the round button | opens the magnet | a term: the results page (§5.6); a magnet: opens it |

- **"Search plugins"** is a `ghost sm` button with the `puzzle` icon, on
  the line of "Preferences" (`gap-2`; the two wrap if they must, both
  left-aligned). It opens the plugins page (§5.7). With plugins on it
  reads "Search plugins · 2" (`tabular-nums`), accessible name "Search
  plugins, 2 on". With none on it is just
  "Search plugins".
- **A magnet pasted in search mode** opens as in magnet mode: the progress
  is in the box, the error with Retry is under the buttons. No plugin is
  asked. Text that contains `magnet:?` is never sent to a plugin either: if
  it isn't a valid magnet, the error is "Enter a valid magnet link."
- A `?magnet=` address opened in search mode shows its progress and its
  error here too. The magnet is in the box while it is being looked up, and
  the box is empty afterwards: Retry doesn't need it. After a failure the
  box holds what was typed in it before, and Retry stays until the next
  submit, also when the two minutes of the failed session are over (it then
  starts a new one).
- A term longer than 200 characters isn't cut: the error is "Search with
  at most 200 characters."
- The mode follows the plugins at once, also when another tab changes them.
  What is typed in the box stays.
- **No flash:** the page is prerendered, so the placeholder is empty until
  the plugins have been read. Then it is written once.
- The `.torrent` button and dropping a file work in both modes.

### 5.2 Library (`?library=saved|history`)

```
Mobile                                 Desktop
+-------------------------------+      +--------------------------------------------+
|Home  Library          (~) (%) |      |Home  Library                       (~) (%) |
| [ Saved | History ]           |      | [ Saved | History ]                        |
| 3 videos . 4.2 GB . 1 partial |      | 3 videos . 4.2 GB . 1 partial              |
| (o) Complete only  [Delete..] |      |          (o) Complete only   [x Delete all]|
|+-----------------------------+|      |+------------------------------------------+|
||Name.mkv     [Saved]  [v] [x] ||      || Name.mkv            [Saved]     [v] [x]  ||
||Show / S1 . 1.4 GB           ||      || Show / S1 . 1.4 GB                       ||
|+-----------------------------+|      |+------------------------------------------+|
+-------------------------------+      +--------------------------------------------+
```

- `Tabs`, then a toolbar row, then the list. The title "Library" is for
  screen readers only (§4.3).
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

- The left-aligned `text-lg` title is the torrent name, with the subtitle
  "N videos · pick one".
- Below it, the file tree, made of `ListRow`s with the folder rows' tree
  lines. The filter `Input` appears from 8 videos up, as today.

### 5.4 Player page

```
Mobile                                  Desktop
+-------------------------------+       +----------------------------------------------+
|Home  Library          (~) (%) |       |Home  Library                         (~) (%) |
|+-----------------------------+|       |+--------------------------------------------+|
||           VIDEO             ||       ||                  VIDEO                     ||
||> 0:12/45:00    [C][v][*][F] ||       ||> << >> vol- 0:12/45:00 [C][v][S][A][*][F]  ||
|+-----------------------------+|       |+--------------------------------------------+|
|Show / Season 1                |       |Show / Season 1                               |
|Episode 01.mkv                 |       |Episode 01.mkv                                |
|42.3 % recovered  * 2.1 MB/s   |       |42.3 % recovered * 2.1 MB/s [Other videos 12] |
|[Other videos 12]              |       |[piece map]                                   |
|[piece map]                    |       |legend                                        |
|legend                         |       |296 / 702 pieces of 2 MB . 0.6 of 1.4 GB      |
|296 / 702 . 0.6 of 1.4 GB      |       |peers . playback window . requests            |
|peers . details                |       |                                              |
+-------------------------------+       +----------------------------------------------+
Controls: C cast, v download, S subtitles, A audio, * settings, F fullscreen.
```

- **Order:** the video first (under the top bar), then the title block,
  then the progress block.
- Everything under the video starts on its left edge and has its width.
- **Title block:** under the video. Folders in `text-sm muted`
  (only when the file is in a folder), the file name in `text-lg
  font-medium`. The size and piece count are in the progress block only.
- **Progress block** (fixed height):
  1. "NN.N % recovered" (the percent always has one decimal), with the
     **speed tag** on the same line to the right, at every width. The
     percent starts on the left edge. The room it lacks of "100.0" is kept
     after "recovered", so from 0.0 to 100.0 the tag and the button don't
     move, and "% recovered" only does at 10 % and at 100 %, by a digit.
     With more videos in the torrent, **"Other videos"** (`outline sm`,
     icon, label and count) follows the tag, `gap-x-4`, or takes the line
     below, on the left, where it doesn't fit (375 px).
  2. The piece map, then the legend.
  3. The details lines (`text-xs muted`), each always rendered:
     "verified / total pieces of P · X of Y · ETA m:ss" (every field
     always present, "pieces of P" from `sm` up; while complete it reads
     "· complete"; the rate is not in this line: it is in the tag), peers,
     playback window, requests. Errors (storage, swarm) take the last line
     in `text-destructive` and replace no other line.
- **Speed tag:** plain text, not a control: a coloured dot and the rate,
  inside the "NN.N % recovered" line after "recovered", with the same
  font size (`text-sm`), colour (`muted-foreground`), baseline and
  spacing as "recovered".

  | state | text |
  |---|---|
  | Measuring | the rate so far, "0.0 KB/s" until there is one (neutral dot) |
  | rate | "2.1 MB/s" (no ratio) |
  | Complete | "Complete" (green) |

  - It has a fixed width, text left-aligned, so changes in the number don't move it.
  - No tooltip and no other detail: the rate and the dot's colour only.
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

### 5.6 Search results (`?q=…`)

```
Mobile (375)                           Desktop (1920, content max 1024)
+-------------------------------+      +--------------------------------------------+
|Home  Library          (~) (%) |      |Home  Library                       (~) (%) |
| Search results                |      | Search results                             |
| [s night of the liv…][Search] |      | [s night of the living dead      ] [Search]|
| 84 results · 1 of 3 plugins   |      | 84 results · 1 of 3 plugins failed         |
| failed                        |      |            [= Filter v] [^v Sort: Seeders v] |
| [= Filter v][^v Sort: Seede…] |      |+------------------------------------------+|
|+-----------------------------+|      || Night of the Living Dead (1968) 1080p x… ||
|| Night of the Living Dead    ||      || (1080p)(H.264)(BluRay)(@ IT ITA US ENG)  ||
|| (1968) 1080p x264 BluRay …  ||      || 1.40 GB  ↑ 120  ↓ 4  30 May 2008 · Inte… ||
|| (1080p)(H.264)(BluRay)      ||      ||------------------------------------------||
|| (@ IT ITA US ENG)           ||      || Night of the Living Dead trailer     (*) ||
|| 1.40 GB  ↑ 120  ↓ 4         ||      || 54.67 MB  Internet Archive, Example Ind… ||
|| 30 May 2008 · Internet A…   ||      || Looking for the file list… 12 peers      ||
||-----------------------------||      || found · 8 tried · 2 connected            ||
|| Another release             ||      ||                                          ||
|| Internet Archive            ||      ||                                          ||
|+-----------------------------+|      |+------------------------------------------+|
| [Show 24 more results]        |      | [Show 24 more results]                     |
| Example Index: no answer      |      | Example Index: no answer within    [Retry] |
| within 15 seconds             |      | 15 seconds                                 |
| [Retry]                       |      |                                            |
+-------------------------------+      +--------------------------------------------+
(*) the spinner of the picked row. (1080p) is a badge, @ the globe icon, IT
and US are flags. "…" in a drawing is where the drawing is
cut: the page wraps, it doesn't clip.
```

Top to bottom:

1. **Title** "Search results" (`h1`, `text-lg`).
2. **Search field:** `Input` with the search icon, holding the term,
   accessible name "Search for a video", and a `default sm` button
   "Search", the page's primary action. Enter does the same. A magnet
   pasted here opens on the home page, with its progress there. With the
   field empty the button is `aria-disabled`, with the tooltip "Type what to
   search for first". What can't be used gets the home page's sentence
   under the field (`text-sm text-destructive`), until the next key.
3. **Toolbar:** the status line on the left, the filter and sort menus on
   the right. Below `sm` it wraps onto two lines, as the Library's does.
4. **The list,** or an empty state.
5. **"Show more" button,** only when there is more.
6. **Failed plugins**, only when there are some. While there are no rows they
   are right under the toolbar, above the empty state.

**Status line** (`text-xs` muted, `tabular-nums`, polite live region).
It is always there. "84" is the number of rows shown:

| state | text |
|---|---|
| no results yet | spinner, "Searching… 1 of 3 plugins answered" |
| rows shown, plugins still working | "84 results · 2 of 3 plugins answered · searching…" |
| finished, all answered | "84 results from 3 plugins" |
| rows shown, some failed | "84 results · 1 of 3 plugins failed", then " · searching…" while others still work |
| finished, all failed | "No plugin answered" |
| limit reached | "1,000 results, the most one search shows" |
| rows left out by the filter | "12 of 84 results", then as above |

One of a thing is "1 result", "1 plugin", also in "1 of 1 plugin
failed". A plugin whose results are shown but whose further page failed
counts as failed. The words for a failure are never longer than those before
it: the line doesn't grow, and the rows stay where they are. The list area
stays empty while the first line shows: no skeleton rows.

**Failed plugins:** one `StatusLine` each (`text-xs text-destructive`),
"<plugin>: <what happened>" with the words of §5.8, at most three, then
"and 2 more plugins failed". One `outline sm` "Retry" for all of them, on
the right from `sm` up and below the lines on mobile, accessible name
"Retry the plugins that failed". It asks only those. While it does, their
lines go and the status line says "searching…". The button goes too, so focus
moves to the last row, or to the title when there are no rows.

**Sort menu:** a `ghost sm` button with the `arrow-up-down` icon, "Sort:
Seeders" and a chevron. It opens a `DropdownMenu` (`align="end"`) with the
label "Sort by" and radio items: "Seeders" (default, most first), "Size"
(largest first), "Newest". Rows without the value go last. The choice lasts
for the visit and isn't saved. The menu isn't shown without rows.

**Filter menu:** a `ghost sm` button with the `list-filter` icon, "Filter"
and a chevron, left of the sort menu and shown with it. With a filter on it
says which: "Filter: 1080p and up, Italian". It opens a `DropdownMenu`
(`align="end"`) with two groups of radio items:

- "Quality": "Any quality" (default), "2160p (4K)", "1080p and up", "720p
  and up".
- "Audio, when the title says it": "Any language" (default), "Several
  languages", then the languages the titles of the rows name, each with its
  number of rows, most first. The group isn't there when no title names one.

A row whose title doesn't say it is left out by any choice but the default.
The choice lasts for the visit and isn't saved. When no row passes, an
`EmptyState` says "No result passes the filter." with an `outline sm`
"Clear filter", after which focus is on the first row.

**Rows:** `ListRow`s, with the title as the name and under it what is
known, in this order, on one line that wraps (`result-meta.svelte`):

| value | how |
|---|---|
| resolution | `default` badge: "1080p" |
| codec, source, audio format, HDR | an `outline` badge each: "HEVC", "BluRay", "AAC 5.1", "DV", "HDR10" |
| audio languages | one `outline` badge: the `globe` icon, then flag and code of each: "ITA", "ENG". At most four, then "+2"; the names are in the `title` and read by a screen reader. "Multi" when the title says there are several and names fewer than two |
| size | as in the Library: "1.40 GB" |
| seeders | `arrow-up` and the number, in `--seeders`; a screen reader hears "120 seeders" |
| leechers | `arrow-down` and the number, in `--leechers`; "4 leechers" |
| date | day, short month, year in the browser's language: "30 May 2008". A date without a time is that day everywhere, whatever the time zone. It is when the torrent was published, not the film: the `title` says "When the torrent was published", and a screen reader hears "published" before it |
| plugins | one: its name. Two: "Internet Archive, Example Index". More: "Internet Archive and 2 others". In the order of the plugins page |

- **An unknown value is left out,** without a "—": it will never arrive.
  The plugin's name is always there, so every row has its second line.
- A long title wraps and is never cut, at any length.
- **The badges are what the title says** (`search/release-title.ts`), not
  what is in the file: nothing is downloaded for them. A tag counts only
  after the name of the film, so *The Italian Job* isn't in Italian, and
  the languages of subtitles don't count.
- The flags are pictures (`country-flag-icons`), because Windows has no flag
  emoji. The code next to a flag tells apart languages that share one.
- Every row keeps a one-slot action column, empty until the row is picked,
  so that picking doesn't reflow the title.

**Rows never move by themselves.** The list appears when every plugin has
answered, or 3 s after the first results. Later results wait behind the
button below the list (`outline sm`, left-aligned):

| situation | label | click |
|---|---|---|
| results are waiting | "Show 24 more results"; with a filter on, "Show more results": not all of them may pass | they join the list at once, in its order. If plugins have further pages, those are asked for, and what they bring waits behind the button again |
| none waiting, further pages exist | "Show more results" | the pages are asked for and join the list when they arrive: the click was for them |
| pages asked for, nothing waiting | spinner, "Searching…", `aria-disabled` | nothing |
| none waiting, no further page, or 1,000 rows | not shown | |

The page doesn't scroll on a click. Focus stays on the button; if the
button goes, it moves to the last row.

A plugin that fails after the list is shown adds its line below it, and the
status line above says how many failed.

**Picking a row** (a click anywhere on it) looks the torrent up. What
happens shows **in the row**, because the top of the page can be far away:

- The row takes the `current` look, and a spinner sits in its action
  column. Under its meta line it gets a status block, `text-xs`, of a
  fixed height: one line from `sm` up, three lines below. So the rows under
  it move once, on the click, and not when the text changes.
- Progress (muted): for a result that has to be resolved, "Asking
  <plugin> for the torrent…"; then the words the home box uses ("Fetching
  torrent metadata…", "Looking for the file list… 12 peers found · 8 tried
  · 2 connected", and their short forms below `sm`).
- Failure (`text-destructive`): the lookup's own sentence as on the home
  page, or that of §5.8 for a resolve. The spinner becomes a `ghost
  icon-sm` Retry (`rotate-cw`, accessible name "Retry <title>"). A click on the row
  retries too. There is no Retry after "No video file was found in this
  magnet.", nor when a plugin sent too much data or an unreadable answer:
  asking again would give the same, and a click on the row does nothing. A
  lookup that failed is retried on its session, without asking the plugin
  again.
- Picking another row cancels the first and closes its block. A second
  click on a row that is loading does nothing.
- On success the page goes on to the file list or the player, as from the
  home. Back returns to the same rows at the same scroll position, with no
  request, no status block, and focus on that row.

**Empty and other states:**

- No results: status line "0 results from 3 plugins", then `EmptyState`
  "No results for '…'." If some plugins failed, their lines and Retry are
  above it. If all failed, there is no `EmptyState`.
- `?q=` with no plugin on, or with words that can't be searched for (a
  magnet, over 200 characters, nothing): the home page, and the address
  becomes the home's.
- A reload searches again.

**How long a search lasts.** The page keeps one search, with its rows and
its place, while the file list, the player or another page shows; its
requests go on meanwhile. It ends with:

- any search submitted, also of the same words: it asks again. The same
  words replace the address instead of adding a step to the history;
- an address with other words: Back from a second search asks for the first
  one again. Rows of one search never show for another;
- an address with the same words, when the plugins that are on have changed;
- the last plugin turned off: the results become the home page. Turning
  others on or off changes nothing on the results until the next search,
  but a plugin that is off or removed, also from another tab, is asked for no
  further page, and what it still sends is dropped;
- a reload.

**Keyboard and focus:** arriving from the home page, focus goes to the title
(`tabindex="-1"`), so a phone doesn't open its keyboard and a screen reader
says where it is. A search from this page's field leaves the focus in it,
except on a touch screen, where it goes to the title too. Order: the
top bar, field, Search, Filter, Sort, rows, "Show more", Retry. Each row is one stop
(two when its Retry shows). A polite, `sr-only` live region repeats the
picked row's status block, without the counts of peers, which change twice a
second: the block is inside the row's button, where a live region isn't
reliable.

### 5.7 Search plugins (`?plugins`)

```
Mobile (375)                           Desktop (1920, content max 1024)
+-------------------------------+      +--------------------------------------------+
|Home  Library          (~) (%) |      |Home  Library                       (~) (%) |
| Search plugins                |      | Search plugins                             |
| Plugins are made and hosted   |      | Plugins are made and hosted by others. A   |
| by others. A plugin that is   |      | plugin that is on sees what you search for |
| on sees what you search for   |      | and your IP address.                       |
| and your IP address.          |      | [Address of a plugin or a plugin…]  [Find] |
| [Address of a plugi…]  [Find] |      | 'Example plugins' lists 3 plugins. [Close] |
| 'Example plugins' lists 3     |      |+------------------------------------------+|
| plugins. Add the ones you     |      || Internet Archive                 [Added] ||
| want.                 [Close] |      || ia-search.example.org                    ||
|+-----------------------------+|      ||------------------------------------------||
|| Example Index         [Add] ||      || Example Index                      [Add] ||
|| index.example.org           ||      || index.example.org                        ||
|| Freely licensed films.      ||      || Freely licensed films.                   ||
|+-----------------------------+|      |+------------------------------------------+|
| 2 plugins · 1 on              |      | 2 plugins · 1 on                           |
|+-----------------------------+|      |+------------------------------------------+|
|| Internet Archive  (on ) [x] ||      || Internet Archive               (on ) [x] ||
|| ia-search.example.org·1.0.0 ||      || ia-search.example.org · 1.0.0            ||
||-----------------------------||      ||------------------------------------------||
|| My plugin         (off) [x] ||      || My plugin                      (off) [x] ||
|| localhost:8787 · 0.1.0      ||      || localhost:8787 · 0.1.0                   ||
|+-----------------------------+|      |+------------------------------------------+|
+-------------------------------+      +--------------------------------------------+
```

- **Title** "Search plugins", then one `text-sm` muted sentence: "Plugins
  are made and hosted by others. A plugin that is on sees what you search
  for and your IP address." It is always there.
- **Address field:** `Input` (`type="text"`, `inputmode="url"`, no
  autocorrect or capitals), placeholder and accessible name "Address of a plugin or a
  plugin list", and a `default sm` button "Find", the page's primary
  action. Find only fetches: **nothing is added before a click on "Add"**.
  Enter does the same. While the field is empty Find is `aria-disabled`,
  with the tooltip "Type an address first".
- An address without a scheme gets `https://`, or `http://` when its host
  is this computer (`localhost`, `127.0.0.1`, `[::1]`).

**The plugins added.** A summary line (`text-xs` muted, `tabular-nums`),
"2 plugins · 1 on", or "2 plugins · all off: the home page takes magnet
links only". Then the list, in the order they were added:

- Name, and a meta line with the host (with its port, if it has one) and the
  version. The rest of the address is never shown: it may hold a key.
- Found or added, a row's host, version and description are each a line or a
  part of the meta, and each wraps: none is cut.
- **A click on the row shows or hides its description** (`aria-expanded`), as
  another line of the meta. Without one it says "No description."
- Trailing actions (two slots): a `Switch`, accessible name "Use
  <plugin>", then `ConfirmDelete`, accessible name "Remove <plugin>". The
  switch acts at once. A plugin is on as soon as it is added.
- After a removal focus goes to the next row's trash button, as in the
  Library, or to the address field when none is left.
- **Empty:** "No plugins yet. Add one by its address to search from the
  home page." No summary line, and not while something found is on screen.
  The page names no plugin and no place to find them.
- When the browser keeps nothing for the site, a `text-xs` muted line under
  the summary says "This browser doesn't keep data for this site: plugins
  are forgotten when you close the tab." With no plugin yet, it is above the
  empty state: it warns before the first is added.

**What was found** sits between the field and the plugins added, until it
is closed:

| the address holds | line above (`text-sm`) |
|---|---|
| a plugin | "1 plugin found. Check its host before you add it." |
| a list | "'Example plugins' lists 3 plugins. Add the ones you want." |

- On the line's right, a `ghost sm` "Close". Under it, a list of the same
  `ListRow`s: name; host (and version, when it is known); description,
  shown at once here because it helps to choose. A click on the row hides
  or shows it; without one it says "No description.", as below.
- "Close" moves focus to the address field. A new Find closes what was
  found.
- "lists N plugins" counts every entry, those that couldn't be read too.
- The trailing action is an `outline sm` button without an icon, in a
  two-slot column so that its three looks don't move the text: "Add"; a
  spinner while a list's plugin is fetched; then "Added", `aria-disabled`,
  which keeps the focus. A plugin that was already there shows "Added" from
  the start. The accessible names carry the plugin's: "Add <plugin>", "Adding
  <plugin>…", "Added <plugin>".
- One plugin: "Add" closes this block, empties the field and moves focus to
  the new row below. A list: the block stays, so that others can be added.
- **A list's entry that leads to another host** than its row shows isn't
  added by the first press. The row then shows the real host and the
  version, and says so in `text-destructive` (§5.8); "Add" keeps the focus,
  and a second press adds what was fetched. A press within 400 ms, the end of
  a double click, does nothing.
- A list's entry that redirects is added by where it ends. It reads "Added"
  again when the list is opened again: the page keeps the address it asked
  for.
- **A list's entry that can't be added** has no button. Its reason (§5.8)
  takes the place of the host, muted. Entries that can't even be read are
  counted under the list: "1 entry couldn't be read."
- **A failure on "Add"** in a list shows in that row, as a line of its meta
  in `text-destructive`; "Add" comes back for another try. It reads as in
  the first table of §5.8, or as the entry column for a refused address. A
  list at an entry's address reads "There is no plugin at its address."
- Announced politely: the line above what was found, "<plugin> added." and a
  failure on "Add", as "<entry>: <sentence>".

**Loading and errors of the address:** one `StatusLine` under the field.
Its line is there only from the first Find on, and stays:

- Loading: spinner, "Looking…"; Find is `aria-disabled` and a second press
  does nothing. For this computer's address: "Looking… If your browser asks,
  let this site reach apps on this device."
- Error: `text-destructive`, `text-sm`, the sentence of §5.8. The address
  stays in the field, which has `aria-invalid` and the error as its
  description. No Retry button: Find is the retry. Typing clears the error.

**Keyboard and focus:** the page doesn't take the focus when it opens (on a
phone that would raise the keyboard). Order: the top bar, field, Find,
Close, the rows found, the rows added. In a row: the name, then its actions.

### 5.8 What a plugin's failure reads

The page writes these words. It never shows a plugin's own error text.
`<plugin>` is its name.

| code | for an address (§5.7), as a sentence | in a search (§5.6), after "<plugin>: " | for a picked result (§5.6) |
|---|---|---|---|
| `unreachable` | Can't reach this address. The server may be down, or it may not allow this site to read it. | can't be reached, or doesn't allow this site | Can't reach <plugin> for this torrent. Retry to ask again. |
| `unreachable`, on this computer | Can't reach this address. Check that the plugin is running, and that your browser lets this site reach apps on this device. | can't be reached on this computer | as above |
| `timeout` | No answer within 10 seconds. Try again. | no answer within 15 seconds | <plugin> gave no answer within 20 seconds. Retry to ask again. |
| `rate_limited` with a wait | This address is busy. Try again in 30 s. | busy, try again in 30 s | <plugin> is busy. Try again in 30 s. |
| `rate_limited` without | This address is busy. Try again later. | busy, try again later | <plugin> is busy. Try again later. |
| `http` | This address answered with an error (404). | answered with an error (503) | <plugin> answered with an error (503). Retry to ask again. |
| `too_large` | The answer from this address is too large. | sent too much data | <plugin> sent too much data for this torrent. |
| `invalid` | This plugin has an error in its manifest. Its author has to fix it. | sent an answer this site can't read | <plugin> sent an answer this site can't read. |

- `http` carries the status code.
- `timeout` carries the limit that ran out, so the number is always true: an
  address on this computer that is being added has 60 seconds, not 10.
- The wait is a fixed text, not a countdown: "30 s" up to 90 s, then whole
  minutes rounded up ("2 min"). Over an hour, or unreadable: the text
  without a wait. Retry works before then.
- `invalid` for a list reads "This plugin list has an error. Its author has
  to fix it."

**An address that is refused:**

| reason | sentence | for an entry of a list |
|---|---|---|
| not an address | This isn't a web address. Enter one like https://plugin.example.org/manifest.json. | Can't be added: its address isn't valid. |
| not https | The address must start with https://. Plain http works only for a plugin on this computer. | Can't be added: its address isn't https. |
| user name or password in it | The address can't contain a user name or a password. | Can't be added: its address isn't valid. |
| private host | This address is on a private network. Only public addresses and this computer can be used. | Can't be added: its address is on a private network. |
| this computer, named by a list or reached by a redirect | This address leads to your own computer. Type that address yourself to use it. | Can't be added from a list: its address is on your own computer. |
| not a plugin | There is no plugin at this address. | There is no plugin at its address. |
| newer version | This plugin is made for a newer version of this site. | same |
| breaks the same-origin rule | This plugin was refused: it searches on a host other than its own. | same |
| too many installed | You have 20 plugins, the most this site keeps. Remove one first. | same |
| storage full | The plugin wasn't added: this browser has no room left for this site's data. | same |
| on another host than its list's row shows | (doesn't happen) | Not added yet: its address leads to another host, <host>. Press Add again to add it from there. |

The first column shows as the error of the address field. "Too many" and
"storage full" happen on "Add": for a single plugin they show there too.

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
- **A track with no decoder:** the other one plays, and a `FramePill` with the
  alert icon in the frame's top slot (§6.3) says which is missing: "This
  file's audio (QDM2) can't be played here.", "This file's picture (DNxHD)
  can't be shown here." (no brackets when the codec has no known name). It
  shows and hides with the controls, so it never covers the picture for long,
  and takes the place of "Turn on sound", which would do nothing. With several
  audio tracks, the ones that can't be decoded stay in the audio menu,
  disabled, with "can't be played" in their detail.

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
  the cast line first, then the notice of a track with no decoder (§6),
  then "Turn on sound", each the shared `FramePill`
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
  (wrapping at separators, never clipped silently). It isolates a
  right-to-left name (`<bdi>`), which keeps its own order and stays aligned
  with the others. Numbers never wrap inside a value.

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
