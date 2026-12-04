import type { RootKind } from "@/lib/utils/bookmark-roots";

// ─── Core Types ────────────────────────────────────────────────────────────

export type DataType = "bookmarks" | "history" | "sessions" | "extensions";
export type BackendType = "gdrive" | "webdav" | "github" | "gitea" | "dropbox" | "s3";
export type SyncStatus = "idle" | "syncing" | "success" | "error" | "conflict";
export type ConflictStrategy = "lww" | "prefer-local" | "prefer-remote" | "manual";
/**
 * How this device treats a peer's placement of a bookmark it already holds.
 *
 * "lww" is the historical behaviour: the newer recorded move wins, so two devices that
 * reorder the same folder end up on the same order. "keep-local" leaves this device's own
 * arrangement alone — useful when one browser sorts a folder automatically and the user
 * does not want that order pushed everywhere, but still publishes this device's own moves.
 * "browser" goes one step further for coexisting with a browser's built-in bookmark sync:
 * this device neither applies peers' order nor records/publishes its own, so Kesonode is
 * completely transparent in the order dimension and the browser owns ordering alone.
 */
export type BookmarkOrderMode = "lww" | "keep-local" | "browser";

/**
 * One programmatic burst of bookmark `onMoved` events. Local-only working state: it
 * lives in `storage.local`, never in a sync packet. A span is created at the first
 * placement after a quiet gap and closed by the release pass, so two unrelated storms
 * can never merge into one ever-growing time window.
 */
export interface MoveStormSpan {
  from: number;
  to: number;
  lastAt: number;
  count: number;
  flagged: boolean;
}

/** Persisted move-storm detection state, so an MV3 worker restart cannot lose it. */
export interface MoveStormState {
  spans: MoveStormSpan[];
  lastRecordedMoveAt: number;
}

/**
 * What the storage's clock says against this device's. See server-clock.ts.
 *
 * An HTTP `Date` header names the SECOND a response was made in, so one response only
 * says the local clock is somewhere in `[lo, hi]` ms BEHIND the storage's. Responses made
 * close together across a second boundary cut that range down.
 */
export interface ServerClockState {
  lo: number;
  hi: number;
  /** Responses folded in so far; 0 until the first one, when `lo`/`hi` mean nothing. */
  samples: number;
  /** When (local clock) the present range started being built, and was last narrowed. */
  since: number;
  measuredAt: number;
  /** When (local clock) a probe last ran, so probes stay rare. */
  probedAt: number;
  /** Round trip of the latest response. */
  rtt: number;
  /** A probe concluded this range is as narrow as the connection allows. */
  settled: boolean;
  /**
   * Consecutive responses that disagreed with the range AND agree with each other.
   * A cached response carries a FIXED, old Date; replaying it must not rebuild the
   * range, so it only counts when its Date is newer than the previous disagreement's.
   */
  conflicts: number;
  /** Narrowest range the consecutive disagreements agree on; 0 until one is seen. */
  conflictLo: number;
  conflictHi: number;
  /** HTTP Date of the newest disagreement, so a replayed cached header is ignored. */
  conflictMade: number;
  /** When the disagreement run began, on this device's clock. */
  conflictSince: number;
  /** Last time a clock-change notice was written, so one episode is reported once. */
  notifiedAt: number;
}

/**
 * Two sides undoing each other's order in one folder. See bookmarks-handler.ts.
 *
 * The placement log says whose drag was later, one bookmark at a time. It cannot say that
 * nobody is dragging at all: a browser's own bookmark sync putting a folder back the way
 * it was, and the other browser's person arranging it again, look like two users taking
 * turns. Each device keeps the recent arrangement changes it saw in each folder and who
 * made them, and steps out of a folder whose order keeps going back and forth.
 */
/** One change of a folder's arrangement, with the same bookmarks in another order. */
export interface OrderTransition {
  /** The arrangement after the change (a hash of the siblings in order). */
  fp: number;
  /** "local": made on this device, by a person or by the browser. "peer": applied from a
   *  peer's placement records. */
  origin: "local" | "peer";
  at: number;
}

export interface OrderContestParent {
  /** The latest changes, oldest first. Only the last four are ever read. */
  history: OrderTransition[];
  /** How many times this device has stepped out of this folder. The pause doubles each time. */
  rounds: number;
  /** Until when (the storage's clock) this device leaves this folder's order alone. */
  until: number;
}

export interface OrderContestState {
  /** Per folder (path key): the arrangement this device last accounted for. `o` is the
   *  order of the siblings, `m` the set of them. A change of `o` alone is a reorder. */
  known: Record<string, { o: number; m: number }>;
  parents: Record<string, OrderContestParent>;
}

/**
 * How a device that ALREADY has bookmarks joins a sync group whose peers also have some.
 *
 * "merge" is the historical behaviour (non-destructive union). "remote" clears this
 * device's tree and rebuilds it from the newest peer's packet. "local" deletes the
 * peers' bookmark files so this device's tree becomes the only one on offer.
 *
 * This is a LOCAL decision, never a field in SyncPacket: the wire contract stays v1.0.
 */
export type FirstSyncChoice = "merge" | "remote" | "local";

// ─── Sync Packet ───────────────────────────────────────────────────────────

export interface SyncPacket {
  version: "1.0";
  device_id: string;
  /**
   * The human-readable name of the device that wrote this, so a peer can list devices by
   * something other than a UUID.
   *
   * Optional: a packet from an older build carries none, and the reader falls back to a
   * shortened id. Nothing keys off it — the file name and every identity check use
   * device_id — so a rename never orphans a file. It travelled only inside the sessions
   * payload before, which meant a device with Sessions turned off was nameless to its peers.
   */
  device_label?: string;
  /**
   * What the writing device runs: the browser's name and its engine, so a device list can
   * tell the Chrome build and the Firefox build on one machine apart (#10).
   *
   * Optional, and absent from every packet written before it existed: a reader shows
   * nothing then. Deliberately nothing more than these two: no version, no OS, no hardware
   * or install id, since anything finer than "Brave on Chromium" starts to fingerprint.
   * Display only, like `device_label`; nothing keys off it.
   */
  device_browser?: DeviceBrowser;
  timestamp: string; // ISO-8601
  data_type: DataType;
  checksum: string; // SHA-256 hex of the plaintext payload
  encrypted: boolean;
  payload: string; // JSON string, optionally encrypted
  // LEGACY (read-only): packets from older builds carry a passphrase verifier
  // (createKeyVerifier) that peers check for a clearer mismatch error. It is no
  // longer WRITTEN — a known-plaintext verifier on third-party storage is an
  // offline brute-force oracle on the passphrase; a mismatch now surfaces via the
  // payload's GCM decrypt failure instead. Absent on plaintext + current packets.
  verifier?: string;
}

// ─── Bookmark ──────────────────────────────────────────────────────────────

export interface SyncBookmark {
  id: string;
  parentId: string | null;
  title: string;
  url?: string;
  dateAdded: number;
  children?: SyncBookmark[];
  _deleted?: boolean;
  // Top-level roots only, and optional for back-compat with packets written before
  // root-kind sync: the sender's own answer to "which root is this?" (bar/other/…), so
  // the receiver doesn't have to guess from an id that is only meaningful on the sender's
  // profile. Edge 142 renumbered every bookmark id, which is what made the guess fail.
  rootKind?: RootKind;
}

