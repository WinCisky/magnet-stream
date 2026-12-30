# Piece storage in the browser

Verified pieces are kept in the origin private file system (OPFS). Nothing is
stored on any server, and piece data never leaves the browser except as
uploads to peers through the engine (M3-12, OQ-04).

## Lifecycle (decision OQ-13, revised in the UX round)

Pieces are kept only when the preference "Save partial video chunks" is on
(Preferences menu on the home page; off by default; `savePieces` in
`apps/web/src/lib/settings/preferences.ts`). The preference is read when a
video opens and decides for that video until it closes.

- **On: saved.** Every video opened is saved as it is recovered, even a
  partly recovered one. Nothing is deleted when it closes. Pieces are deleted
  only when the user asks, for one video or for everything at once, in the
  "Saved" list.
- **Off: ephemeral.** The torrent's pieces are scratch space in OPFS while
  its videos are open: a large file can't live in memory. It isn't listed
  in "Saved", and nothing is marked saved in the session memory. Its pieces
  and its record are deleted, complete or not, when the page has no video of
  it open any more:
  - the video page unmounts: Home, another magnet, the Library;
  - the session closes;
  - the page goes away for good (`pagehide` not into the back/forward
    cache). That delete is best effort: the library worker that receives
    it dies with the page, often while the engine worker still holds the
    files. After a reload, the new page's start sweep removes them before
    the video opens again. After a tab close, they are removed at the next
    visit.
- **The choice at open time holds.**
  - A torrent saved already stays saved when a video of it is opened with
    the option off. Saved already means a record without the flag, or
    pieces from before files were recorded.
  - An ephemeral torrent opened again with the option on becomes saved,
    with the pieces it has.
  - Turning the option on or off while a video is open changes nothing for
    that video: what it decided when it opened holds until it closes.
- **Other videos of the same torrent.** In one page they share the
  torrent: the "Other videos" picker, or back and forward between two of
  its files, keep its pieces. The page counts the torrent's open videos,
  and the last one to close starts a 500 ms grace (`CLOSE_GRACE_MS`). A
  video of the torrent that opens during the grace keeps everything; a page
  leaving for good skips it.
- **The download button** in the player works while the video is open. It
  reads the same pieces. Closing the video stops a download in progress:
  its next read fails and the browser's download is cancelled (the
  engine stops, and nothing reads the store after that).
- **Positions.** Playback positions are kept for saved torrents only, so an
  ephemeral video reopened starts from the beginning, with its pieces
  fetched again.

docs/architecture.md §Storage and database (rows "Piece buffer" and
"Verified pieces") follows this.

### Tabs and Web Locks

A tab with a video of a torrent open holds the torrent's Web Lock
(`navigator.locks`, shared mode). The lock is named `mw-torrent-` followed
by 32 hex characters of a SHA-256 of the info-hash (`torrentLockName`): the
info-hash itself is never in a lock name, nor in a log.

- **Deletes.** The library deletes an ephemeral torrent only while it holds
  the lock exclusively, and asks only if it is free (`ifAvailable`). A
  torrent another tab has open is never deleted: that tab deletes it when
  its own video closes. A tab opening the torrent while it is being deleted
  waits for the delete, then starts afresh.
- **The sweep at start.** At start, the page asks the library worker for
  one sweep (`sweepEphemeral`): every torrent whose record says ephemeral
  and whose lock is free is deleted. These are left by a killed tab, a
  crash, or a page that went away before its delete finished. A video
  opening waits up to 3 s for the sweep before taking its lock, so a
  reloaded video starts afresh rather than on leftovers.
- **Without Web Locks** nothing can tell a video open in another tab from
  a leftover. No browser with OPFS sync access handles lacks them, but the
  code doesn't assume it: a video opened with the option off is then kept
  as saved, listed in "Saved" so it can be deleted by hand, and nothing is
  deleted automatically.

### Deleting while files are in use

Like a delete from the "Saved" list (`deleting()` in `library.ts`), the
delete when a video closes never races a write:

1. When the last video of a torrent closes, the page lets go of the
   torrent's lock first.
2. The page asks its sessions to close the store files they aren't writing
   (`PageSession.releaseStores()`). The video's recovery has ended by then.
3. The page asks the library worker to discard the torrent (`discard`).
4. The worker re-reads the record under the exclusive lock. It deletes the
   files only if the record still says ephemeral and the session memory
   says the torrent isn't saved.
   - If the memory says saved (two tabs opened it at once, one with the
     option on), the record is corrected instead.
   - If the memory can't be read (IndexedDB is there but the database
     won't open, or the read fails), the torrent counts as saved and
     stays. A later start, with the memory readable, deletes it. A browser
     with no IndexedDB at all keeps no marks: the record alone decides.
5. The map goes first, then the data file, then the record.
   - A data file without its map is harmless: nothing in it reads as
     verified.
   - A map left over a data file that was removed, then created again
     empty, would call zero bytes verified. That is why the map goes first.
   - The engine worker holds the map whenever it holds the data file (it
     opens the map first and closes it last). So if the files are in use,
     the map is refused and nothing is removed (the engine worker still
     holds them, or a terminated worker hasn't let go yet).
6. A refused delete, or a lock still held, is tried again after 0.2, 0.5, 1
   and 2 s. After that the torrent is left to the next start's sweep.

Nothing brings the files back afterwards:

- A late read of a closed video's pieces opens the store without creating
  files (`openOpfsStore(…, { create: false })`). If they are gone, the
  read finds nothing.
- Only a saving recovery creates them, and a new open of the torrent
  first waits for the delete (its lock).
- The player's download stops when the video closes.

A page leaving for good (`pagehide`) can't wait for answers. It stops the
recovery, lets go of the lock, and sends the release and the discard in
the same task. This is best effort (see Lifecycle): what it doesn't
finish, the next start sweeps.

### Two tabs and the record

Each tab's library worker reads and rewrites a torrent's record (a video
opened, one deleted, a discard). These run under a second exclusive Web
Lock per torrent, its lock name followed by `-record`. Two tabs opening the
torrent at the same moment, one with the option on, therefore can't lose a
file entry, or turn the saved torrent back into an ephemeral one. Without
Web Locks the record is rewritten as before.

## Layout

All files are in the OPFS directory `pieces/`, named only after the
validated hex info-hash (never after names from the torrent):

| File | Contents |
| --- | --- |
| `<info-hash>.data` | Sparse data file: piece `p` at byte `p × pieceLength`, the torrent's own layout, so a file of the torrent is one byte range |
| `<info-hash>.map` | Verified pieces as a bitfield (bit `p` of byte `p >> 3`, most significant bit first) |
| `<info-hash>.json` | Record of the files opened from the torrent: name, magnet, piece length, total length, per file its index, path, byte range and when it was last opened, and `ephemeral: true` for a torrent opened with "Save partial video chunks" off (any other value reads as saved) |

A piece's bit is set only after its bytes are written and flushed, so an
interrupted write or a quota error leaves the piece missing. A partly
written piece is never marked verified.

## Who touches what

- **Engine worker** (`session.worker.ts`, `opfs-store.ts`, `piece-file.ts`)
  - Owns `.data` and `.map` through `FileSystemSyncAccessHandle`.
  - Writes each piece as soon as it is verified.
  - Hands a new recovery the saved pieces of its range (64 MiB at most); one
    that is all there needs no peer.
  - Serves the page's piece reads, and block reads for the upload path
    (16 KiB at most, verified pieces only; anything else throws).
  - A sync handle is exclusive, so the worker closes the files 5 s after
    the last saving recovery or read, and at once when the library needs
    them for a delete.
- **Library worker** (`library.worker.ts`, `library-core.ts`)
  - Lists, reads and deletes for the "Saved" list and downloads.
  - Records each file opened, ephemeral or not (`rememberOpened`), before
    the engine worker opens the store. Pieces therefore never sit in OPFS
    without a record, which would read as saved before records existed.
    If the record of an ephemeral open can't be written, that video's
    pieces stay in the page's memory and nothing is saved.
  - Discards ephemeral torrents when their last video closes, and sweeps
    the leftovers at start.
  - Reads with `getFile()`, which Chromium allows while the engine worker
    holds the files open.
  - Deleting one video clears the bits of the pieces no other saved video
    of the torrent covers, and truncates the data file when those pieces
    are at its end. Deleting the last saved video of a torrent, or
    "Delete all", removes its three files. "Delete all" leaves ephemeral
    torrents to their videos and to the sweep.
  - A delete refused because the files are in use (the video is being
    recovered) changes nothing and is reported to the user.
- **Page** (`library.ts`, `torrent-holds.ts`, `file-view-step.svelte`)
  - Holds the torrent's lock while one of its videos is open.
  - Counts the open videos of each torrent, and asks for the discard when
    the last one closes.
  - Starts the sweep at start (`magnet-flow.svelte`).
  - Doesn't list ephemeral torrents in "Saved", nor show their progress
    badges in the file lists.

## Quota

Chromium counts the logical size of a sparse file against the origin's
quota: one piece written at 1.5 GiB costs 1.5 GiB of quota, even though the
disk holds only that piece. In a multi-file torrent, watching a late file
reserves quota for the files before it. OPFS cannot punch holes, so space
inside the data file is given back only by truncating its tail or removing
it.

When the browser refuses a write (`QuotaExceededError`), the piece stays
missing in the store and is kept in the page's memory, so playback goes on.
The page also shows that new pieces aren't being saved. The map and the
other pieces are untouched.

## Migration from Cache Storage

Versions up to M3-01 kept pieces in Cache Storage, one `mw-pieces-<info-hash>`
cache per torrent. On the library's first use after the upgrade:

- A cache with a record of its files is copied into OPFS (piece `p` at
  `p × pieceLength`, then the map, then the record), and the cache is
  deleted.
- A cache without a record ("unnamed", from before files were recorded) is
  deleted. Its piece length is unknown, so its pieces cannot be placed.
- A copy that fails (the quota, say) is removed. The cache is kept and the
  copy is tried again at the next start. "Delete all" also removes leftover
  caches.
- A torrent already present in OPFS keeps the OPFS copy, and its cache is
  deleted.

## Session memory (IndexedDB, M3-04)

Besides the pieces, the browser keeps, per torrent, what lets a reload or a
second paste of the same magnet start in one step
(`apps/web/src/lib/torrent/memory-db.ts`, database `magnet-stream-memory`):

| Store | Key | Contents |
| --- | --- | --- |
| `torrents` | info-hash | The verified info dict, whether a video of the torrent is saved, when it was last used |
| `peers` | info-hash | Notes on up to 200 peer addresses: bytes delivered, connected or not, failures and the last reason, banned, the scout's facts and when they came |
| `positions` | info-hash, file index | Playback position and duration of each file opened |

- **When it is written.** The session worker keeps the info dict as soon
  as it is verified, before any video is opened, and the peer notes every
  5 s while they change (and when a recovery ends or the session goes
  idle). The library marks the torrent saved when a video is opened with
  "Save partial video chunks" on (or the torrent was saved already). An
  ephemeral torrent isn't marked: its info dict and notes stay in the cache
  of torrents only looked up. The video page keeps the playback position
  every 5 s while playing, and when it closes or the tab goes away; the
  position of a torrent not marked saved isn't kept.
- **How it is used.** The next session of the torrent offers the kept info
  dict to the metadata fetcher, which checks it against the info-hash like
  any other (a bad one is ignored and fetched again), and lists the files
  at once. The peer book restores the notes, validating each one: peers
  that delivered are dialled first and may take any tunnel slot, failed
  ones go last, banned ones stay out, and the scout's facts (if under 2 h
  old) are the prior again. With both the info dict and a peer that
  delivered, the `/peers` request waits: it starts only if nothing is left
  to dial, or when what is wanted goes 10 s without a peer delivering. A
  saved video resumes at its position (unless within 10 s of the start or
  30 s of the end).