// A deletion marker so a removed bookmark propagates (and doesn't resurrect from
// a peer that still has it). Keyed by URL since merge is URL-based.
export interface Tombstone {
  url: string;
  deletedAt: number; // epoch ms
  // Did THIS device record the deletion? Local-only bookkeeping: it is stripped by
  // exportBookmarkPayload and never reaches the wire.
  //
  // A merge folds every peer's log into ours, which is load-bearing (it is what keeps a
  // deletion applied when a stale peer still advertises the bookmark). Publishing the
  // result was not: every device reads every peer's file, so nothing needs relaying, and
  // relaying turned one refused deletion into a request every device kept making of every
  // other one, forever, for bookmarks all of them still had.
  //
  // `undefined` means own. Records written before 1.3.2 carry no flag, and a device
  // cannot tell in hindsight which of them it recorded itself — reading them as foreign
  // would silently drop deletions that have not reached every peer yet. The poisoned ones
  // among them are caught on the way out instead, by the rule that we never publish a
  // tombstone for a URL we still hold.
  own?: boolean;
}

// A move marker: a URL was last (re)placed into its folder at `at`. Lets bookmark
// MOVES propagate with last-write-wins (folders have no stable identity, and a
// move keeps the URL but changes its parent — which the URL-keyed merge ignores).
export interface MoveRecord {
  url: string;
  at: number; // epoch ms
}

// A folder-reposition marker. Folders carry no URL, so the URL-keyed MoveRecord
// can't describe a folder that was reordered among its siblings. `path` is the
// browser-agnostic identity — `[rootKind, ...ancestorTitles, folderTitle]` (e.g.
// ["bar","Work","Docs"]). Propagated with LWW like MoveRecord. Only pure reorders
// (same parent) are recorded; a cross-parent folder move relocates its bookmarks
// via the URL move-log and the emptied shell is cleaned up on the receiver.
//
// Placement is ANCHOR-based, not absolute: `prev`/`next` are the keys of the
// siblings immediately before/after the folder at move time (a bookmark → `u:<url>`,
// a folder → `f:<title>`), so the receiver positions the folder relative to a shared
// sibling — an absolute index doesn't translate when the two devices have different
// (device-local) siblings. `index` is kept only as a last-resort fallback when
// neither anchor exists locally.
/**
 * LWW record of a bookmark's TITLE, keyed by URL — the same identity the rest of the
 * bookmark sync uses. The tree already carries titles; what was missing was any way to
 * decide WHOSE title is newer, so the merge had no basis to overwrite one and simply
 * never did.
 */
export interface TitleRecord {
  url: string;
  title: string;
  at: number; // epoch ms
}

/**
 * A folder rename, recorded as an OPERATION (from → to) rather than as a state.
 *
 * A folder has no cross-device id: its identity IS its path, i.e. its title and its
 * ancestors' titles. So a rename changes the very key a state record would be filed
 * under, and the receiver would see an unrelated folder appear rather than a rename.
 * Recording the operation keeps both ends of the change, so the receiver can find the
 * folder it already has and rename it in place.
 */
export interface FolderRenameRecord {
  path: string[]; // the PARENT's path: [rootKind, …ancestorTitles]
  from: string;
  to: string;
  at: number; // epoch ms
  /** A bookmark the folder holds (canonical url), when same-named siblings make the path
   *  name more than one folder (#51). Peers on an older build neither send nor read it. */
  holds?: string;
}

export interface FolderMoveRecord {
  path: string[];
  index: number;   // fallback only (absolute position on the source device)
  at: number;      // epoch ms
  prev?: string;   // sibling key immediately before the folder (undefined = it's first)
  next?: string;   // sibling key immediately after the folder (undefined = it's last)
  holds?: string;  // as FolderRenameRecord.holds
}

/**
 * When a bookmark appeared on THIS device, for the case where `dateAdded` says otherwise (#27).
 *
 * The merge decides "is this bookmark newer than that deletion" from `dateAdded`, which is
 * right until an import sets it: a browser restoring a bookmark export honours the saved
 * ADD_DATE, so the restored bookmark reads as months old and an older deletion undid the
 * restore. Local-only; what peers need of it travels as the exported `dateAdded`.
 */
export interface AppearedRecord {
  url: string;
  at: number; // epoch ms
}

/**
 * A folder was deleted on the device that published this (#26).
 *
 * A tombstone is URL-keyed, so it can say that a folder's bookmarks went but never that the
 * folder did, and every device that applied the tombstones kept the folder as an empty shell.
 * A folder has no cross-device id, so this is keyed the way FolderMoveRecord is:
 * `path` = `[rootKind, …ancestorTitles, folderTitle]`.
 */
export interface FolderDeleteRecord {
  path: string[];
  at: number; // epoch ms
  // Local bookkeeping, as on Tombstone: set on a deletion this device made, stripped before
  // publishing. Only a device's own folder deletions ever leave it.
  own?: boolean;
}

/**
 * A folder that a merge emptied on THIS device and had to leave standing (#26).
 *
 * Emptying a folder is not deleting it, so when a peer's deletions empty a folder here and
 * the peer has not recorded deleting the folder, it stays. If the peer deletes it later,
 * nothing empties it here a second time, so the merge remembers which empty folders are its
 * own doing: only those may be taken by a deletion record that arrives afterwards. An empty
 * folder made here was never synced (empty folders never are), and a peer's record for the
 * same path says nothing about it. Local-only, by local id; an entry goes when its folder
 * does, or once something has been put back in it.
 */
export interface KeptShellRecord {
  id: string;
  at: number; // epoch ms, when a merge left it standing; for diagnosis, nothing expires by it
}

/**
 * A bookmark a merge created on THIS device, for the case where the browser did not keep it
 * as given (#41).
 *
 * The merge decides "do we have this already" by URL, so a browser that stores a different
 * URL than it was handed never matches the peer's bookmark, and every merge added another
 * copy. Norton Neo appears to keep a peer's `chrome://newtab/` as `neo://newtab/`, and one
 * bookmark became thousands, one per sync.
 *
 * `kept` says what became of it. Absent: created as given, not yet confirmed by a later
 * merge. A string: the browser keeps it under that URL, and the merge treats the two as one
 * bookmark. `null`: it was gone by the next merge although nobody deleted it, so creating it
 * again would only repeat that. Local-only, keyed by the peer's URL.
 */
export interface CreatedRecord {
  url: string;
  at: number; // epoch ms, when the merge created it
  kept?: string | null;
}

/**
 * The peer's date for a bookmark a merge created here. The browser stamps a copy with NOW;
 * a deletion on the peer is compared against that copy's dateAdded, so without the peer's
 * original date a deletion just before the copy lost and the bookmark came back.
 */
export interface MergeDateRecord {
  id: string;
  url: string;
  dateAdded: number; // epoch ms, the peer's
  at: number;        // epoch ms, when the merge created it; expires with the tombstone TTL
}

/**
 * A bookmark a PEER's deletion removed here, for the mass-delete guard's window (#41).
 *
 * The guard used to judge each merge on its own, so a deletion that arrived in several
 * smaller pieces passed piece by piece, every one of them under the cap, and the tree
 * emptied just the same. The merge now remembers what peers removed here recently and holds
 * the next piece against the total. Keyed by canonical URL, the unit the guard counts in.
 * Local-only; an entry leaves when it ages out of the window, and the whole list goes when
 * the user approves a blocked deletion, which settles everything the card showed.
 */