- **Lifecycle.** The records of a torrent with a saved video follow its
  pieces: they stay until the user deletes the video. Deleting one video
  removes its position; deleting a torrent's last video removes its info
  dict, peer notes and positions; "Delete all" removes everything, cache
  included (except torrents whose delete was refused because they are in
  use). Torrents only looked up, and ephemeral ones, form a cache of at
  most 50 entries or 32 MiB of info dicts, the least recently used leaving
  first with its notes; saved torrents don't count against it and are
  never evicted. Discarding an ephemeral torrent's pieces leaves its cache
  entry: a later paste of the magnet lists the files at once.
- **Trust and versions.** Everything read back is untrusted: rows of an
  unknown record version or shape read as missing. The schema is versioned
  (`MIGRATIONS`, one step per version); a database from a newer version of
  the site, or one without the expected stores, is deleted and recreated
  (it holds a cache and notes only, the pieces stay in OPFS).
- **Privacy.** Peer addresses and info-hashes stay in the browser. Nothing
  here is sent anywhere or logged.

## History (IndexedDB, U2-03, decision UX-01)

The list of torrents the user looked up, to open them again
(`apps/web/src/lib/history/history-db.ts`, database `magnet-stream-history`,
separate from the session memory above: that one holds what a session needs,
this one what the user did).

| Store | Key | Contents |
| --- | --- | --- |
| `history` | info-hash (40 lowercase hex, the hash the magnet names on the wire) | `magnet` (the link that reopens it), `name`, `lastOpenedAt` (ms), `lastFile` (file index or null), `seq`, record version `v` |