export interface PeerRemovalRecord {
  url: string;
  at: number; // epoch ms, when the merge removed it
}

/**
 * A folder or a single bookmark this device keeps out of sync (#54).
 *
 * An extension that maintains a huge bookmark folder of its own made every sync crawl and
 * froze the browser while Kesonode pushed thousands of bookmarks it had no business with.
 * Excluded nodes stay here untouched: they are never published, and nothing a peer sends
 * creates, moves, renames or deletes anything inside them.
 *
 * Keyed the way folders are everywhere else, by path, because the peer's copy of the same
 * folder has to be recognised too. `path` is `[rootKind, …ancestorTitles, folderTitle]` for
 * a folder, and the PARENT folder's path for a bookmark, which also carries `url`. `id` is
 * the local id when it was excluded: it keeps a folder excluded here after a rename or a
 * move, which a path alone would lose. Local-only, like the rest of the settings.
 */
export interface BookmarkExclusion {
  path: string[];
  url?: string;
  id?: string;
}

// Bookmark sync payload: the live tree plus the device's deletion log.
// (Older packets are a bare SyncBookmark[] — handled for backward compatibility.)
export interface BookmarkPayload {
  tree: SyncBookmark[];
  tombstones: Tombstone[];
  moves?: MoveRecord[]; // optional for back-compat with packets written before move-sync
  folderMoves?: FolderMoveRecord[]; // optional for back-compat (added with folder-reorder sync)
  titles?: TitleRecord[]; // optional for back-compat (added with rename sync)
  folderDeletes?: FolderDeleteRecord[]; // optional for back-compat (added with folder-deletion sync)
  folderRenames?: FolderRenameRecord[]; // optional for back-compat (added with rename sync)
}

// ─── History ───────────────────────────────────────────────────────────────

export interface SyncHistoryItem {
  url: string;
  title?: string;
  lastVisitTime: number;
  visitCount: number;
  _deleted?: boolean;
}

// ─── Session ───────────────────────────────────────────────────────────────

export interface SyncSession {
  id: string;
  device_id: string;
  savedAt: string;
  label?: string;
  tabs: Array<{
    url: string;
    title?: string;
    pinned: boolean;
    favIconUrl?: string;
    /** Index into `groups`. Absent for a tab in no group. */
    group?: number;
  }>;
  /**
   * The tab groups the tabs point into, in the order their first tab appears (#11).
   * Absent when no tab is grouped, so a session without groups is byte for byte what it
   * was before groups existed, and nobody's checksum moves on the upgrade. Older builds
   * ignore both fields. Not the browser's own group id: that is a per-run integer and
   * would change the checksum on every browser restart.
   */
  groups?: SyncTabGroup[];
}

/** The nine tab group colours Chrome and Firefox share, so a colour crosses engines as is. */
export const TAB_GROUP_COLORS = [
  "grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange",
] as const;
export type TabGroupColor = (typeof TAB_GROUP_COLORS)[number];

/**
 * One group of a session. Both fields need the `tabGroups` permission on the device that
 * publishes them, so a device without it sends `{}`: the tabs still come back together,
 * unnamed, in a colour the browser picks. `collapsed` is deliberately not here: it is
 * per-screen view state, like the active tab, and a restore shows what it brought back.
 */
export interface SyncTabGroup {
  title?: string;
  color?: TabGroupColor;
}

/** A peer device's stored session, keyed by device_id in `konode_remote_sessions`. */
export interface RemoteSessionEntry {
  device_id: string;
  timestamp: string; // ISO-8601, from SyncPacket.timestamp
  session: SyncSession;
}

// ─── Extension ─────────────────────────────────────────────────────────────

export interface SyncExtension {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  homepageUrl?: string;
  storeUrl: string; // a host-pinned store link: CWS listing (chrome) or AMO search (firefox)
  description?: string;
  // The browser's own ExtensionType string, carried verbatim. Chrome emits
  // "extension" | "hosted_app" | "packaged_app" | "legacy_packaged_app" | "theme" |
  // "login_screen_extension" and Firefox adds more; it never emits "app". This was
  // declared as "extension" | "theme" | "app" and CAST to, which made every app-typed
  // entry fail an === "extension" test at the display end after surviving the whole
  // sync. Consumers ask what this is NOT (see missingLocally), never what it is.
  type: string;
  // Source browser/store. Extension ids don't cross stores, so this + the name/
  // homepage drive cross-browser matching. Optional for legacy packets (inferred).
  store?: "chrome" | "firefox";
}

/** A peer device's stored extension list, keyed by device_id in `konode_remote_extensions`. */
export interface RemoteExtensionEntry {
  device_id: string;
  timestamp: string; // ISO-8601, from SyncPacket.timestamp
  extensions: SyncExtension[];
}

// ─── Sent tabs (#92) ──────────────────────────────────────────────────────
// Kesonode has no server, so a sent tab travels through the user's own storage: each
// device publishes `konode_sent_<device_id>.json` (namespace depends on compat mode —
// see compat/protocol.ts), the receiver lists the id in its own file, and the sender
// then drops it. A tab therefore arrives on the receiver's NEXT sync.

/** A tab one device sent to another. Travels in the sender's `…_sent_<id>.json`. */
export interface SentTab {
  id: string;
  /** The receiving device's id. */
  to: string;
  url: string;
  title?: string;
  /** Epoch ms. */
  sent_at: number;
}

/** What a device publishes about sent tabs, inside the (optionally encrypted) payload. */
export interface SentTabsPayload {
  /** Tabs this device sent that the receiver has not confirmed yet. */
  sent: SentTab[];
  /** Ids of tabs this device opened, so their senders can drop them. */
  received: string[];
}

/** The file itself: the same envelope as a sync packet, minus the data type. */
export interface SentTabsFile {
  version: "1.0";
  device_id: string;
  device_label?: string | null;
  checksum: string;
  encrypted: boolean;
  payload: string;
}

/** A device this one can send a tab to: one whose build publishes a sent-tabs file. */
export interface SendTarget {
  device_id: string;
  label: string | null;
}

export interface BackendConfig {
  type: BackendType;
  label: string;
  enabled: boolean;
  // Google Drive
  gdrive?: {
    folderId?: string;
  };
  // WebDAV (Nextcloud, pCloud, Synology, etc.)
  webdav?: {
    url: string;
    username: string;
    password: string;
    path?: string; // subfolder, default "konode"
  };
  // GitHub
  github?: {
    token?: string;
    repo?: string; // "owner/repo"
    branch?: string;
    path?: string; // subfolder in repo, default "konode"
  };
  // Gitea / Forgejo: the GitHub block plus the instance address. A block of its own, not
  // a base URL on GitHub's, so switching cards can never send one forge's token to the other.
  gitea?: {
    url?: string; // the instance, e.g. "https://git.example.com" (a subpath install keeps its path)
    token?: string;
    repo?: string; // "owner/repo"
    branch?: string;
    path?: string; // subfolder in repo, default "konode"
  };
  // Dropbox: no fields to type, the sign-in is the setup. `account` is the account id the
  // device signed in with (`dbid:…`), written at sign-in. It is in the config so the
  // destination tag changes with the account, and a device moved to another Dropbox
  // re-uploads into it instead of trusting checksums recorded for the old one.
  dropbox?: {
    account?: string;
  };
  // S3 and S3-compatible storage: Amazon S3, MinIO, RustFS, Cloudflare R2, Backblaze B2,
  // Wasabi. Signed with SigV4 (s3-sigv4.ts); see s3-backend.ts for how an endpoint, the
  // bucket and path-style addressing become a URL.
  s3?: {
    endpoint?: string; // e.g. "https://s3.example.com"; empty means Amazon S3 in `region`
    region?: string; // empty means the one the endpoint implies, else "us-east-1"
    bucket?: string;
    prefix?: string; // the folder in the bucket, default "konode"; "" is the bucket's root
    accessKeyId?: string;
    secretAccessKey?: string;
    // host/bucket rather than bucket.host. Unset means on for a custom endpoint and off for
    // Amazon S3, which is what each expects.
    pathStyle?: boolean;
  };
}

// ─── Extension Settings ────────────────────────────────────────────────────

export interface SyncSettings {
  device_id: string;
  device_label: string;
  enabled_types: DataType[];
  backends: BackendConfig[];
  active_backend: BackendType | null;
  sync_interval_seconds: number; // default: 60
  conflict_strategy: ConflictStrategy;
  /**
   * Per-data-type overrides for `conflict_strategy`. Absent, or an absent key, means the
   * global strategy applies. Stored as a small map rather than four top-level settings so
   * a backup written by an older build remains a complete description.
   */
  conflict_strategies?: Partial<Record<DataType, ConflictStrategy>>;
  /**
   * Whether a peer's recorded move may reorder/relocate a bookmark this device already
   * holds. See BookmarkOrderMode. Optional: older builds behave as "lww".
   */
  bookmark_order_mode?: BookmarkOrderMode;
  /**
   * Take a restore point automatically right before a merge that is about to remove a
   * meaningful number of bookmarks here, so "Undo this sync" has something to go back to.
   * Default on; optional so a settings blob from an older build keeps working.
   */
  auto_restore_point?: boolean;
  /**
   * Keep a local ring of recent open-tab sessions, so a crash or a closed window does not
   * lose the tabs between two synced sessions. The ring never leaves this device through
   * the sync protocol; it is browsing data and is only shown in Settings.
   */
  session_autosave_enabled?: boolean;
  history_days_limit: number; // default: 30
  // Safety net: the bookmark merge refuses a peer deletion that would remove more
  // than this % of local bookmarks (guards against a corrupt/oversized tombstone
  // log wiping the tree). Default 60; raise it if you routinely delete in bulk.
  bulk_delete_percent: number;
  // Bookmarks this device keeps to itself (#54). Optional: settings stored by an older
  // build have none, which means nothing is excluded.
  excluded_bookmarks?: BookmarkExclusion[];
  auto_sync: boolean;
  sync_on_change: boolean;       // trigger sync immediately on bookmark change
  /**
   * Whether restoring a session opens that session's PINNED tabs too.
   *
   * Off by default, and absent means off: pinned tabs are usually a device's own app tabs
   * (mail, a calendar), whose addresses drift as they are used, so a restore used to open
   * them again beside the identical tab already pinned here. Read straight from storage by
   * `getRestorePinnedTabs()` so the worker can answer it without minting a device id.
   */
  restore_pinned_tabs?: boolean;
  notifications_enabled: boolean;
  debug_mode: boolean;
  // E2EE (opt-in) — wired into the sync engine; see src/lib/crypto/encryption.ts
  encryption_enabled: boolean;
  encryption_passphrase?: string; // device-local only: never uploaded, never leaves chrome.storage.local
  // True once the user has finished first-run setup (onboarding wizard, or a first
  // working config in Options). Gates the "Finish setting up Kesonode" card so it never
  // reappears while the user browses provider cards after they're already set up.
  onboarding_completed?: boolean;
  /**
   * Where this device publishes its data. Optional on purpose: a settings blob written by
   * an older build has none, which means "upstream" and changes nothing.
   *  - "upstream": upstream `konode` folder + `konode_*` files (fully compatible).
   *  - "isolated": upstream folder + `kesonode_*` files, reading both prefixes.
   *  - "standalone": `kesonode` folder + `kesonode_*` files, reading only its own.
   * Every device in a sync group must pick the same mode. See src/lib/compat/protocol.ts.
   */
  compat_mode?: "upstream" | "isolated" | "standalone";
  /**
   * Whether "Send to device" sits in the browser's right-click menu. Device-local, like
   * every setting. The popup's paper-plane icon is not affected. Optional: absent, as in
   * settings stored by an older build, means on.
   */
  send_context_menu?: boolean;
  /**
   * Automatic sync is parked by the user (popup Pause). It holds BOTH automatic triggers —
   * the periodic alarm and the bookmark-change burst — while `Sync now` keeps working and
   * local edits are still recorded. Optional: absent means not paused.
   */
  sync_paused?: boolean;
  /**
   * Local change guard (lib/sync/change-guard.ts). When on, a bookmark tree that keeps
   * changing by a large amount across consecutive cycles has its upload held until it
   * settles, so a runaway rewrite or a browser's own sync looping with Kesonode is not
   * broadcast to every peer. Default on. Optional so a blob written by an older build
   * (which had no such field) simply keeps the default.
   */
  guard_enabled?: boolean;
  /**
   * The absolute floor (bookmark entries) that counts as a "large" change between two
   * cycles, before the 30%-of-the-tree check. Exposed so users who routinely import or
   * reorganize big folders can raise it. Optional: older builds have none → default.
   */
  guard_cap?: number;
  /**
   * Optional, bring-your-own-key AI helper for bookmarks. All four are OPTIONAL so a
   * settings blob written by an older build reads as "AI off" without a migration.
   *
   * The feature is off by default and nothing is sent anywhere until the user turns it
   * on AND asks a question. The request goes only to `ai_base_url`, which the user typed;
   * Kesonode has no server and never sees the key, the question or the answer.
   * `ai_api_key` is device-local only: never uploaded, never synced, and deliberately
   * stripped from settings backups in utils/storage.ts.
   */
  ai_enabled?: boolean;
  ai_base_url?: string;
  ai_api_key?: string;
  ai_model?: string;
}

/**
 * A portable copy of THIS INSTALLATION's configuration, for carrying it across an
 * upgrade that changes the extension ID (a new unpacked folder, a new browser profile).
 *
 * Only configuration travels. Tombstones, bookmark caches, conflict packets and the sync
 * lock are per-install working state: replaying them onto a fresh install would make a
 * device that has never merged anything claim it already had. The sync data itself lives
 * in the user's backend and is not part of this file.
 *
 * `keys.*` keep the exact values found in chrome.storage.local. They are not parsed here
 * so a future session shape needs no change to the backup format. See utils/storage.ts.
 *
 * Compatibility rule: add settings as OPTIONAL fields with a default and keep the format
 * version where it is. Only a change an old reader cannot understand warrants a new
 * version, and that version needs a migration in utils/storage.ts.
 */