- **API.** `record({magnet, name, file?})`, `list()` (most recent
  first), `search(query)` (case-insensitive substring over name and
  info-hash, client side), `remove(infoHash)`, `clear()`. One entry per
  info-hash: a second `record` replaces the magnet, the name and
  `lastOpenedAt`; `lastFile` becomes `file` if one is given and otherwise
  stays (a lookup never erases the file known). The index `recent`
  (`lastOpenedAt`, `seq`) orders the rows; `seq` breaks ties inside one
  millisecond (the later call is the more recent), and a `record` is never
  stamped before the newest row, so a clock stepping back doesn't reorder
  the list.
- **When it is written.** By the page (`magnet-flow.svelte`, through
  `history-recorder.ts`): after a successful lookup (the file list is
  known; a magnet with no video file is not recorded), with the file when
  one is already chosen (the only video, or `file=` in the URL), and when a
  file is picked or reopened. A magnet made from a `.torrent` file is
  recorded under that magnet (the info-hashes, name, web seeds and trackers
  of the file, as `torrentMagnet` builds it): opening it again looks the
  torrent up from the magnet alone, as a reload does (the info dict is in
  the session memory while it lasts).
- **Incognito.** With the `incognito` preference on, nothing is written or
  updated, not even for a torrent already in the list, and the database
  isn't opened. The preference is read at each call. Incognito leaves the
  history that exists untouched (it is read and cleared as usual) and
  doesn't change the pieces (`savePieces`) or the playback positions
  (session memory). A failure to record (no IndexedDB, quota, a bad entry)
  is swallowed: it never reaches the lookup, and nothing about the entry
  is logged.
- **Cap.** At most 500 entries. A `record` that goes over the cap deletes
  the rows that don't read back first, then the least recently opened
  (`lastOpenedAt`, then `seq`).
- **Trust.** Everything read back is untrusted. A row reads as missing
  unless it has the current record version, a canonical info-hash (40
  lowercase hex), a `magnet` that parses (`parseMagnet`, at most 8 KiB)
  and names that same info-hash, a string `name` of at most 512 characters,
  integer `lastOpenedAt` and `seq`, and `lastFile` null or an integer up to
  1 000 000. Input is checked the same way before it is written: the key
  is the info-hash the magnet names on the wire, never a separate one (for
  a hybrid torrent opened from a magnet with only its v2 hash, that is the
  v2 hash cut to 20 bytes, not the session's v1 hash); `remove` takes 40
  hex or 32 base32 (any case); a longer name is cut.
- **Versions.** The schema is versioned (`MIGRATIONS`, one step per
  version). A database from a version this code doesn't know (the site
  was rolled back) or without its store is deleted and created again.
- **Privacy.** Magnets, names and info-hashes stay in the browser. Nothing
  here is sent anywhere or logged. "Delete all" of the library doesn't
  touch the history; clearing it is `clear()` (UI: "Clear history" in the Library's History tab,
  U2-04; one entry: the row's remove).

## Search plugins (localStorage, SP1-03)

The search plugins the user added (`apps/web/src/lib/search/plugin-store.ts`,
key `mw-search-plugins`). localStorage, because the home page has to know at
once whether a plugin is on.

```json
{ "v": 1, "plugins": [{ "schema": "magnet-stream.search-plugin/1", "address": "https://…/manifest.json", "id": "…", "name": "…", "version": "…", "search": "https://…/search", "on": true }] }
```

- **A record** is the plugin's validated manifest, its URLs made absolute,
  with the address it came from and whether it is on. The address is the key:
  adding it again updates the record in its place and turns it on. At most 20,
  in the order they were added. When redirects led from the address asked for
  to another one, `askedAt` keeps the first, so that a list naming it still
  shows the plugin as added.
- **Trust.** Everything read back is untrusted. Each record goes through the
  same check as a manifest from the network (`parseDocument`: address, same
  origin, every field). One that fails is skipped, and gone at the next
  change. Another version, a text of over 2.5 MiB or anything that isn't this
  shape reads as no plugins.
- **Failures.** A write that the browser refuses changes nothing and is
  reported to the caller. Without localStorage the plugins last as long as the
  page (`kept` is false).
- **Tabs.** A change reaches the listeners of the other tabs through the
  `storage` event.
- **Privacy.** An address may hold a key: it is sent only to the plugin's own
  host, and never logged. Search terms and results are not stored.