export interface SettingsBackup {
  format: "kesonode-settings";
  /**
   * The FORMAT version, not the extension version. `exportSettingsBackup` always writes
   * SETTINGS_BACKUP_VERSION; `importSettingsBackup` reads every version in
   * SUPPORTED_BACKUP_VERSIONS and walks BACKUP_MIGRATIONS up to the current one. See
   * utils/storage.ts before changing any of them.
   */
  version: number;
  exportedAt: string;
  extensionVersion: string;
  /**
   * What this file did with the secrets (v2+). Absent on a v1 file, which always carried
   * them; the v1 migration marks it `included` so one reader handles both.
   *
   *   included   plain text, by explicit choice — the caller encrypts before writing
   *   redacted   deliberately absent: passwords, tokens, session and passphrase
   *   encrypted  the `keys` object lives inside `ciphertext`
   */
  credentials?: "included" | "redacted" | "encrypted";
  /**
   * Optional SHA-256 over the whole envelope except this field. Optional on purpose: a
   * file written before checksums existed has none and must stay readable. It detects
   * accidental damage only — there is no secret, so it is not an authentication code.
   * See utils/checksum.ts.
   */
  checksum?: string;
  /** Absent only when `credentials` is `encrypted`, where it is inside `ciphertext`. */
  keys?: {
    settings: SyncSettings;
    gdriveSession?: unknown;
    gdriveFolder?: unknown;
  };
  /** `credentials: "encrypted"` only: base64 of salt + IV + AES-256-GCM ciphertext. */
  ciphertext?: string;
}

// ─── Sync State ────────────────────────────────────────────────────────────

export interface SyncState {
  status: SyncStatus;
  last_sync: string | null; // ISO-8601
  last_error: string | null;
  /**
   * Which data types are behind `last_error`, when that can be said at all.
   *
   * A missing `management` permission is one type's problem; the other three sync in the
   * same cycle and are perfectly current. Without this the popup had only the global
   * status to colour by, so one revoked permission painted all four Active Streams red and
   * called them stale. Absent or empty means NOT attributable (the backend is unreachable,
   * the setup is incomplete), which really is every type's problem, and the popup falls
   * back to reddening all of them. Optional because a state written by an older build does
   * not carry it.
   */
  failed_types?: DataType[];
  pending_conflicts: ConflictItem[];
  /**
   * How many syncs of each type have COMPLETED on this device. Internal bookkeeping: the
   * popup reads 0 as "never synced" and onboarding watches it climb. It is not a count of
   * items, and it used to be printed as one — Settings → Activity showed "书签 683 /
   * 扩展 682" after 683 cycles and read as an inventory.
   */
  sync_counts: Record<DataType, number>;
  /**
   * How many ITEMS of each type this device last synced, which is what Activity shows:
   * bookmarks = links in the merged tree, history = entries in the exported window,
   * extensions = extensions published, sessions = peer sessions available to restore
   * (sessions are keyed per device — this device's own is the browser you are in).
   * Optional because a state written before this field existed does not carry it.
   */
  sync_totals?: Record<DataType, number>;
  /**
   * Completed sync CYCLES. `sync_counts` counts per type, so summing it (683 + 682 = 1365)
   * doubled every ordinary cycle; this is the number the "同步运行" tile means. Optional
   * for the same reason as `sync_totals`; callers fall back to max(sync_counts).
   */
  sync_cycles?: number;
  bytes_transferred: number;
  /**
   * The receipt for the last completed cycle. Optional because state written by an older
   * build does not carry it; the full ring lives in storage and is read by Activity.
   */
  sync_report?: SyncReport | null;
  // Set when the mass-delete guard blocked an unusual peer deletion on the last sync
  // (and an auto-snapshot was saved). Cleared at the start of each sync. `blocked` is
  // how many local bookmarks the guard refused to remove, out of `local_total`.
  //
  // Everything past `blocked` is optional because a notice written by an older build
  // does not carry it, and this object is read back from storage. The device is the
  // useful half: a bare count says 48 bookmarks without saying 48 of what, or which
  // machine asked, and both are needed before anyone can decide to approve it (#18).
  // `recent` is what other devices' deletions already removed here within the guard's
  // window: when it is not 0, that is why a deletion smaller than the cap was held back.
  // `sample` is the first few of the `blocked` bookmarks themselves (#23), already capped
  // in count and length by the merge; `blocked` minus its length is the "and N more".
  recovery_notice?: {
    at: string;
    blocked: number;
    cap?: number;
    local_total?: number;
    recent?: number;
    sample?: BlockedBookmark[];
    device_id?: string;
    device_label?: string | null;
  } | null;
  /**
   * Set when the local change guard held THIS device's bookmark upload on the last sync
   * (lib/sync/change-guard.ts). Nothing was deleted or reverted: the tree changed by
   * more than the cap between two syncs, so publishing it was paused until it settles.
   * Cleared at the start of each sync. Optional because a state written by an older
   * build does not carry it.
   */
  guard_notice?: {
    at: string;
    /** Entries differing from the previous cycle's tree. */
    changed: number;
    cap: number;
    /** Consecutive large-change cycles that led to the hold. */
    unstableRounds: number;
  } | null;
  /**
   * A first-sync direction decision is waiting. While set, sync() neither merges nor
   * publishes bookmarks, so neither side is changed behind the user's back. Optional
   * because a state written by an older build cannot carry it.
   *
   * Metadata only: the peer packets are re-read when the user answers, never parked in
   * `konode_state` (which setState() rewrites and STATE_UPDATE broadcasts in full).
   */
  first_sync_pending?: {
    at: string;
    /** How many other devices currently have a bookmark file in the sync folder. */
    peer_count: number;
  } | null;
}

/**
 * One bookmark a blocked deletion would remove, as the Activity card lists it (#23). Its
 * fields are cut to a fixed length before they are stored: see `blockedSample`.
 */
export interface BlockedBookmark {
  title: string;
  url: string;
}

/**
 * A queued manual conflict. Deliberately METADATA ONLY — it lives in `konode_state`,
 * which every setState() rewrites in full and every STATE_UPDATE broadcasts to the
 * popup. The peer's raw packet is parked in `konode_conflict_packets` instead (see
 * getConflictPacket), keyed by `id`.
 *
 * The three payload fields below are LEGACY, read-only: older builds inlined the full
 * local tree, the full remote tree AND the raw packet here — the same data up to three
 * times, per conflict, in the object rewritten on every status change. `local_version`
 * was never read by anything at all. They're still accepted so a conflict queued by an
 * older build can still be resolved; nothing writes them.
 */
export interface ConflictItem {
  id: string;
  data_type: DataType;
  device_id: string; // the peer this conflict is against (dedupe key; correct map key on apply)
  /**
   * That peer's name, copied off its packet when the conflict is queued.
   *
   * The card asks you to choose between local and remote, and without this there is
   * nothing on it that says WHICH remote. With one peer you can infer it; with three the
   * question cannot be answered as asked. `device_label` rides outside the encrypted
   * payload, so it is readable here even when everything else about the peer is not.
   * Optional because a peer on a build older than 1.2.0 sends no name at all.
   */
  device_label?: string;
  local_version?: unknown;
  remote_version?: unknown;
  remote_packet?: SyncPacket;
  /**
   * What the peer's bookmarks held when this was queued, as a hash of `bookmarkContent`
   * (#34). Resolving remembers it rather than the peer's checksum, which moves with every
   * date and log entry the peer writes, so the same question stops coming back while the
   * peer's bookmarks stay the same. Absent for history, and for a peer this device could
   * not read.
   */
  content_key?: string;
  timestamp: string;
  resolved: boolean;
}

/**
 * What differs between this device and the peer on one Manual conflict card (#35), as the
 * Settings → Activity screen lists it. Worked out when the screen asks, from the parked
 * peer packet and this device's data as it is right then, and never stored.
 */
export interface ConflictDiff {
  /** What the peer has and this device does not. */
  only_remote: DiffSide;
  /** What this device has and the peer does not. */
  only_local: DiffSide;
  /** Bookmarks both have, under a different title or in a different folder. 0 for history. */
  changed: number;
}

/** One side of a ConflictDiff: how many, and the first few to list. */
export interface DiffSide {
  total: number;
  sample: BlockedBookmark[];
}

// ─── Sync receipt ──────────────────────────────────────────────────────────

/**
 * What one data type actually did in a completed cycle, as Settings → Activity shows it.
 *
 * A sync used to answer only "success", which is true of a cycle that added nothing,
 * merged a peer's entire tree, or removed half of this device's bookmarks. The receipt
 * answers "what changed here" instead: counts before and after, what arrived, what left,
 * and whether this device published.
 */
export interface SyncTypeReport {
  data_type: DataType;
  /** Peer files read this cycle. */
  peers: number;
  /** Items this device held before the merge. */
  local_before: number;
  /** Items this device holds after the merge. */
  local_after: number;
  /** Items that appeared here during the merge. */
  added: number;
  /** Items that disappeared here during the merge. */
  removed: number;
  /** Items relocated to a different folder/index. */
  moved: number;
  /** Titles changed to a peer's newer rename. */
  retitled: number;
  /** This device published its own file this cycle. */
  uploaded: boolean;
  /** The local change guard held this type's upload. */
  held: boolean;
  /** Restore point taken before applying this type, when one was. */
  snapshot?: string;
  /**
   * What the merge was about to do here, measured on the pre-merge tree (bookmarks only).
   * Recorded whether or not a snapshot was taken, so the receipt can say "this cycle
   * removed N" even when the danger threshold was not crossed.
   */
  preview?: {
    added: number;
    removed: number;
    moved: number;
    local_total: number;
    peer_total: number;
    sample: Array<{ title: string; url: string }>;
  };
}

/** The receipt for one completed sync cycle, newest first in History. */
export interface SyncReport {
  at: string;
  duration_ms: number;
  types: SyncTypeReport[];
  added: number;
  removed: number;
  total_before: number;
  total_after: number;
  /** The merge would have removed enough here to warrant telling the user. */
  dangerous: boolean;
  /** The automatic pre-apply restore point, when one was taken. */
  snapshot?: string;
  errors?: string[];
}

// ─── Search ────────────────────────────────────────────────────────────────

export type SearchSource = "bookmark" | "history" | "reading";

/** One search result from the popup or the address bar. */
export interface SearchHit {
  source: SearchSource;
  title: string;
  url: string;
  /** Folder path for bookmarks/reading list; omitted for history. */
  folder?: string;
  /** Local bookmark id, when the source has one. */
  id?: string;
  score: number;
}

// ─── Reading list ──────────────────────────────────────────────────────────

/**
 * One bookmark in the reading-list folder. The list is deliberately an ordinary bookmark
 * folder (`Kesonode Reading List`) so it syncs with the existing protocol and shows up in
 * every browser's own bookmark manager; this is just its display shape.
 */
export interface ReadingListItem {
  id: string;
  title: string;
  url: string;
  dateAdded: number;
  folder: string;
}

// ─── Cleanup ───────────────────────────────────────────────────────────────

/** The same canonical URL saved more than once. */
export interface DuplicateGroup {
  url: string;
  items: Array<{ id: string; title: string; folder: string; dateAdded: number }>;
}

/** A bookmark whose host did not answer an opt-in liveness check. */
export interface DeadLink {
  id: string;
  title: string;
  url: string;
  status?: number;
  error?: string;
}

export interface CleanupReport {
  duplicates: DuplicateGroup[];
  dead: DeadLink[];
  /** Bookmarks inspected for duplicates. */
  scanned: number;
  /** Whether the opt-in network check ran. */
  dead_checked: boolean;
  /** http(s) links the network check actually probed (cap and time limit apply). */
  dead_probed?: number;
  /** http(s) links it did not reach; 0 means the whole tree was covered. */
  dead_unchecked?: number;
}

// ─── Autosaved sessions ────────────────────────────────────────────────────

/**
 * An open-tab snapshot kept on THIS device between syncs. Device-local working state:
 * browsing data never travels through a SyncPacket from here.
 */
export interface AutosavedSession {
  id: string;
  saved_at: string;
  label?: string;
  /** A stable hash of the tab URLs, so an unchanged window does not add a row per sync. */
  signature: string;
  tabs: Array<{ url: string; title?: string; pinned: boolean }>;
}

// ─── Doctor ────────────────────────────────────────────────────────────────

export type DoctorStatus = "ok" | "warn" | "error" | "info";

export interface DoctorCheck {
  id: string;
  status: DoctorStatus;
  /** Already-localised sentence, or a short technical detail when no sentence fits. */
  detail?: string;
}

/**
 * The redacted diagnostic bundle. `text` is preformatted so a user can copy it in one
 * click; it contains no passphrase, token, password or full WebDAV URL.
 */
export interface DoctorReport {
  generated_at: string;
  version: string;
  checks: DoctorCheck[];
  text: string;
}


// ─── Backend Interface ─────────────────────────────────────────────────────

export interface IBackend {
  type: BackendType;
  isConfigured(): boolean;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  upload(packet: SyncPacket): Promise<void>;
  // All peer packets, excluding the caller's own file — so the engine can merge
  // across every device, not just one. Order is not significant: the engine sorts
  // newest-first by packet timestamp (`orderPeersByTime`), so backends may return
  // files in any order (e.g. directory-listing order).
  downloadAll(data_type: DataType, excludeDeviceId?: string): Promise<SyncPacket[]>;
  // The same pull, minus the peers whose file has not changed since this device last read
  // it. `known` maps a peer's device id to the change marker its file's listing carried
  // then; a peer whose listing still carries that marker is reported in `unchanged` and
  // not downloaded. Optional so a test backend may implement downloadAll alone, and the
  // engine then downloads everything as it always did.
  downloadChanged?(
    data_type: DataType,
    excludeDeviceId: string,
    known: Record<string, string>
  ): Promise<PeerPull>;
  /**
   * Peer files downloadAll could not read, as short descriptions. A backend skips such a
   * peer on purpose (one unreadable file must not stop the whole sync), but the engine
   * reads this afterwards and turns it into a VISIBLE problem instead of reporting a
   * clean sync with fewer devices than the folder holds. Per-instance working state,
   * never part of the wire format.
   */
  failedPeers?: string[];
  /**
   * Did the storage meter us during this backend's use? A 429 anywhere, or Nutstore's
   * 403 standing in for one.
   *
   * The engine reads it AFTER a cycle — and after a device listing or a restore-point
   * list, which is where the refusals used to be swallowed — because a refusal that is
   * only logged is a refusal that is repeated every minute. Once it is set, automatic
   * sync parks itself for a whole window instead of spending the next one too.
   * Per-instance working state, never part of the wire format.
   */
  rateLimited?: boolean;
  // `listVersions` used to sit here, returning [] from all three backends because none of
  // them can answer it: Drive, GitHub and WebDAV expose file history in three unrelated
  // ways and we never called it. Restore points are ordinary files we write ourselves
  // (sync/snapshots.ts), which is what version history is actually built on here.
  testConnection(): Promise<{ ok: boolean; message: string }>;
  // ── Generic named-file ops on the Konode folder ──────────────────────────
  // Used by snapshots (restore points) — files that live alongside the per-device
  // sync files but are invisible to downloadAll (they don't match its
  // `konode_<type>_` prefix). `name` is the basename in the folder; getFile returns
  // null when absent; listFiles returns basenames that start with `prefix`.
  putFile(name: string, content: string): Promise<void>;
  /**
   * An opaque token that changes whenever `name` changes — WebDAV/Drive ETag, GitHub blob
   * SHA — or `null` when the file does not exist. Throws when this storage cannot produce
   * one, which is the signal to the caller that conditional writes are unavailable.
   *
   * Only the shared restore-point index needs this. Every other file belongs to exactly
   * one device and is written by nobody else, but that index is read-merge-written by all
   * of them: two devices taking a restore point at the same moment each merged the other's
   * OLD list, and the later write dropped the earlier one's names and counts. The files
   * themselves were never at risk, only the annotations — but "my restore point lost its
   * name again" is indistinguishable, from the outside, from something much worse.
   */
  getFileVersion?(name: string): Promise<string | null>;
  /**
   * Write `name` ONLY if it still carries `version` (`null`: only if it does not exist
   * yet), returning false when someone else wrote in between. Has to be one conditional
   * request — a read followed by a write here would be the same race with more steps.
   *
   * Optional, and paired with getFileVersion: a backend that cannot do it leaves the
   * caller on the plain read-merge-write, which is what every backend did before.
   */
  putFileIfVersion?(name: string, content: string, version: string | null): Promise<boolean>;
  getFile(name: string): Promise<string | null>;
  listFiles(prefix: string): Promise<string[]>;
  // The same listing with each file's modification time, where the backend's listing
  // already carries one: Drive's `modifiedTime`, WebDAV's `getlastmodified`. The GitHub
  // contents API has no such field, and one commits query per file is not "for free", so
  // that backend leaves this out and callers fall back to what they did before (#30).
  listFilesWithTimes?(prefix: string): Promise<ListedFile[]>;
  deleteFile(name: string): Promise<void>;
}

/**
 * A peer file the listing named, with what the listing said about its version.
 *
 * WebDAV's ETag is not exact: many servers build it from the modification time and size,
 * so a rewrite of the same length inside the second it was read keeps the same ETag. The
 * engine trusts such a marker only after a read taken well after it was first listed.
 */
export interface PeerFile {
  device_id: string;
  marker: string | null;
  exact: boolean;
}

export interface PeerPull {
  /** Peers downloaded this time, each with its file as the listing described it. */
  fetched: Array<{ packet: SyncPacket; file: PeerFile }>;
  /** Peers whose listing marker equals the `known` one: listed, not downloaded. */
  unchanged: PeerFile[];
}

/** The device id in a `konode_<type>_<device>.json` name, or null when it is not one. */
export function peerDeviceId(name: string, data_type: DataType): string | null {
  const prefix = `konode_${data_type}_`;
  if (!name.startsWith(prefix) || !name.endsWith(".json")) return null;
  return name.slice(prefix.length, -".json".length) || null;
}

export interface ListedFile {
  name: string;
  /** epoch ms, or null when the listing gave no parseable time for this file */
  modified: number | null;
  /**
   * The file's size in bytes, where the listing carries one. A second, independent
   * version signal: two different files can share a second-resolution modification
   * time, and without the size a peer that republishes within the same second could
   * be served the previous bytes from the local packet cache.
   */
  size?: number;
}

// ─── Snapshots (bookmark restore points) ────────────────────────────────────

export interface SnapshotMeta {
  /** backend filename. `konode_snap_kept_<epochms>.json` is a point kept forever (Kesonode). */
  name: string;
  timestamp: number; // epoch ms (parsed from the filename)
  count?: number;    // bookmark count, from the shared index; absent if unreadable
  /** The device that saved it, as `SyncSettings.device_label`. Absent on older index entries. */
  device_label?: string;
  /** The id of the device that saved it (`SyncSettings.device_id`), shorted for display.
   *  Absent on older index entries; paired with `device_label` so a point can name its
   *  origin device even when the label was left empty. */
  device_id?: string;
  /**
   * Kesonode-only. `<device label> · <short id>` EXACTLY as it was when this point was
   * saved, frozen into the index so the point keeps naming the device that took it.
   *
   * The live fields above are not enough on their own: a device renamed in Settings —
   * or, before that was fixed, a device whose name the extension silently rewrote —
   * re-labelled its OLDER restore points as well, and one machine's points could be
   * found under three different names. A restore point's origin is history; it must not
   * be re-derived from configuration that moves. Absent on points saved before this
   * field existed, which fall back to `device_label`/`device_id` (also frozen per entry).
   */
  auto_name?: string;
  /** The name the user gave this restore point. Absent or empty means unnamed. */
  label?: string;
  /** Kept forever: outside the rolling 10-point retention. Derived from the filename. */
  pinned?: boolean;
  /** "manual" = the button in Settings; "auto" = the bulk-delete guard. Absent = older build. */
  origin?: "manual" | "auto";
}

// ─── Message Types (background ↔ popup) ───────────────────────────────────

export type ExtensionMessage =
  | { type: "SYNC_NOW"; payload?: { data_type?: DataType } }
  | { type: "SEND_TAB"; payload: { to: string; url: string; title?: string } }
  | { type: "GET_STATE" }
  // When the periodic alarm will next fire, as epoch milliseconds (null when automatic sync
  // is off). Read from the ALARM, not from `last_sync + interval`: a manual sync does not
  // restart the timer, the guard and the rate-limit backoff delay a cycle without touching
  // the interval, and the browser clamps the period it stores. Anything derived from the
  // settings would therefore be a guess printed where a fact is expected.
  | { type: "GET_SYNC_SCHEDULE" }
  | { type: "GET_SETTINGS" }
  | { type: "SAVE_SETTINGS"; payload: Partial<SyncSettings> }
  // Carry configuration across an extension-ID change. EXPORT answers SETTINGS_BACKUP;
  // IMPORT takes a parsed (untrusted) JSON value and validates it in utils/storage.ts.
  // `includeCredentials` is opt-in and the result is encrypted by the caller before it
  // reaches disk: the default export carries no secrets at all.
  | { type: "EXPORT_SETTINGS"; payload?: { includeCredentials?: boolean } }
  // `e2eePassphrase` fills the gap in a redacted backup, which by design carries none.
  | { type: "IMPORT_SETTINGS"; payload: unknown; confirmImport?: boolean; asNewDevice?: boolean; e2eePassphrase?: string }
  | { type: "RESOLVE_CONFLICT"; payload: { id: string; resolution: "local" | "remote" } }
  // What differs on one pending conflict (#35). Read-only: opens the parked packet, applies nothing.
  | { type: "GET_CONFLICT_DIFF"; payload: { id: string } }
  | { type: "CLEAR_AUDIT_LOG" }
  | { type: "RESTORE_SESSION"; payload?: { id?: string } }
  | { type: "TEST_BACKEND"; payload: { backend: BackendType; config?: BackendConfig } }
  | { type: "CREATE_SNAPSHOT"; payload?: { pinned?: boolean } }
  | { type: "LIST_SNAPSHOTS" }
  | { type: "RESTORE_SNAPSHOT"; payload: { name: string } }
  | { type: "DELETE_SNAPSHOT"; payload: { name: string } }
  | { type: "RENAME_SNAPSHOT"; payload: { name: string; label: string } }
  | { type: "PIN_SNAPSHOT"; payload: { name: string; pinned: boolean } }
  | { type: "LIST_DEVICES" }
  | { type: "FORGET_DEVICE"; payload: { device_id: string } }
  // "Yes, apply the deletion the guard blocked." One-shot: consumed by the next merge.
  // `blocked` is the count the UI actually showed, not a number re-read in the worker:
  // sync() clears recovery_notice as it starts, so a click landing mid-sync would have
  // found nothing pending and refused. It also pins the approval to what the user saw.
  | { type: "APPROVE_BULK_DELETE"; payload: { blocked: number } }
  // Which side wins when a device with bookmarks first joins peers that also have some.
  // Asked once, in first-run setup (and there only); the popup links to that screen.
  | { type: "FIRST_SYNC_CHOICE"; payload: { choice: FirstSyncChoice } }
  // Re-open that same question on a device that has already synced. The automatic
  // question is once-per-install by design; this is the explicit way back when a
  // browser's own sync has rewritten the local tree and the user wants the cloud copy.
  | { type: "ASK_SYNC_DIRECTION" }
  // The group's bookmark baseline: a shared marker naming the device whose tree every
  // other device adopts once. Read for Activity/Settings, set by this browser, or cleared.
  | { type: "GET_BASELINE" }
  | { type: "SET_BASELINE" }
  | { type: "CLEAR_BASELINE" }
  // Popup/omnibox search across bookmarks, history and the reading list. Read-only.
  | { type: "SEARCH"; payload: { query: string; limit?: number } }
  // The reading list is an ordinary bookmark folder; these add/list/remove inside it.
  | { type: "READING_LIST_ADD"; payload: { url: string; title?: string } }
  | { type: "READING_LIST_LIST" }
  | { type: "READING_LIST_REMOVE"; payload: { id: string } }
  // Duplicate and (opt-in) dead-link scan. Apply removes the ids the preview listed.
  | { type: "CLEANUP_SCAN"; payload?: { dead_links?: boolean } }
  | { type: "CLEANUP_APPLY"; payload: { ids: string[] } }
  // Escape hatches: a Netscape HTML file, a Raindrop CSV, or a self-contained read-only
  // HTML snapshot. `upload` writes the self-contained snapshot to the sync folder instead
  // of handing it back for download.
  | { type: "EXPORT_BOOKMARKS"; payload: { format: "netscape" | "raindrop" | "view"; upload?: boolean } }
  // Delete the plaintext read-only page from storage (published by the export above).
  | { type: "REMOVE_VIEW_FILE" }
  // Redacted diagnostics for a bug report. Never includes credentials or passphrases.
  | { type: "RUN_DOCTOR" }
  | { type: "GET_SYNC_REPORTS" }
  | { type: "CLEAR_SYNC_REPORTS" }
  // Device-local autosaved sessions, and restoring a chosen subset of tabs.
  | { type: "LIST_AUTOSAVED_SESSIONS" }
  | { type: "RESTORE_SESSION_TABS"; payload: { urls: string[] } };

/**
 * One device with files in the sync folder.
 *
 * Built from the file NAMES plus one small packet per device, never from the payloads: a
 * history packet can be well over a megabyte, and listing devices has no business
 * downloading it. `device_label` and `timestamp` sit outside the encrypted payload, so both
 * are readable even with E2EE on and without the passphrase.
 */
/** The rendering engine a browser is built on. Three cover every browser Kesonode runs in. */
export type BrowserEngine = "chromium" | "gecko" | "webkit";

/** What a device runs, as its own packets say. See `SyncPacket.device_browser`. */
export interface DeviceBrowser {
  engine: BrowserEngine;
  /** "Brave", "Firefox", "Zen". Absent where the browser does not name itself to an extension, the usual case on WebKit. */
  name?: string;
}

export interface DeviceInfo {
  device_id: string;
  /** null when every packet we could read came from a build that didn't carry a name. */
  label: string | null;
  /**
   * ISO-8601 of this device's last upload: the newest modification time among its files when
   * the backend's listing reports them, else the timestamp of the one packet we read for its
   * name. null if neither was available.
   */
  lastSeen: string | null;
  /** null when the packet read for the name came from a build that did not record it. */
  browser: DeviceBrowser | null;
  types: DataType[];
  isSelf: boolean;
}

/**
 * The shared bookmark-baseline marker as Activity and Settings display it.
 *
 * `marker: null` means no baseline is set — as far as this device can tell. `cached` says
 * the answer came from the last copy this device read because the storage could not be
 * asked (a rate-limit window), so "not set" here may be "not visible right now".
 * `adopted_at` is the marker generation (its `at`) this device has already applied.
 */
export interface BaselineInfo {
  marker: { device_id: string; device_label?: string; at: string } | null;
  adopted_at: string | null;
  /** Extension version that designated the marker, when the marker records it.
   *  Missing means it was set by a build old enough not to record one. */
  set_with_version?: string;
  cached: boolean;
  /** The storage holds no marker, but this device set one and keeps its own record of
   *  it — the marker is gone from the storage, not from this browser's answer. */
  stale?: boolean;
}

export type ExtensionResponse =
  | { type: "STATE"; payload: SyncState }
  // `paused_until`: automatic syncs are parked until this time (rate-limit cooldown or
  // repeated-failure backoff). The periodic alarm keeps its normal scheduledTime through
  // both, so `next_at` alone claimed the next cycle would run when it will be skipped.
  | { type: "SYNC_SCHEDULE"; payload: { next_at: number | null; paused_until: number | null } }
  | { type: "SETTINGS"; payload: SyncSettings }
  | { type: "SETTINGS_BACKUP"; payload: SettingsBackup }
  | { type: "OK" }
  | { type: "ERROR"; payload: string }
  | { type: "TEST_RESULT"; payload: { ok: boolean; message: string } }
  // `partial`: the folder could not be listed and these are only the points this device
  // knows about, so another device's point may be missing. Absent means the list is the
  // backend's own answer.
  | { type: "SNAPSHOTS"; payload: SnapshotMeta[]; partial?: boolean }
  | { type: "SNAPSHOT_RESTORED"; payload: { restored: number } }
  | { type: "DEVICES"; payload: DeviceInfo[] }
  | { type: "DEVICE_FORGOTTEN"; payload: { removed: number } }
  | { type: "BASELINE"; payload: BaselineInfo }
  | { type: "CONFLICT_DIFF"; payload: ConflictDiff }
  | { type: "SEARCH_RESULTS"; payload: SearchHit[] }
  | { type: "READING_LIST"; payload: ReadingListItem[] }
  | { type: "READING_LIST_ADDED"; payload: { added: boolean; id?: string } }
  | { type: "CLEANUP_REPORT"; payload: CleanupReport }
  | { type: "CLEANUP_APPLIED"; payload: { removed: number } }
  | { type: "EXPORT_FILE"; payload: { filename: string; mime: string; content: string; uploaded?: boolean } }
  | { type: "DOCTOR"; payload: DoctorReport }
  | { type: "SYNC_REPORTS"; payload: SyncReport[] }
  | { type: "AUTOSAVED_SESSIONS"; payload: AutosavedSession[] };
