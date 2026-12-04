import { useEffect, useState, useCallback, useRef, Fragment } from "react";
import type { SyncSettings, SyncState, BackendType, DataType, BackendConfig, SyncExtension, SnapshotMeta, DeviceInfo, DeviceBrowser, BaselineInfo, SyncReport, DoctorReport, CleanupReport, AutosavedSession } from "@/lib/types";
import { sendMessage, request } from "@/lib/utils/messaging";
import { t, tParts, plural, isolate, catalogueLocale } from "@/lib/utils/i18n";
import { DORMANT_DEVICE_DAYS, isDormant, relativeTime } from "@/lib/device-activity";
import { ENGINE_LABEL } from "@/lib/utils/browser-identity";
import { interactiveSignIn, isDriveAuthAvailable, clearGDriveSession } from "@/lib/backends/gdrive-oauth";
import {
  DROPBOX_ORIGINS, clearDropboxSession, interactiveDropboxSignIn,
  isDropboxAuthAvailable, loadDropboxSession,
} from "@/lib/backends/dropbox-oauth";
import { forgeBaseUrl } from "@/lib/backends/gitea-backend";
import { s3Target, s3PathStyle, s3Prefix, inferS3Region } from "@/lib/backends/s3-backend";
import { isRefusedHttpUrl, isSecureBackendUrl } from "@/lib/utils/url";
import {
  allDataTypeAvailability, dataTypeAvailability, dataTypeApiPresent, ensurePermission,
  hasPermission, unsupportedReason, eventPresent, permissionsToEnable, tabGroupsAskable,
  type Availability, type PermissionOutcome,
} from "@/lib/utils/capabilities";
import {
  importSettingsBackupFromFile, isEncryptedSettingsBackup, missingImportedCredentials,
  redactedBackupNeedsPassphrase,
} from "@/lib/utils/settings-import";
import { snapshotDisplayName, snapshotIsUnnamed } from "@/lib/sync/snapshots";
import { baselineNeedsRedesignation } from "@/lib/sync/baseline";
import { searchAutosaved } from "@/lib/session-autosave";
import { duplicateRemovalPlan } from "@/lib/cleanup";
import {
  buildDataBackup, readDataBackup, type DataBackupBookmarkNode,
} from "@/lib/utils/data-backup";
import { UpdateSection } from "@/options/update-section";
import { menusApi } from "@/lib/sent-tabs-browser";
import { sendContextMenuOn } from "@/lib/utils/storage";

/**
 * The device row used to print the internal ids ("bookmarks, sessions") in the middle
 * of a translated sentence (upstream #87). The catalogue already holds the same words
 * the data-type switches use; Intl.ListFormat supplies each language's own punctuation,
 * so no separator has to be translated.
 */
function typeList(types: readonly DataType[]): string {
  return new Intl.ListFormat(catalogueLocale(), { type: "conjunction", style: "narrow" })
    .format(types.map((type) => t(`datatype_${type}`)));
}

/**
 * Which edges of a scroller still have content past them.
 *
 * A fixed mask is wrong in both directions: with nothing to scroll it fades edges that
 * aren't cut off, and sitting at the top of a long list it claims there is something
 * above. The platform has purpose-built answers for this — `scroll-state()` container
 * queries, and scroll-driven animations — but both are Chromium-only today, and Kesonode
 * runs on Firefox and on Orion (WebKit). So this measures instead.
 *
 * The ResizeObserver is what covers the tab strip: its overflow appears and disappears
 * with the window width, not with scrolling. `revision` re-measures when the CONTENT
 * changes without the box changing, which is how the log grows.
 */
// Interactive Google sign-in isn't supported on every engine (e.g. iOS WebKit /
// Orion); gate the Drive sign-in so users get a note instead of a dead end.
const DRIVE_AVAILABLE = isDriveAuthAvailable();

/** The same gate for Dropbox, which signs in through the same auth window — and also
 *  needs an app key compiled into the build, so a fork without one would otherwise offer
 *  a button that can only fail. */
const DROPBOX_AVAILABLE = isDropboxAuthAvailable();

/** Where an App-folder Dropbox app puts its files. Rendered as code inside
 *  `opt_dropbox_folder_hint`, never translated. */
const DROPBOX_FOLDER = "Apps/Kesonode";

/** A sign-in card this browser cannot complete: dimmed, and said so on the tile. */
const signInOff = (p: { signIn?: boolean; backend: BackendType }): boolean =>
  !!p.signIn && !(p.backend === "dropbox" ? DROPBOX_AVAILABLE : DRIVE_AVAILABLE);

// The provider grid's column count, from the same breakpoint as `.provider-grid` in the
// stylesheet. The grid needs it in script as well as in CSS: it decides after which tile
// the settings panel goes, which is the last tile of the selected one's row.
const PROVIDER_GRID_ONE_COL = "(max-width: 479px)";
function useMediaMatch(query: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const on = () => setMatch(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [query]);
  return match;
}

/**
 * Whether this browser has extension context menus at all. Firefox for Android has none,
 * so the "Send to device" switch would be a setting with no visible effect there.
 */
const hasContextMenus = menusApi() !== null;
import {
  Github, Info,
  Puzzle, AlertTriangle, CheckCircle2, XCircle,
  Loader2, ExternalLink, User, LogOut, Eye, EyeOff,
  Pencil, Key, Copy, Check, ArrowRight,
  Trash2, RotateCcw, Camera, Mail, Star, Pin, PinOff,
  Stethoscope, ListChecks, Download, ShieldCheck, FileDown, Undo2, GitMerge,
} from "lucide-react";
import { BookmarkExclusionTree } from "@/lib/ui/bookmark-exclusion-tree";
import { BookmarkList } from "@/lib/ui/bookmark-list";
import { ConflictsSection } from "@/options/conflicts-section";
import { AiSection } from "@/options/ai-section";
// Shown in the About section. The manifest is the single source of truth for the
// version — bump `package.json` and the build stamps it into the manifest.
const APP_VERSION = browser.runtime.getManifest().version;
// A self-built package has no store listing of its own, so reviewPageFor() answers null
// and the rating row/card stay hidden. Kept so a future listing needs one change, not two.
const REVIEW_PAGE = reviewPageFor(browser.runtime?.id ?? "");

function useScrollEdges<T extends HTMLElement>(axis: "x" | "y", revision: unknown = 0) {
  // A CALLBACK ref, not useRef, and that distinction was the whole bug. The audit list
  // only exists on the Activity tab, so on first mount ref.current was null and the effect
  // bailed. Switching to that tab attaches the node but changes nothing the effect depends
  // on, so it never ran again: no measure, no observer, no fade, forever. Holding the node
  // in state means mounting IS a dependency. The tab strip never showed this because it is
  // always mounted.
  const [el, setEl] = useState<T | null>(null);
  const [edges, setEdges] = useState({ start: false, end: false });

  useEffect(() => {
    if (!el) return;
    const measure = (): void => {
      const [pos, box, content] = axis === "x"
        ? [el.scrollLeft, el.clientWidth, el.scrollWidth]
        : [el.scrollTop, el.clientHeight, el.scrollHeight];
      // 1px of slack: fractional layout means scrollTop rarely lands on an exact 0 or on
      // an exact scrollHeight - clientHeight, so a strict compare leaves a hairline fade
      // stuck on at either end.
      setEdges({ start: pos > 1, end: pos + box < content - 1 });
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", measure);
      ro.disconnect();
    };
  }, [el, axis, revision]);

  const className = `scroll-fade${edges.start ? " fade-start" : ""}${edges.end ? " fade-end" : ""}`;
  return { ref: setEl, className };
}


// Kesonode brand mark — the glyph only; the container supplies the blue tile.
// Mirrors the sync arrows + node in public/icons/icon.svg.
function BrandMark({ size = 14, color = "currentColor" }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="48 48 160 160" fill="none" aria-hidden="true">
      <g stroke={color} strokeWidth={22} strokeLinecap="round" fill="none">
        <path d="M69.73 106.79 A62 62 0 0 1 186.27 106.79" />
        <path d="M186.27 149.21 A62 62 0 0 1 69.73 149.21" />
      </g>
      <path d="M198.49 102.34 L193.11 125.59 L174.05 111.24 Z" fill={color} />
      <path d="M57.51 153.66 L62.89 130.41 L81.95 144.76 Z" fill={color} />
      <rect x="111" y="111" width="34" height="34" rx="10" fill={color} />
    </svg>
  );
}

import { generateRecoveryKey, MIN_PASSPHRASE_LENGTH } from "@/lib/crypto/encryption";
import {
  KEYS, normalizeRemoteExtensions, setRateAnswered, encryptSettingsBackup,
  openSettingsBackup, type AuditEntry,
} from "@/lib/utils/storage";
import { auditLogText } from "@/lib/utils/audit-text";
import { isSafeContentUrl } from "@/lib/utils/url";
import { defaultOtherRootId } from "@/lib/utils/bookmark-roots";
import { browser, currentStore } from "@/lib/utils/ext";
import { missingLocally, installOrSearchUrl, storeUrlFor, inferStore, STORE_NAME, type LocalExtLike } from "@/lib/utils/extensions-match";
import { BACKEND_LABEL, FORK_LINKS, PERMISSION_LOST_PREFIX, STATE_UPDATE } from "@/lib/constants";
import { folderPathFor } from "@/lib/compat/protocol";
import {
  providerCards, providerById, providerFromConfig, providerLabel, nextcloudUrl, nextcloudBaseFromUrl, pcloudRegionOf,
  webdavUrlForCard,
  type ProviderId,
} from "@/lib/storage-providers";
import { ProviderLogo } from "@/lib/provider-logos";
import { reviewPageFor } from "@/lib/store-review";

// ─── Secret field ───────────────────────────────────────────────────────────
// Masks a *saved* secret (token / password / passphrase): once a value exists, the
// raw string is no longer bound into the DOM — the field shows a •••• summary until
// the user clicks Replace to enter a new one. The reveal toggle is per-field, so
// unmasking one secret no longer unmasks the others.
//
// `sensitive` = the E2EE passphrase: unlike a rotatable API token / password, the
// passphrase can't be cheaply changed (rotating means re-encrypting + re-keying every
// device), so its summary is fully content-free — no last-4 tail and a fixed dot count
// (no length leak). Screenshots / shoulder-surfing then reveal nothing.
function SecretField({
  value,
  onChange,
  placeholder,
  sensitive = false,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  sensitive?: boolean;
}) {
  const hasSaved = value.length > 0;
  const [editing, setEditing] = useState(!hasSaved);
  const [revealed, setRevealed] = useState(false);
  const [draft, setDraft] = useState("");
  const [copied, setCopied] = useState(false);
  // The parent can set the value out-of-band (e.g. "Generate a strong key" fills the
  // passphrase without going through our input). Our keystrokes keep draft === value,
  // so a divergence while editing means an external set — collapse to the saved
  // summary so the field isn't misleadingly empty (`draft` would still be "").
  useEffect(() => {
    if (editing && value && value !== draft) {
      setEditing(false);
      setDraft("");
      setRevealed(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable — no-op */ }
  };

  if (hasSaved && !editing) {
    const masked = sensitive
      ? "•".repeat(12)
      : "•".repeat(Math.min(Math.max(value.length - 4, 8), 24)) + value.slice(-4);
    return (
      <div className="input-pw-wrap input-pw-wrap-2">
        {/* Reveal shows the true value on demand (user-initiated) — the default
            summary stays content-free for the passphrase, so a screenshot leaks
            nothing, but the value is still peekable without having to overwrite it. */}
        <input className="field-input mono" type="text" value={revealed ? value : masked} readOnly tabIndex={-1} />
        <div className="btn-eye-group">
          <button
            className="btn-eye"
            type="button"
            title={revealed ? t("common_hide") : t("common_show")}
            onClick={() => setRevealed((v) => !v)}
          >
            {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
          <button
            className="btn-eye"
            type="button"
            title={copied ? t("opt_secret_copied") : t("opt_secret_copy")}
            style={copied ? { color: "var(--accent)" } : undefined}
            onClick={copy}
          >
            {copied ? <Check size={14} /> : <Copy size={14} />}
          </button>
          <button
            className="btn-eye"
            type="button"
            title={t("opt_secret_replace")}
            onClick={() => { setDraft(""); setRevealed(false); setEditing(true); }}
          >
            <Pencil size={14} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="input-pw-wrap">
      <input
        className="field-input mono"
        type={revealed ? "text" : "password"}
        value={hasSaved ? draft : value}
        onChange={(e) => { setDraft(e.target.value); onChange(e.target.value); }}
        placeholder={placeholder}
        autoComplete="off"
      />
      <button
        className="btn-eye"
        type="button"
        title={revealed ? t("common_hide") : t("common_show")}
        onClick={() => setRevealed((v) => !v)}
      >
        {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </div>
  );
}

// A secret being typed right now (import / export / confirm), vs SecretField's saved summary.
function PwInput(props: React.InputHTMLAttributes<HTMLInputElement>) {
  const [revealed, setRevealed] = useState(false);
  return (
    <div className="input-pw-wrap">
      <input {...props} type={revealed ? "text" : "password"} />
      <button
        className="btn-eye"
        type="button"
        title={revealed ? t("common_hide") : t("common_show")}
        onClick={() => setRevealed((v) => !v)}
      >
        {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </div>
  );
}

/** The bookmark folder an import creates, and the name the message reports.
 *
 *  Deliberately NOT a translated string: it is a folder name, so it travels to every other
 *  device through the sync. Translating it would give each language a different folder and
 *  break the one thing the sync exists for. Hoisted to a constant so the folder we create
 *  and the folder we claim to have created cannot drift apart. */
const IMPORT_FOLDER_NAME = "Kesonode Import";

// ─── Nav ──────────────────────────────────────────────────────────────────

type NavSection = "backend" | "data" | "device" | "ai" | "activity" | "advanced";

/** Tabs with settings to save. Statistics and Activity have none, so no bar there. */
const SAVEABLE_TABS = new Set<NavSection>(["backend", "data", "device", "ai", "advanced"]);

// Text only. The tab icons were noise: six glyphs competing with six words that
// already said the same thing, in the one strip that has to stay legible when the
// window is narrow.
const NAV: { id: NavSection; labelKey: string }[] = [
  { id: "backend",  labelKey: "opt_nav_backend" },
  { id: "data",     labelKey: "opt_nav_data" },
  { id: "device",   labelKey: "opt_nav_device" },
  { id: "ai",       labelKey: "ai_nav" },
  { id: "advanced", labelKey: "opt_nav_advanced" },
  { id: "activity", labelKey: "opt_nav_activity" },
];

/** An information box. The icon belongs to the pattern, the same way notice-warn owns
 *  its warning triangle — kept in one place so it can't go missing from one instance. */
function InfoHint({ children }: { children: React.ReactNode }) {
  return (
    <div className="config-hint">
      <Info size={14} />
      <div>{children}</div>
    </div>
  );
}

// Human-readable byte size for the transfer stat (cumulative up + down).
const formatBytes = (n: number): string => {
  if (!n || n < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
};

// When an Activity entry was written, to the second, in the reader's own locale.
const auditTime = (iso: string): string =>
  new Date(iso).toLocaleString([], {
    month: "short", day: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });

// "Brave (Chromium)" on a device row, or the engine alone where the browser gave no name.
// The name came from another program, so it is isolated from the sentence around it.
const browserText = (b: DeviceBrowser): string =>
  b.name ? t("opt_device_browser", [isolate(b.name), ENGINE_LABEL[b.engine]]) : ENGINE_LABEL[b.engine];

// Backend label stamped on a newly created BackendConfig. The user-facing card
// copy and icons live in the shared storage-providers module.

// Label and description are `datatype_<type>` and `datatype_<type>_desc`, shared with the
// setup wizard so the two screens cannot describe the same toggle differently again.
const DATA_TYPES: DataType[] = ["bookmarks", "sessions", "history", "extensions"];

// ─── App ──────────────────────────────────────────────────────────────────

export default function OptionsApp() {
  const [settings, setSettings]   = useState<SyncSettings | null>(null);
  // The popup deep-links here with #activity (log) or #device (conflicts); otherwise
  // start on the cloud tab. These ids are stable — only the translated labels change.
  const [activeNav, setActiveNav] = useState<NavSection>(() => {
    const hash = window.location.hash.replace("#", "");
    return NAV.some((n) => n.id === hash) ? (hash as NavSection) : "backend";
  });
  // And written back, so a reload lands on the tab you were reading. Only the popup's deep
  // link ever set the hash, so every other visit had none, and F5 on Activity went back to
  // Storage: exactly the refresh somebody makes while waiting for a sync to show up there.
  // replaceState rather than assigning the hash, so switching tabs does not fill up Back.
  useEffect(() => {
    if (window.location.hash !== `#${activeNav}`) history.replaceState(null, "", `#${activeNav}`);
  }, [activeNav]);
  // _locales are cached at extension load while page JS re-reads from disk: swapping the
  // unpacked source without reloading renders new keys raw. Detect it and say what to do.
  const [localeStale, setLocaleStale] = useState(false);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const tag = (catalogueLocale() ?? browser.i18n.getUILanguage() ?? "en").replace("-", "_");
      for (const folder of [tag, tag.split("_")[0], "en"]) {
        try {
          const res = await fetch(browser.runtime.getURL(`_locales/${folder}/messages.json`));
          if (!res.ok) continue;
          const disk = (await res.json()) as Record<string, unknown>;
          if (alive) setLocaleStale(Object.keys(disk).some((k) => !browser.i18n.getMessage(k)));
          return;
        } catch { /* unreadable folder: try the next */ }
      }
    })();
    return () => { alive = false; };
  }, []);
  const [saving, setSaving]       = useState(false);
  const [saveOk, setSaveOk]       = useState(false);
  const [testStatus, setTestStatus] = useState<{ ok: boolean; message: string } | null>(null);
  // Save-time problems get their OWN surface. They used to be written into
  // `testStatus`, which is rendered only in the Storage tab's Test-connection row —
  // while the passphrase field that triggers most of them lives in Advanced. So on
  // three of the four tabs Save just did nothing, with no explanation anywhere.
  const [saveError, setSaveError] = useState<string | null>(null);
  const [testing, setTesting]     = useState(false);

  // What this browser can actually sync, and why a toggle refused to move. Both live
  // next to the row they belong to — see toggleDataType and the Data Types tab.
  const [availability, setAvailability] = useState<Partial<Record<DataType, Availability>>>({});
  const [typeError, setTypeError] = useState<{ type: DataType; message: string } | null>(null);
  // Whether the bookmark picker is open (#54). Null until the user touches the switch: it
  // then follows the stored list, so a device with exclusions opens with them on show.
  const [excludeOpen, setExcludeOpen] = useState<boolean | null>(null);
  // Tab group names and colours (#11): whether this browser can be asked for `tabGroups` at
  // all, and whether it is held. Membership needs neither, so this row only adds the names.
  const [groupNames, setGroupNames] = useState<{ askable: boolean; granted: boolean }>({ askable: false, granted: false });
  const [groupNamesError, setGroupNamesError] = useState(false);

  /**
   * Read on mount, and again whenever a permission changes.
   *
   * Read once, this went stale the moment anything granted or revoked a permission from
   * OUTSIDE the page, which on Firefox is a couple of clicks away: about:addons lists every
   * optional toggle. Reported from a device that granted them all back, watched the sync
   * recover, and still had three rows insisting the permission was gone. Switching tabs did
   * not help, because the tabs are this same component; only F5 did.
   *
   * `permissions.onAdded` / `onRemoved` fire for a change made anywhere, including the
   * browser's own screen and Kesonode's own request. Gated on the events existing, so a
   * browser without them behaves exactly as it did before rather than throwing at mount.
   */
  useEffect(() => {
    const refresh = () => {
      void allDataTypeAvailability().then((next) => {
        setAvailability(next);
        // The red row a refused toggle left behind is the same staleness one level down:
        // it outlives the refusal it was about. Cleared only for a type that is now ready,
        // so an "this browser doesn't implement it" message is left where it belongs.
        setTypeError((prev) => (prev && next[prev.type]?.state === "ready" ? null : prev));
      });
      void Promise.all([tabGroupsAskable(), hasPermission({ permissions: ["tabGroups"] })])
        .then(([askable, granted]) => setGroupNames({ askable, granted: askable && granted }));
    };
    refresh();
    if (!eventPresent("permissions", "onAdded")) return;
    // `@types/chrome` declares these events without `removeListener`, which they do have.
    // Same shape of gap as the one apiPresent exists for: the type is a promise about the
    // API surface, not a description of it.
    type PermissionEvent = { addListener(cb: () => void): void; removeListener(cb: () => void): void };
    const added = browser.permissions.onAdded as unknown as PermissionEvent;
    const removed = browser.permissions.onRemoved as unknown as PermissionEvent;
    added.addListener(refresh);
    removed.addListener(refresh);
    return () => {
      added.removeListener(refresh);
      removed.removeListener(refresh);
    };
  }, []);

  // Google Drive
  const [loadError, setLoadError]             = useState<string | null>(null);
  const [gdriveUser, setGdriveUser]           = useState<{ email: string; displayName: string } | null>(null);
  const [gdriveConnecting, setGdriveConnecting] = useState(false);
  const [gdriveError, setGdriveError]         = useState<string | null>(null);

  // GitHub user info (fetched after token entry)
  const [githubUser, setGithubUser] = useState<{ login: string; name: string } | null>(null);
  const [githubChecking, setGithubChecking] = useState(false);

  // Dropbox: no token field, so the account shown here IS the setup state.
  const [dropboxUser, setDropboxUser] = useState<{ email: string; displayName: string } | null>(null);
  const [dropboxConnecting, setDropboxConnecting] = useState(false);
  const [dropboxError, setDropboxError] = useState<string | null>(null);

  // Import/Export
  const [genKey, setGenKey] = useState<string | null>(null);
  // Passphrase confirm (double-entry): a mistyped E2EE passphrase makes data
  // unrecoverable, so a *new* manually-typed passphrase must be re-entered before
  // Save. `initialPass` is what loaded from settings (an untouched passphrase needs
  // no re-confirm); a generated key is exact by construction, so it skips confirm.
  const [initialPass, setInitialPass] = useState("");
  const [passConfirm, setPassConfirm] = useState("");
  // Require an explicit confirmation before disabling E2EE (a downgrade).
  const [confirmDisableEnc, setConfirmDisableEnc] = useState(false);
  const [exportStatus, setExportStatus] = useState<"idle" | "ok" | "error">("idle");
  const [importStatus, setImportStatus] = useState<"idle" | "ok" | "error">("idle");
  const [importCount, setImportCount] = useState(0);
  const [configExportStatus, setConfigExportStatus] = useState<"idle" | "ok" | "error">("idle");
  const [configImportStatus, setConfigImportStatus] = useState<"idle" | "ok" | "error">("idle");
  // Open export panel. Credentials are opt-in and, when requested, the whole file is
  // encrypted with a password chosen here before it is ever written to disk.
  const [cfgExport, setCfgExport] = useState<{ include: boolean; password: string; confirm: string } | null>(null);
  const [cfgExportError, setCfgExportError] = useState<string | null>(null);
  const [cfgExportBusy, setCfgExportBusy] = useState(false);
  // A picked file that cannot be applied yet: an encrypted backup needs its password, and
  // a redacted one that enables E2EE needs the passphrase it deliberately left out.
  const [pendingConfig, setPendingConfig] = useState<{ doc: unknown; needs: "password" | "passphrase" } | null>(null);
  const [pendingSecret, setPendingSecret] = useState("");
  const [pendingConfigError, setPendingConfigError] = useState<string | null>(null);
  const [pendingConfigBusy, setPendingConfigBusy] = useState(false);
  const [configImportError, setConfigImportError] = useState<string | null>(null);
  // Accounts the restored configuration cannot sign in to (a redacted backup has no
  // secrets). Non-empty means syncing would fail, so it is not started.
  const [configImportMissing, setConfigImportMissing] = useState<BackendType[] | null>(null);
  // 导入带入 WebDAV 后端却尚未授权时记下缺失的主机权限，UI 上给一个"点此授权"按钮，
  // 因为自动请求可能因跨越 await 失去用户手势而失败（#导入后未授权 bug）。
  const [webdavAuthNeeded, setWebdavAuthNeeded] = useState<string | null>(null);
  const [webdavAuthError, setWebdavAuthError] = useState(false);

  // Extensions diff
  const [remoteExtensions, setRemoteExtensions] = useState<SyncExtension[] | null>(null);
  const [localExts, setLocalExts] = useState<LocalExtLike[]>([]);

  // Selected storage-provider card — seeded from the saved config (below), then
  // user-driven. null = nothing chosen yet.
  const [selectedProvider, setSelectedProvider] = useState<ProviderId | null>(null);
  const gridCols = useMediaMatch(PROVIDER_GRID_ONE_COL) ? 1 : 2;

  // The provider that is actually PERSISTED, i.e. the one the sync engine uses.
  // Kept apart from `selectedProvider` because clicking a card only *stages* a
  // switch — until Save the old provider is still the live one, so the "active"
  // badge has to follow this, not the selection. Refreshed on load and on save.
  const [savedProvider, setSavedProvider] = useState<ProviderId | null>(null);

  /**
   * The settings as last loaded or saved, so "you have edits" can be told from "you don't".
   *
   * Two fields are excluded because the extension writes them itself and the user never
   * edits them here: `onboarding_completed` is latched (and separately persisted) the first
   * time a working config appears, and `device_id` is minted on first read. Counting either
   * as an edit would leave the page permanently claiming unsaved work.
   */
  const [savedFingerprint, setSavedFingerprint] = useState<string | null>(null);

  // Per-card WebDAV credentials (and the custom URL), remembered for the session.
  // Every preset card shares the single `webdav` backend slot, so switching cards
  // must swap that slot's contents — parking the outgoing card's values here
  // instead of destroying them, so clicking away and back doesn't empty the form.
  const credStash = useRef<Partial<Record<ProviderId, { username: string; password: string; url: string }>>>({});

  // Activity tab: the audit log (newest first, capped at 200 by the logger).
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [auditOnlyErrors, setAuditOnlyErrors] = useState(false);

  // Scroll hints. The tab strip's overflow tracks the WINDOW (ResizeObserver), and the
  // active tab going semibold nudges its width, hence activeNav as the revision. The log's
  // height tracks its rows, so filtering it or clearing it has to re-measure.
  const tabbarFade = useScrollEdges<HTMLElement>("x", activeNav);
  const auditFade = useScrollEdges<HTMLDivElement>("y", audit.length + (auditOnlyErrors ? 1e6 : 0));

  // Activity tab: bookmark restore points (loaded when the tab opens).
  const [snapshots, setSnapshots] = useState<SnapshotMeta[]>([]);
  // The count came from THIS device's records because the folder could not be listed.
  // The rows are real; another device's point may simply be missing, and saying so is
  // the difference between "still there, not shown yet" and "they disappeared".
  const [snapPartial, setSnapPartial] = useState(false);
  // "Windows 10/11 · Chromium · b3f1c2d4" — the origin device, for a restore point's
  // default name and the supporting line. Empty when the shared index carried no device
  // info (older points), so the fallback stays "Bookmark restore point" alone.
  const snapDevice = (s: SnapshotMeta): string => {
    const id = s.device_id ? s.device_id.replace(/-/g, "").slice(0, 8) : "";
    if (s.device_label && id) return s.device_label.includes(id) ? s.device_label : `${s.device_label} · ${id}`;
    if (s.device_label) return s.device_label;
    return id;
  };
  const [snapBusy, setSnapBusy] = useState(false);
  const [snapMsg, setSnapMsg] = useState<string | null>(null);
  // Its OWN slot. The clear-log failure used to be written into snapMsg, which renders in
  // the Restore points card ninety lines above the button that produced it: the one place
  // nobody who just clicked Clear log is looking.
  const [auditMsg, setAuditMsg] = useState<string | null>(null);
  const [logCopied, setLogCopied] = useState(false);
  // "loading" | "ok" | an error message — so an empty list can be told apart from a
  // list we never managed to read. See the Activity effect below.
  const [snapLoad, setSnapLoad] = useState<"loading" | "ok" | string>("loading");
  // The group's bookmark baseline. Shown on Activity and changed in Settings → Device,
  // because the first-sync question is asked once and correcting it later must not mean
  // re-importing a configuration.
  const [baseline, setBaseline] = useState<BaselineInfo | null>(null);
  const [baselineLoad, setBaselineLoad] = useState<"loading" | "ok" | string>("loading");
  const [baselineBusy, setBaselineBusy] = useState(false);
  // Which action is in flight. Kept apart from `baselineConfirm` so the confirmation
  // row can stay on screen (disabled, with a spinner) while the worker publishes the
  // tree. It used to snap back to "Use this browser as baseline" next to a status line
  // that still read "Not set", which looks exactly like the click was undone.
  const [baselineAction, setBaselineAction] = useState<"set" | "clear" | null>(null);
  const [baselineMsg, setBaselineMsg] = useState<string | null>(null);
  const [baselineMsgTone, setBaselineMsgTone] = useState<"ok" | "warn" | "error">("ok");
  const [baselineConfirm, setBaselineConfirm] = useState<"set" | "clear" | null>(null);
  // Re-opening the one-time direction question from an already-synced device.
  const [directionBusy, setDirectionBusy] = useState(false);
  const [directionMsg, setDirectionMsg] = useState<string | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  // Inline rename for one restore point, and the value being typed into it.
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  // Activity tab: the blocked-deletion card. Two-step, like Restore and Delete above —
  // applying it removes bookmarks, so it does not hang off a single click.
  const [confirmApply, setConfirmApply] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);
  const [applyMsg, setApplyMsg] = useState<string | null>(null);

  // Activity tab data (fetched once on mount; see the effect below).
  const [syncState, setSyncState] = useState<SyncState | null>(null);

  // ── P0: sync receipts, doctor, cleanup, and escape-hatch exports ──
  // The receipt history is local (konode_sync_reports), newest first.
  const [reports, setReports] = useState<SyncReport[]>([]);
  const [reportsLoad, setReportsLoad] = useState<"loading" | "ok" | string>("loading");
  // Which report's Undo is armed, so the restore stays a two-step action.
  const [reportUndoConfirm, setReportUndoConfirm] = useState<string | null>(null);
  const [reportUndoBusy, setReportUndoBusy] = useState<string | null>(null);
  const [reportMsg, setReportMsg] = useState<string | null>(null);
  // Earlier cycles show five rows until asked for more; Clear is a two-step like Undo.
  const [reportsExpanded, setReportsExpanded] = useState(false);
  const [reportsClearConfirm, setReportsClearConfirm] = useState(false);

  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [doctorBusy, setDoctorBusy] = useState(false);
  const [doctorMsg, setDoctorMsg] = useState<string | null>(null);
  const [doctorCopied, setDoctorCopied] = useState(false);

  const [cleanup, setCleanup] = useState<CleanupReport | null>(null);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupDead, setCleanupDead] = useState(false);
  const [cleanupMsg, setCleanupMsg] = useState<string | null>(null);
  const [cleanupSelected, setCleanupSelected] = useState<Set<string>>(new Set());
  const [cleanupConfirm, setCleanupConfirm] = useState(false);

  const [exportBusy, setExportBusy] = useState<string | null>(null);
  const [exportMsg, setExportMsg] = useState<string | null>(null);

  // P1: device-local session snapshots, and the one expanded for per-tab restore.
  const [autosaved, setAutosaved] = useState<AutosavedSession[]>([]);
  const [autosavedLoad, setAutosavedLoad] = useState<"loading" | "ok" | string>("loading");
  const [autosaveOpen, setAutosaveOpen] = useState<string | null>(null);
  const [autosaveSelected, setAutosaveSelected] = useState<Set<string>>(new Set());
  const [autosaveBusy, setAutosaveBusy] = useState<string | null>(null);
  const [autosaveMsg, setAutosaveMsg] = useState<string | null>(null);
  const [autosaveQuery, setAutosaveQuery] = useState("");

  // When the periodic alarm next fires, or null for "no automatic sync". Read from the
  // worker rather than guessed from `last_sync + interval`: see the message's comment.
  const [nextSyncAt, setNextSyncAt] = useState<number | null>(null);
  // Automatic sync is parked until this time (rate-limit window or repeated-failure
  // pause). The alarm still reports its normal next slot, which would otherwise promise a
  // cycle that will be skipped.
  const [syncPausedUntil, setSyncPausedUntil] = useState<number | null>(null);
  // "3 minutes ago" is computed at render, so a page left open would keep saying three
  // minutes forever. This is the tick that makes it age; 30 s is the granularity the
  // phrase itself has.
  const [now, setNow] = useState(() => Date.now());
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [forgetting, setForgetting] = useState<string | null>(null);
  const [confirmForget, setConfirmForget] = useState<string | null>(null);
  // Survives the forgotten device disappearing from the list, so it can't hang off its row.
  const [forgetResult, setForgetResult] = useState<{ label: string; removed: number } | null>(null);

  const settingsFingerprint = (s: SyncSettings | null): string => {
    if (!s) return "";
    // sync_paused is the popup's pause, not something this page saves: leaving it in
    // would make the page claim unsaved changes the moment the popup is used.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { onboarding_completed, device_id, sync_paused, ...userEditable } = s;
    return JSON.stringify(userEditable);
  };

  const load = useCallback(async () => {
    // Through `request`, because the alternative is what the render below used to do with
    // a rejected round trip: `settings` stayed null and Settings showed a spinner that
    // never stopped, with nothing said. This page has been reported as "does not load"
    // twice already (#3, #5); it should not have a third way to do it silently.
    const sent = await request({ type: "GET_SETTINGS" });
    if (!sent.ok) { setLoadError(sent.error); return; }
    setLoadError(null);
    const res = sent.res;
    if (res.type === "SETTINGS") {
      setSettings(res.payload);
      setSavedFingerprint(settingsFingerprint(res.payload));
      setInitialPass(res.payload.encryption_passphrase ?? "");
      const dav = res.payload.backends.find((b) => b.type === "webdav")?.webdav;
      setSavedProvider(providerFromConfig(res.payload.active_backend, dav?.url, dav?.username));
    }
  }, []);

  // Read on mount and again after every sync, which is what writes it.
  const loadRemoteExtensions = useCallback(() => {
    void browser.storage.local.get(KEYS.REMOTE_EXTENSIONS).then((r) => {
      // Use the normalizer: the value is a device-keyed map now, not the legacy
      // single object — reading `.extensions` off the map returned nothing, so the
      // options "missing on this device" list stayed empty (the popup was correct).
      setRemoteExtensions(normalizeRemoteExtensions(r[KEYS.REMOTE_EXTENSIONS]));
    }).catch(() => { /* the peer cache is a display nicety; a read failure must not blank Settings */ });
  }, []);

  /**
   * The next scheduled pull, asked of the worker (which asks the alarm).
   *
   * A failed read keeps the previous answer instead of clearing it: "we could not ask" and
   * "automatic sync is off" are different facts, and printing the second when the first is
   * true would be a claim about the user's settings they never made.
   */
  const loadSchedule = useCallback(async () => {
    const r = await request({ type: "GET_SYNC_SCHEDULE" });
    if (r.ok && r.res.type === "SYNC_SCHEDULE") {
      setNextSyncAt(r.res.payload.next_at);
      setSyncPausedUntil(r.res.payload.paused_until);
    }
  }, []);

  useEffect(() => {
    load();
    void browser.storage.local.get(KEYS.GDRIVE_SESSION).then((r) => {
      // A stored session means we have a refresh token — show the account
      // regardless of access-token age (it renews silently).
      const s = r[KEYS.GDRIVE_SESSION];
      if (s) setGdriveUser({ email: s.email ?? "", displayName: s.displayName ?? "" });
    }).catch(() => { /* no session to show is the normal case, not an error */ });
    // Dropbox has no token field either: the stored session is the account to show. Read
    // through the oauth helper rather than the storage key, which belongs to that module.
    void loadDropboxSession().then((s) => {
      if (s) setDropboxUser({ email: s.email, displayName: s.displayName });
    }).catch(() => { /* see above */ });
    loadRemoteExtensions();
    void loadSchedule();
  }, [load, loadRemoteExtensions, loadSchedule]);

  // Keyed on the availability the permission listener already refreshes rather than on the
  // mount, because the permission can come and go while Settings is open: read once, this
  // list outlived the answer it was about.
  const extApiState = availability.extensions?.state;

  /**
   * This browser's own extension list, for the "missing on this device" comparison.
   *
   * Re-read whenever `management` arrives or leaves, because an empty `localExts` is not a
   * neutral "don't know" here: every peer extension then reads as missing on this device.
   * Revoked mid-session, the card went from a true 4 to all 13 and offered Install buttons
   * for extensions installed on this very machine (2026-09-10). Cleared on the way out for
   * the same reason, so the stale answer cannot outlive the permission either.
   *
   * `management` is optional, and a `.catch()` is not enough on its own. Chrome does not
   * hide the namespace: `chrome.management` is always there, carrying only
   * `getSelf`/`uninstallSelf` until the permission is granted. So `getAll` is not a
   * function, and the call throws SYNCHRONOUSLY, before any promise exists for `.catch()`
   * to catch. Thrown from inside an effect, that unmounts the tree, and the whole Settings
   * page renders blank. That is the default state of a fresh install: 1.2.0 made
   * `management` optional, and the wizard only asks for it if you switch extension sync
   * on. Reported twice (#5, and again with the exact "g.management.getAll is not a
   * function" stack). `state === "ready"` already means the API is there; the presence
   * check stays as the guard against acting on an availability read a revocation has just
   * overtaken.
   */
  useEffect(() => {
    if (extApiState !== "ready" || !dataTypeApiPresent("extensions")) {
      setLocalExts([]);
      return;
    }
    void browser.management.getAll()
      .then((exts) => setLocalExts(exts.map((e) => ({ id: e.id, name: e.name, homepageUrl: e.homepageUrl }))))
      .catch(() => {});
  }, [extApiState]);

  // Load Statistics data once on mount: sync state (last sync, counts, bytes), a live
  // local bookmark count, open-tab count (only if the tabs permission is granted), and
  // peer reach (distinct peer devices + how many peer sessions are available).
  useEffect(() => {
    void (async () => {
      const st = await request({ type: "GET_STATE" });
      if (st.ok && st.res.type === "STATE") setSyncState(st.res.payload);

      try {
        const r = await browser.storage.local.get(KEYS.AUDIT_LOG);
        setAudit((r[KEYS.AUDIT_LOG] as AuditEntry[]) ?? []);
      } catch { /* ignore */ }


    })();
  }, []);

  // Seed the selected provider card once settings arrive: derive it from the saved
  // backend + WebDAV URL. Runs once (guarded on the null sentinel) so it never fights
  // the user's own selection.
  useEffect(() => {
    if (selectedProvider !== null || !settings) return;
    const dav = settings.backends.find((b) => b.type === "webdav")?.webdav;
    setSelectedProvider(providerFromConfig(settings.active_backend, dav?.url, dav?.username));
  }, [settings, selectedProvider]);

  // Devices come from the backend too, so they wait for the tab as well. Reused by the
  // forget action to refresh the list in place.
  const loadDevices = useCallback(async () => {
    setDevicesError(null);
    const r = await request({ type: "LIST_DEVICES" });
    if (!r.ok) { setDevicesError(r.error); setDevices([]); return; }
    // "No devices" must never stand in for "the list failed to load", the same rule the
    // restore points learned the hard way. request() already folds an ERROR reply into
    // ok:false, so the only surprise left is a reply of the wrong shape.
    if (r.res.type === "DEVICES") setDevices(r.res.payload);
    else { setDevicesError(t("opt_devices_bad_reply")); setDevices([]); }
  }, []);

  useEffect(() => {
    if (activeNav !== "device") return;
    void loadDevices();
  }, [activeNav, loadDevices]);

  // The outcome has to be SAID. The row simply vanished, and then a device that is still
  // running reappeared a minute later on its own — which reads either as "the forget didn't
  // work" or as "something put it back". Both are wrong, and neither is the user's fault:
  // an action that deletes files from your storage owes you an account of itself.
  const forgetDevice = async (id: string, label: string) => {
    setForgetting(id);
    setConfirmForget(null);
    setForgetResult(null);
    const r = await request({ type: "FORGET_DEVICE", payload: { device_id: id } });
    if (r.ok && r.res.type === "DEVICE_FORGOTTEN") {
      setForgetResult({ label, removed: r.res.payload.removed });
    } else if (!r.ok) {
      setDevicesError(r.error);
    }
    await loadDevices();
    setForgetting(null);
  };

  // Load restore points when the Activity tab opens (LIST_SNAPSHOTS hits the backend,
  // so don't fetch it until the user actually looks). `quiet` is a refresh of a list that
  // is already on screen, which keeps it there instead of blinking to "loading" each cycle.
  const loadSnapshots = useCallback(async (quiet = false) => {
    if (!quiet) setSnapLoad("loading");
    // "No restore points yet" must never stand in for "the list failed to load" — on a
    // recovery screen that is the worst possible lie. The ERROR response used to be
    // dropped and the rejection was unhandled, so both read as "you have no backups".
    const r = await request({ type: "LIST_SNAPSHOTS" });
    if (!r.ok) { setSnapLoad(r.error); return; }
    if (r.res.type === "SNAPSHOTS") {
      setSnapshots(r.res.payload);
      setSnapPartial(r.res.partial === true);
    }
    setSnapLoad("ok");
  }, []);

  useEffect(() => {
    if (activeNav !== "activity") return;
    void loadSnapshots();
  }, [activeNav, loadSnapshots]);

  // The shared marker, so Activity can say which browser the group is aligned to and
  // Settings → Device can change it. Its own read state: "we could not ask" must not be
  // printed as "no baseline is set", the same rule the device and restore-point lists follow.
  const loadBaseline = useCallback(async () => {
    const r = await request({ type: "GET_BASELINE" });
    if (!r.ok) { setBaselineLoad(r.error); return; }
    if (r.res.type === "BASELINE") { setBaseline(r.res.payload); setBaselineLoad("ok"); }
    else setBaselineLoad(t("opt_devices_bad_reply"));
  }, []);

  useEffect(() => {
    if (activeNav !== "activity" && activeNav !== "device") return;
    void loadBaseline();
  }, [activeNav, loadBaseline]);

  const loadReports = useCallback(async (quiet = false) => {
    if (!quiet) setReportsLoad("loading");
    const r = await request({ type: "GET_SYNC_REPORTS" });
    if (!r.ok) { setReportsLoad(r.error); return; }
    if (r.res.type === "SYNC_REPORTS") setReports(r.res.payload);
    setReportsLoad("ok");
  }, []);

  useEffect(() => {
    if (activeNav !== "activity") return;
    void loadReports();
  }, [activeNav, loadReports]);

  const loadAutosaved = useCallback(async () => {
    const r = await request({ type: "LIST_AUTOSAVED_SESSIONS" });
    if (!r.ok) { setAutosavedLoad(r.error); return; }
    if (r.res.type === "AUTOSAVED_SESSIONS") setAutosaved(r.res.payload);
    setAutosavedLoad("ok");
  }, []);

  useEffect(() => {
    if (activeNav !== "data") return;
    void loadAutosaved();
  }, [activeNav, loadAutosaved]);

  /**
   * The status bar's two moving parts: when the next pull is due, and how long ago the last
   * one was. Asked on the way onto the tab, and kept honest by a tick — the relative phrase
   * is computed at render, so without one a page left open says "3 minutes ago" all morning.
   * Only while Activity is on screen: a Settings tab behind another window has no reason to
   * re-render every 30 seconds.
   */
  useEffect(() => {
    if (activeNav !== "activity") return;
    void loadSchedule();
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [activeNav, loadSchedule]);

  /**
   * Settings follows the sync while it is open, the way the popup does.
   *
   * Everything on Activity was read once: the stats and the Blocked deletion card on mount,
   * the device list and the restore points when the tab opened. So with Settings open, a
   * deletion blocked on the next cycle rang the popup's banner and left this page saying
   * "No restore points yet", under a device list still quoting the peer's upload from before
   * it. Only F5 caught up, and F5 also threw you back to Storage (see the hash above).
   *
   * The state comes with every STATE_UPDATE the worker already broadcasts, and the log is
   * followed in storage as each line is written, so both cost nothing. Devices and restore
   * points live on the backend, a listing plus a read per device, so they are re-read when a
   * sync FINISHES, which is what changes them, and only while Activity is on screen: a
   * Settings tab left open in the background would otherwise spend requests every minute,
   * and a free Nutstore account counts every one.
   */
  useEffect(() => {
    const handler = (msg: { type: string; payload: SyncState }) => {
      if (msg.type === STATE_UPDATE) setSyncState(msg.payload);
    };
    browser.runtime.onMessage.addListener(handler);
    return () => browser.runtime.onMessage.removeListener(handler);
  }, []);

  useEffect(() => {
    if (!eventPresent("storage", "onChanged")) return;
    const handler = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== "local" || !changes[KEYS.AUDIT_LOG]) return;
      setAudit((changes[KEYS.AUDIT_LOG].newValue as AuditEntry[] | undefined) ?? []);
    };
    browser.storage.onChanged.addListener(handler);
    return () => browser.storage.onChanged.removeListener(handler);
  }, []);

  const lastStatus = useRef<SyncState["status"] | null>(null);
  // A sync that finished while a live settings tab was hidden owed a re-read on the way back.
  // Skipping the read while hidden is what keeps a background tab from spending requests; not
  // making it up afterwards is what left the device list quoting a peer's old upload time,
  // with the page in plain view, until the next sync or a reload. Seen with Settings behind
  // another browser's window during the 1.4.0 pass.
  const missedWhileHidden = useRef(false);
  useEffect(() => {
    const status = syncState?.status ?? null;
    const finished = lastStatus.current === "syncing" && status !== "syncing";
    lastStatus.current = status;
    if (!finished) return;
    loadRemoteExtensions();
    // The cycle that just ended both wrote `last_sync` and advanced the alarm, so the bar's
    // two answers are stale from this moment — cheap to re-ask, and false if we don't.
    setNow(Date.now());
    void loadSchedule();
    if (activeNav === "data") void loadAutosaved();
    if (activeNav !== "activity" && activeNav !== "device") return;
    if (document.visibilityState !== "visible") { missedWhileHidden.current = true; return; }
    if (activeNav === "device") void loadDevices();
    if (activeNav === "activity") {
      void loadSnapshots(true);
      void loadReports(true);
    }
    // The marker can change on another browser, and adoption happens during the cycle
    // that just finished, so both tabs' answer may be stale from this moment.
    void loadBaseline();
  }, [syncState?.status, activeNav, loadDevices, loadSnapshots, loadReports, loadAutosaved, loadRemoteExtensions, loadSchedule, loadBaseline]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible" || !missedWhileHidden.current) return;
      if (activeNav !== "activity" && activeNav !== "device") return; // opening the tab reads anyway
      missedWhileHidden.current = false;
      if (activeNav === "device") void loadDevices();
      if (activeNav === "activity") void loadSnapshots(true);
      void loadBaseline();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [activeNav, loadDevices, loadSnapshots, loadBaseline]);

  // Latch onboarding_completed the first time a working config is seen (backend
  // configured + a data type on), so the setup card doesn't reappear when the user
  // later clicks around the provider cards. Persist it so it survives reloads.
  useEffect(() => {
    if (!settings || settings.onboarding_completed) return;
    const ab = settings.active_backend;
    const w = settings.backends.find((b) => b.type === "webdav")?.webdav;
    const g = settings.backends.find((b) => b.type === "github")?.github;
    const gt = settings.backends.find((b) => b.type === "gitea")?.gitea;
    const dx = settings.backends.find((b) => b.type === "dropbox")?.dropbox;
    const s3 = settings.backends.find((b) => b.type === "s3")?.s3;
    const configured =
      ab === "gdrive" ? !!gdriveUser
      : ab === "webdav" ? !!(w?.url && w?.username && w?.password)
      : ab === "github" ? !!(g?.token && g?.repo)
      : ab === "gitea" ? !!(gt?.url && gt?.token && gt?.repo)
      // Dropbox has nothing to fill in: a stored account id means the sign-in happened.
      : ab === "dropbox" ? !!dx?.account
      // No endpoint is not a missing field: empty means Amazon S3 in `region`.
      : ab === "s3" ? !!(s3?.bucket && s3?.accessKeyId && s3?.secretAccessKey)
      : false;
    if (configured && settings.enabled_types.length > 0) {
      update({ onboarding_completed: true });
      void sendMessage({ type: "SAVE_SETTINGS", payload: { onboarding_completed: true } });
    }
  }, [settings, gdriveUser]);

  /** A false positive here is harmless (Save stays clickable); a false negative would not
   *  be, which is why nothing is ever disabled on the strength of it. */
  const dirty = savedFingerprint !== null && settings !== null
    && settingsFingerprint(settings) !== savedFingerprint;

  const update = (partial: Partial<SyncSettings>) =>
    setSettings((p) => p ? { ...p, ...partial } : p);

  const updateBackend = (type: BackendType, partial: Partial<BackendConfig>) => {
    if (!settings) return;
    const backends = [...settings.backends];
    const idx = backends.findIndex((b) => b.type === type);
    if (idx >= 0) backends[idx] = { ...backends[idx], ...partial };
    else backends.push({ type, label: BACKEND_LABEL[type], enabled: true, ...partial });
    update({ backends });
  };

  const getBackend = (type: BackendType) => settings?.backends.find((b) => b.type === type);

  // Pick a storage-provider card → set the active backend, and for WebDAV presets
  // fill in the server URL (fixed endpoint, default region, or clear it so the user
  // types a host/URL). Nothing about the sync format changes.
  const pickProvider = (id: ProviderId) => {
    if (selectedProvider === id) return; // already on this card — nothing to swap
    const prev = selectedProvider;
    setSelectedProvider(id);

    // Park the outgoing card's WebDAV values before anything below overwrites the
    // shared slot, so switching back restores them instead of showing empty fields.
    const w = getBackend("webdav")?.webdav;
    if (prev && providerById(prev).backend === "webdav") {
      credStash.current[prev] = {
        username: w?.username ?? "",
        password: w?.password ?? "",
        url: w?.url ?? "",
      };
    }

    const p = providerById(id);
    if (p.backend !== "webdav") {
      // The config row, not just the name. Picking a WebDAV card creates it as a side
      // effect of filling in the fields below; Drive has no fields to fill, so nothing
      // created one and `active_backend: "gdrive"` pointed at a row that did not exist.
      // The card then showed ACTIVE and signed in while every sync answered "no backend
      // configured". `updateBackend` leaves an existing row alone.
      updateBackend(p.backend, {});
      update({ active_backend: p.backend });
      return;
    }

    // Restore this card's own values (empty on a first visit) — never the other
    // card's account, which is a different login.
    const kept = credStash.current[id] ?? { username: "", password: "", url: "" };
    const url = webdavUrlForCard(id, kept.url);
    updateBackend("webdav", { webdav: { ...w, url, username: kept.username, password: kept.password } as any });
    update({ active_backend: "webdav" });
  };

  // "Syncing to <url>." with the URL as its own monospace element. `tParts` splits the
  // translated sentence at its placeholder, so a language that puts the address first or
  // last still reads correctly — two half-sentence keys would have assumed otherwise.
  const syncingTo = (url: string) => {
    const [before, after] = tParts("provider_syncing_to");
    return <>{before}<code>{url}</code>{after}</>;
  };

  // Same shape as syncingTo(): one placeholder rendered as <code>, so the scope name stays
  // a literal and the sentence around it stays the translator's to arrange.
  const scopeHint = () => {
    const [before, after] = tParts("opt_gdrive_scope_hint");
    return <>{before}<code>drive.file</code>{after}</>;
  };

  /** Where Dropbox will put the files — the App folder nothing else can be reached from.
   *  Split around its placeholder for the same reason as `scopeHint()`. */
  const dropboxFolderHint = () => {
    const [before, after] = tParts("opt_dropbox_folder_hint");
    return <>{before}<code>{DROPBOX_FOLDER}</code>{after}</>;
  };

  // The word carrying the warning is emphasised, so it is its own key dropped into the
  // sentence through tParts — same reason as syncingTo(): word order stays translatable.
  const boldUnencrypted = (key: string) => {
    const [before, after] = tParts(key);
    return <>{before}<b>{t("opt_unencrypted")}</b>{after}</>;
  };

  // Two links inside one clause, so the pair is the placeholder and opt_or joins them.
  // Splitting the sentence instead would have hard-coded English word order around them.
  const passwordManagers = () => {
    const [before, after] = tParts("opt_no_password_use");
    return (
      <>
        {before}
        <a href="https://bitwarden.com" target="_blank" rel="noreferrer">Bitwarden</a>
        {` ${t("opt_or")} `}
        <a href="https://proton.me/pass" target="_blank" rel="noreferrer">Proton Pass</a>
        {after}
      </>
    );
  };

  // Shared WebDAV username + password fields (used by every WebDAV preset card).
  const webdavCreds = () => {
    const w = getBackend("webdav")?.webdav;
    return (
      <div className="field-row-2">
        <div className="field-group" style={{ flex: 1 }}>
          <label className="field-label">{t("opt_webdav_user_label")}</label>
          <input
            className="field-input mono"
            value={w?.username ?? ""}
            onChange={(e) => updateBackend("webdav", { webdav: { ...w, username: e.target.value } as any })}
            placeholder={t("opt_webdav_user_placeholder")}
            autoComplete="off"
          />
        </div>
        <div className="field-group" style={{ flex: 1 }}>
          <label className="field-label">{t("opt_webdav_pass_label")}</label>
          <SecretField
            value={w?.password ?? ""}
            placeholder="••••••••"
            sensitive
            onChange={(v) => updateBackend("webdav", { webdav: { ...w, password: v } as any })}
          />
        </div>
      </div>
    );
  };

  // The whole log, word for word, whatever the errors-only switch shows: a bug report needs
  // the context around a failure as much as the failure. See auditLogText.
  const copyAudit = async () => {
    setAuditMsg(null);
    try {
      const text = auditLogText(audit, { version: browser.runtime.getManifest().version, browser: navigator.userAgent });
      await navigator.clipboard.writeText(text);
      setLogCopied(true);
      setTimeout(() => setLogCopied(false), 1500);
    } catch {
      setAuditMsg(t("opt_log_copy_failed"));
    }
  };

  const clearAudit = async () => {
    setAuditMsg(null);
    const sent = await request({ type: "CLEAR_AUDIT_LOG" });
    // Only claim the log is empty if it actually was cleared. Emptying the list on a
    // failed round trip tells the user their history is gone when it is still there.
    if (sent.ok) setAudit([]);
    else setAuditMsg(sent.error);
  };

  const clearReports = async () => {
    setReportsClearConfirm(false);
    const sent = await request({ type: "CLEAR_SYNC_REPORTS" });
    if (!sent.ok) { setReportsLoad(sent.error); return; }
    setReports([]);
    setReportsExpanded(false);
    // The head card reads state.sync_report first; re-read so the cleared receipt
    // does not stay on screen until the next sync.
    const after = await request({ type: "GET_STATE" });
    if (after.ok && after.res.type === "STATE") setSyncState(after.res.payload);
  };

  const createSnapshot = async (pinned = false) => {
    setSnapBusy(true); setSnapMsg(null);
    try {
      const sent = await request({ type: "CREATE_SNAPSHOT", payload: { pinned } });
      if (!sent.ok) setSnapMsg(sent.error);
      else if (sent.res.type === "SNAPSHOTS") { setSnapshots(sent.res.payload); setSnapPartial(sent.res.partial === true); setSnapMsg(t("opt_snap_saved")); }
    } finally {
      setSnapBusy(false);
    }
  };

  const renameSnapshot = async (name: string) => {
    setSnapBusy(true); setSnapMsg(null);
    try {
      const sent = await request({ type: "RENAME_SNAPSHOT", payload: { name, label: renameValue } });
      if (!sent.ok) setSnapMsg(sent.error);
      else if (sent.res.type === "SNAPSHOTS") { setSnapshots(sent.res.payload); setSnapPartial(sent.res.partial === true); setRenaming(null); }
    } finally {
      setSnapBusy(false);
    }
  };

  const pinSnapshot = async (name: string, pinned: boolean) => {
    setSnapBusy(true); setSnapMsg(null);
    try {
      const sent = await request({ type: "PIN_SNAPSHOT", payload: { name, pinned } });
      if (!sent.ok) setSnapMsg(sent.error);
      else if (sent.res.type === "SNAPSHOTS") { setSnapshots(sent.res.payload); setSnapPartial(sent.res.partial === true); }
    } finally {
      setSnapBusy(false);
    }
  };

  const restoreSnapshot = async (name: string) => {
    setSnapBusy(true); setSnapMsg(null); setConfirmRestore(null);
    try {
      const sent = await request({ type: "RESTORE_SNAPSHOT", payload: { name } });
      if (!sent.ok) setSnapMsg(sent.error);
      else if (sent.res.type === "SNAPSHOT_RESTORED") setSnapMsg(plural("opt_snap_restored", sent.res.payload.restored));
    } finally {
      setSnapBusy(false);
    }
  };

  /** Undo on a receipt's own row. Restoring replaces the local tree, so it is two steps. */
  const undoReceipt = async (name: string) => {
    if (reportUndoConfirm !== name) {
      setReportUndoConfirm(name);
      return;
    }
    setReportUndoConfirm(null);
    setReportUndoBusy(name);
    setReportMsg(null);
    try {
      const sent = await request({ type: "RESTORE_SNAPSHOT", payload: { name } });
      if (!sent.ok) setReportMsg(sent.error);
      else if (sent.res.type === "SNAPSHOT_RESTORED") {
        setReportMsg(plural("opt_snap_restored", sent.res.payload.restored));
        void loadSnapshots(true);
      }
    } finally {
      setReportUndoBusy(null);
    }
  };

  const runDoctor = async () => {
    setDoctorBusy(true); setDoctorMsg(null);
    try {
      const r = await request({ type: "RUN_DOCTOR" });
      if (!r.ok) setDoctorMsg(r.error);
      else if (r.res.type === "DOCTOR") setDoctor(r.res.payload);
    } finally {
      setDoctorBusy(false);
    }
  };

  const copyDoctor = async () => {
    if (!doctor) return;
    setDoctorMsg(null);
    try {
      await navigator.clipboard.writeText(doctor.text);
      setDoctorCopied(true);
      setTimeout(() => setDoctorCopied(false), 1500);
    } catch {
      setDoctorMsg(t("opt_log_copy_failed"));
    }
  };

  const scanCleanup = async (deadLinks: boolean) => {
    // Checking a link means fetching it, and a cross-origin fetch from the worker needs a
    // host permission. `permissions.request()` must be the FIRST await in this click's
    // task (see ensurePermission), so it goes before any state update or message.
    const outcome = deadLinks
      ? await ensurePermission({ origins: ["https://*/*", "http://*/*"] })
      : "granted";
    const checkDead = deadLinks && outcome === "granted";
    setCleanupBusy(true); setCleanupMsg(null); setCleanupConfirm(false);
    try {
      const r = await request({ type: "CLEANUP_SCAN", payload: { dead_links: checkDead } });
      if (!r.ok) { setCleanupMsg(r.error); return; }
      if (r.res.type !== "CLEANUP_REPORT") return;
      setCleanup(r.res.payload);
      // Keep one copy per URL, oldest first, and leave the extra copies unchecked until
      // the user confirms — a cleanup must never be a one-click deletion.
      setCleanupSelected(new Set());
      if (deadLinks && !checkDead) setCleanupMsg(t("opt_cleanup_host_needed"));
    } finally {
      setCleanupBusy(false);
    }
  };

  const toggleCleanup = (id: string) => {
    setCleanupSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setCleanupConfirm(false);
  };

  const applyCleanup = async () => {
    if (!cleanupSelected.size) return;
    if (!cleanupConfirm) {
      setCleanupConfirm(true);
      return;
    }
    setCleanupConfirm(false);
    setCleanupBusy(true);
    setCleanupMsg(null);
    const ids = new Set(cleanupSelected);
    // Even a hand-ticked full group must keep one copy: removing every copy is a deletion,
    // not a dedup, and it syncs a tombstone to every peer.
    if (cleanup) {
      for (const group of cleanup.duplicates) {
        if (group.items.length > 1 && group.items.every((i) => ids.has(i.id))) {
          const plan = new Set(duplicateRemovalPlan([group]));
          const kept = group.items.find((i) => !plan.has(i.id));
          if (kept) ids.delete(kept.id);
        }
      }
    }
    try {
      const r = await request({ type: "CLEANUP_APPLY", payload: { ids: [...ids] } });
      if (!r.ok) { setCleanupMsg(r.error); return; }
      if (r.res.type === "CLEANUP_APPLIED") {
        const removed = r.res.payload.removed;
        setCleanupMsg(plural("opt_cleanup_removed", removed));
        setCleanupSelected(new Set());
        // Prune what was removed rather than re-scanning: the dead-link check is opt-in
        // and a re-scan would either repeat its network requests or quietly drop its list.
        setCleanup((prev) => prev ? {
          ...prev,
          scanned: Math.max(0, prev.scanned - removed),
          duplicates: prev.duplicates
            .map((g) => ({ ...g, items: g.items.filter((i) => !ids.has(i.id)) }))
            .filter((g) => g.items.length > 1),
          dead: prev.dead.filter((d) => !ids.has(d.id)),
        } : prev);
      }
    } finally {
      setCleanupBusy(false);
    }
  };

  const exportBookmarks = async (format: "netscape" | "raindrop" | "view", upload = false) => {
    // The published page is plaintext by design: a phone without the extension cannot
    // decrypt anything. With E2EE on, that is a surprise worth stopping for.
    if (upload && settings?.encryption_enabled
        && !window.confirm(t("opt_bm_export_view_upload_confirm"))) {
      return;
    }
    const key = upload ? `${format}-upload` : format;
    setExportBusy(key);
    setExportMsg(null);
    try {
      const r = await request({ type: "EXPORT_BOOKMARKS", payload: { format, ...(upload ? { upload: true } : {}) } });
      if (!r.ok) { setExportMsg(r.error); return; }
      if (r.res.type !== "EXPORT_FILE") return;
      const { filename, mime, content, uploaded } = r.res.payload;
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setExportMsg(uploaded ? t("opt_export_uploaded") : t("opt_exported"));
    } finally {
      setExportBusy(null);
    }
  };

  const removePublishedView = async () => {
    if (!window.confirm(t("opt_bm_export_view_remove_confirm"))) return;
    setExportBusy("view-remove");
    setExportMsg(null);
    try {
      const r = await request({ type: "REMOVE_VIEW_FILE" });
      setExportMsg(r.ok ? t("opt_export_view_removed") : r.error);
    } finally {
      setExportBusy(null);
    }
  };

  const restoreAutosave = async (session: AutosavedSession, only?: string[]) => {
    const urls = only ?? session.tabs.map((tab) => tab.url);
    if (!urls.length) return;
    setAutosaveBusy(session.id);
    setAutosaveMsg(null);
    try {
      const r = await request({ type: "RESTORE_SESSION_TABS", payload: { urls } });
      if (!r.ok) setAutosaveMsg(r.error);
      else setAutosaveMsg(plural("opt_autosave_opened", urls.length));
    } finally {
      setAutosaveBusy(null);
    }
  };

  // Designating this browser as the bookmark baseline. The worker saves a restore point,
  // removes the peers' bookmark files and publishes the marker before answering, so the
  // spinner covers the whole operation and the status row updates from its reply.
  const setBaselineHere = async () => {
    setBaselineBusy(true); setBaselineMsg(null); setBaselineAction("set");
    try {
      const r = await request({ type: "SET_BASELINE" });
      if (!r.ok) { setBaselineMsg(r.error); setBaselineMsgTone("error"); }
      else if (r.res.type === "BASELINE") {
        setBaseline(r.res.payload);
        setBaselineLoad("ok");
        setBaselineMsg(t("opt_baseline_set_done"));
        setBaselineMsgTone("ok");
      } else { setBaselineMsg(t("opt_devices_bad_reply")); setBaselineMsgTone("error"); }
    } finally {
      setBaselineBusy(false);
      setBaselineAction(null);
      setBaselineConfirm(null);
    }
  };

  const clearBaselineHere = async () => {
    setBaselineBusy(true); setBaselineMsg(null); setBaselineAction("clear");
    try {
      const r = await request({ type: "CLEAR_BASELINE" });
      if (!r.ok) { setBaselineMsg(r.error); setBaselineMsgTone("error"); }
      else if (r.res.type === "BASELINE") {
        setBaseline(r.res.payload);
        setBaselineLoad("ok");
        setBaselineMsg(t("opt_baseline_cleared"));
        setBaselineMsgTone("ok");
      } else { setBaselineMsg(t("opt_devices_bad_reply")); setBaselineMsgTone("error"); }
    } finally {
      setBaselineBusy(false);
      setBaselineAction(null);
      setBaselineConfirm(null);
    }
  };

  // Re-ask which side wins. The worker only sets the pending state — no bookmarks are
  // touched until the user answers in onboarding — so the only thing this click can do
  // wrong is fail to open that screen. Say so in place rather than opening a page that
  // would land on "manage" with no question to answer.
  const reaskDirection = async () => {
    setDirectionBusy(true); setDirectionMsg(null);
    try {
      const r = await request({ type: "ASK_SYNC_DIRECTION" });
      if (!r.ok) { setDirectionMsg(r.error); return; }
      await browser.tabs.create({ url: browser.runtime.getURL("onboarding.html") });
    } catch (err) {
      setDirectionMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDirectionBusy(false);
    }
  };

  // "Yes, apply the deletion the guard blocked." The service worker arms a one-shot
  // approval and syncs bookmarks straight away, so the result is visible here rather
  // than a minute later. Re-reads state afterwards: a successful apply clears the
  // recovery notice, which is what makes this card go away.
  const applyBlockedDeletion = async () => {
    setApplyBusy(true); setApplyMsg(null); setConfirmApply(false);
    // Through `request`, and inside a finally, because this button removes bookmarks and
    // sits on the recovery screen. A rejected round trip (a cold worker, a handler that
    // threw before answering) used to leave the spinner turning with nothing said, on the
    // one screen where a user is already worried about their data.
    try {
      const sent = await request({
        type: "APPROVE_BULK_DELETE",
        payload: { blocked: syncState?.recovery_notice?.blocked ?? 0 },
      });
      if (!sent.ok) setApplyMsg(sent.error);
      // Re-read either way: the sync may have applied the deletion and cleared the notice
      // even where the answer did not reach us.
      const after = await request({ type: "GET_STATE" });
      if (after.ok && after.res.type === "STATE") setSyncState(after.res.payload);
      try {
        const r = await browser.storage.local.get(KEYS.AUDIT_LOG);
        setAudit((r[KEYS.AUDIT_LOG] as AuditEntry[]) ?? []);
      } catch { /* the log is a nicety here, not the point of the action */ }
    } finally {
      setApplyBusy(false);
    }
  };

  const deleteSnapshot = async (name: string) => {
    setSnapBusy(true); setSnapMsg(null); setConfirmDelete(null);
    try {
      const sent = await request({ type: "DELETE_SNAPSHOT", payload: { name } });
      if (!sent.ok) setSnapMsg(sent.error);
      else if (sent.res.type === "SNAPSHOTS") { setSnapshots(sent.res.payload); setSnapPartial(sent.res.partial === true); setSnapMsg(t("opt_snap_deleted")); }
    } finally {
      setSnapBusy(false);
    }
  };

  /** A plain `http://` address that isn't this computer. WebDAV, Gitea and S3 all refuse
   *  one — credentials or signed requests would travel in the clear — and each says so in
   *  its own sentence rather than one shared "insecure URL". */
  const plainHttp = isRefusedHttpUrl;

  // http:// warning shown under any WebDAV card whose URL would send the password in the clear.
  const webdavHttpWarn = () => {
    const u = getBackend("webdav")?.webdav?.url ?? "";
    if (!plainHttp(u)) return null;
    // Two sentences, each split around its own scheme, rather than one string with two
    // inline elements: tParts carries a single placeholder, and the schemes are literals
    // that never translate, so they stay <code> and word order stays the translator's.
    const [warnBefore, warnAfter] = tParts("opt_webdav_http_warn");
    const [useBefore, useAfter] = tParts("opt_webdav_http_use");
    return (
      <div className="error-row">
        <AlertTriangle size={12} /> {warnBefore}<code>http://</code>{warnAfter} {useBefore}<code>https://</code>{useAfter}
      </div>
    );
  };

  // #2 double-entry: require a confirm only for a *new*, manually-typed passphrase —
  // not an untouched saved one, and not a generated key (exact by construction).
  const currentPass = settings?.encryption_passphrase ?? "";
  const needsPassConfirm =
    !!settings?.encryption_enabled && currentPass.length > 0 && currentPass !== initialPass && currentPass !== genKey;
  const passMismatch = needsPassConfirm && passConfirm !== currentPass;
  // Strength floor for a NEW manually-typed passphrase only (a generated key is
  // long by construction; an already-saved shorter one must keep working).
  const passTooShort = needsPassConfirm && currentPass.length < MIN_PASSPHRASE_LENGTH;

  // WebDAV hits an arbitrary user host that isn't in host_permissions, so we
  // request it at runtime (optional_host_permissions). Must run inside a user
  // gesture, so call it first — before any await — in the click handlers below.
  //
  // A plain http:// address is refused here, before the prompt. The manifest asks for http
  // only on localhost, so the request could never succeed, and the user was told the
  // permission was not granted, which reads as a problem with their server account. The
  // check is synchronous, so the click's gesture still reaches the request.
  const requestWebdavHostPermission = async (): Promise<PermissionOutcome | "bad-url" | "insecure"> => {
    const url = getBackend("webdav")?.webdav?.url;
    if (!url) return "bad-url";
    if (isRefusedHttpUrl(url)) return "insecure";
    try {
      const origin = new URL(url).origin + "/*";
      return await ensurePermission({ origins: [origin] });
    } catch {
      return "bad-url";
    }
  };

  /** What to say when the WebDAV host permission didn't come through.
   *
   *  "Permission was not granted" was the only answer this had, and on Firefox for
   *  Android it was actively misleading: there is no prompt to decline there, so the
   *  user is told they refused something they were never asked. */
  const webdavPermissionError = (outcome: PermissionOutcome | "bad-url" | "insecure"): string =>
    outcome === "insecure"
      ? t("webdav_err_http")
      : outcome === "cannot-prompt"
        ? t("opt_err_perms_no_prompt")
        : outcome === "bad-url"
          ? t("opt_err_perms_bad_url")
          : t("opt_err_perms_denied");

  // Gitea / Forgejo: the instance is a host of the user's own, like a WebDAV server, so the
  // same rules hold: http is refused before the prompt, and the request is the first thing
  // awaited, so it keeps the click's gesture (`forgeBaseUrl` is synchronous).
  const requestGiteaHostPermission = async (): Promise<PermissionOutcome | "bad-url" | "insecure"> => {
    const base = forgeBaseUrl(getBackend("gitea")?.gitea?.url);
    if (!base) return "bad-url";
    if (!isSecureBackendUrl(base)) return "insecure";
    return await ensurePermission({ origins: [new URL(base).origin + "/*"] });
  };

  const giteaPermissionError = (outcome: PermissionOutcome | "bad-url" | "insecure"): string =>
    outcome === "insecure"
      ? t("gitea_err_http")
      : outcome === "cannot-prompt"
        ? t("gitea_err_perms_no_prompt")
        : outcome === "bad-url"
          ? t("gitea_err_bad_url")
          : t("gitea_err_perms");

  // S3: the bucket's origin, which under virtual-hosted addressing has the bucket in the
  // host. The same rules as Gitea: http refused before the prompt, and the request is the
  // first thing awaited (`s3Target` is synchronous), so it keeps the click's gesture.
  const requestS3HostPermission = async (): Promise<PermissionOutcome | "bad-url" | "insecure"> => {
    const c = getBackend("s3")?.s3;
    if (isRefusedHttpUrl(c?.endpoint)) return "insecure";
    const target = s3Target(c);
    if (!target) return "bad-url";
    if (!isSecureBackendUrl(target.origin)) return "insecure";
    return await ensurePermission({ origins: [target.origin + "/*"] });
  };

  const s3PermissionError = (outcome: PermissionOutcome | "bad-url" | "insecure"): string =>
    outcome === "insecure"
      ? t("s3_err_http")
      : outcome === "cannot-prompt"
        ? t("s3_err_perms_no_prompt")
        : outcome === "bad-url"
          ? t("s3_err_bad_settings")
          : t("s3_err_perms");

  /**
   * Resume automatic sync from this page (#89).
   *
   * The popup is where a device is usually paused, but someone who opens Settings to find
   * out why nothing is syncing must be able to undo it here — and this page is also what a
   * user sees when the pause was left on by a previous session. Written straight away
   * rather than staged, because it is a state toggle rather than a form field: the whole
   * point is that it takes effect when it is pressed.
   */
  const resumeSync = async () => {
    const r = await request({ type: "SAVE_SETTINGS", payload: { sync_paused: false } });
    if (!r.ok) { setSaveError(r.error); return; }
    update({ sync_paused: false });
    void loadSchedule();
  };

  const save = async () => {
    if (!settings) return;
    setSaveError(null);
    // The baseline card is a direct action, not a field in this form. "Set the baseline,
    // then Save changes, then reload" is exactly what a user does — and Save does not
    // apply it, so the reload showed "Not set" with nothing anywhere to say why. Said
    // before any validation: the confirmation is still open whatever this save answers.
    if (baselineConfirm && !baselineBusy) {
      setBaselineMsg(t("opt_baseline_save_pending"));
      setBaselineMsgTone("warn");
      document.getElementById("baseline-card")?.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    if (passTooShort) {
      setSaveError(t("opt_err_pass_too_short", String(MIN_PASSPHRASE_LENGTH)));
      return;
    }
    if (passMismatch) {
      setSaveError(t("opt_err_pass_mismatch"));
      return;
    }
    // Whatever the active backend needs, before anything is written: a WebDAV host, a
    // Gitea instance, an S3 bucket origin, or Dropbox's two API hosts. Drive and GitHub
    // answer nothing here — they are in `host_permissions`, granted at install.
    if (settings.active_backend === "webdav") {
      const outcome = await requestWebdavHostPermission();
      if (outcome !== "granted") {
        setSaveError(webdavPermissionError(outcome));
        return;
      }
    }
    if (settings.active_backend === "gitea") {
      const outcome = await requestGiteaHostPermission();
      if (outcome !== "granted") {
        setSaveError(giteaPermissionError(outcome));
        return;
      }
    }
    if (settings.active_backend === "s3") {
      const outcome = await requestS3HostPermission();
      if (outcome !== "granted") {
        setSaveError(s3PermissionError(outcome));
        return;
      }
    }
    if (settings.active_backend === "dropbox") {
      // Asked for here too, not only at sign-in: a configuration imported on another
      // device arrives with the account but without this device's permission.
      const outcome = await ensurePermission({ origins: [...DROPBOX_ORIGINS] });
      if (outcome !== "granted") {
        setSaveError(outcome === "cannot-prompt" ? t("dropbox_err_perms_no_prompt") : t("dropbox_err_perms"));
        return;
      }
    }
    setSaving(true);
    const r = await request({ type: "SAVE_SETTINGS", payload: settings });
    if (!r.ok) {
      // Don't claim "Saved" for a write we never confirmed.
      setSaveError(r.error);
      setSaving(false);
      return;
    }
    // The staged provider is now the live one — move the "active" badge onto it.
    const dav = settings.backends.find((b) => b.type === "webdav")?.webdav;
    setSavedProvider(providerFromConfig(settings.active_backend, dav?.url, dav?.username));
    setSavedFingerprint(settingsFingerprint(settings));
    // Automatic sync and the interval both act on the alarm, so a saved change moves the
    // "next sync" answer on the Activity tab without a sync having run.
    void loadSchedule();
    setSaving(false); setSaveOk(true);
    setTimeout(() => setSaveOk(false), 2500);
  };

  /** The Save button plus its own error surface. Every tab that can save renders THIS,
   *  so a validation failure can no longer be visible on one tab and invisible on three.
   *
   *  Buttons on one line, messages on the next, and that split is the point. This used to
   *  be one `space-between` row holding a VARIABLE number of children, so the arrival of a
   *  status message rearranged everything around it, and on a narrow screen flex-wrap turned
   *  it into a ragged three-line staircase: Save, then the message, then Test Connection.
   *  Separating them fixes the layout at every width. The two buttons stay adjacent and in
   *  order, and a message appears underneath without moving anything.
   *
   *  `extraAction` is the Storage tab's Test-connection button; `extraMessage` is its
   *  result. Two slots rather than one group, so this function decides the composition. */
  const saveRow = (opts: { disabled?: boolean } = {}) => (
    <div className="action-row">
      <div className="action-buttons">
        <button className={`btn-save ${saveOk ? "saved" : ""} ${dirty ? "pending" : ""}`} onClick={save} disabled={saving || opts.disabled}>
          {saving ? t("opt_saving") : saveOk ? t("opt_saved") : t("opt_save_changes")}
        </button>
      </div>
      {(saveError || dirty) && (
        <div className="action-messages">
          {saveError && (
            <span className="error-row" role="alert">
              <AlertTriangle size={12} /> {saveError}
            </span>
          )}
          {/* Filling a field in changes nothing until it is saved, and there was no sign of
              that anywhere. Deliberately never DISABLES Save when it thinks nothing changed:
              the check compares a serialised copy, so a false "nothing to save" would be a
              button that refuses to work, which is far worse than one extra click.

              It says "on any tab" on purpose. There is ONE settings object behind all four
              tabs and Save sends the whole thing, so switching tabs neither saves nor
              discards. Without saying so, someone can leave a half-finished edit on one tab,
              assume it was dropped, and then have it go out with an unrelated save later. */}
          {dirty && !saveError && (
            <span className="unsaved-note">
              <AlertTriangle size={12} /> {t("opt_unsaved_changes")}
            </span>
          )}
        </div>
      )}
    </div>
  );

  const testBackend = async () => {
    if (!settings?.active_backend) return;
    if (settings.active_backend === "webdav") {
      const outcome = await requestWebdavHostPermission();
      if (outcome !== "granted") {
        setTestStatus({ ok: false, message: webdavPermissionError(outcome) });
        return;
      }
    }
    if (settings.active_backend === "gitea") {
      const outcome = await requestGiteaHostPermission();
      if (outcome !== "granted") {
        setTestStatus({ ok: false, message: giteaPermissionError(outcome) });
        return;
      }
    }
    if (settings.active_backend === "s3") {
      const outcome = await requestS3HostPermission();
      if (outcome !== "granted") {
        setTestStatus({ ok: false, message: s3PermissionError(outcome) });
        return;
      }
    }
    setTesting(true); setTestStatus(null);
    try {
      const sent = await request({
        type: "TEST_BACKEND",
        payload: { backend: settings.active_backend, config: getBackend(settings.active_backend) },
      });
      if (!sent.ok) setTestStatus({ ok: false, message: sent.error });
      else if (sent.res.type === "TEST_RESULT") setTestStatus(sent.res.payload);
    } finally {
      setTesting(false);
    }
  };

  // history/tabs/management are optional permissions now — request them on enable
  // so the install-time prompt stays minimal (and the CWS review stays clean).
  //
  // Turning one ON used to be all-or-nothing and completely silent about it: if the
  // permission request came back false the function simply returned, the switch sprang
  // back, and nothing anywhere said why. On Firefox for Android — where the request can
  // never succeed — that is a toggle that just refuses to move, which is exactly what a
  // user reported about History. Now the reason is on screen either way.
  /** The two ways asking for an optional permission can fail, shared by both paths. */
  const permissionAskError = (outcome: PermissionOutcome, perm: string): string =>
    outcome === "cannot-prompt"
      ? `This browser can't show permission prompts, so Kesonode couldn't ask for the "${perm}" permission. Grant it on Kesonode's permissions screen in your browser's extension settings, then try again.`
      : `Kesonode needs the "${perm}" permission to sync this. Allow it in the prompt, or grant it on Kesonode's permissions screen in your browser's extension settings.`;

  const toggleDataType = async (type: DataType) => {
    if (!settings) return;
    const enabling = !settings.enabled_types.includes(type);
    if (enabling) {
      setTypeError(null);
      // Open tabs asks for tabGroups in the same prompt where the browser knows it (#11).
      const perms = permissionsToEnable(type, groupNames.askable);
      const perm = perms[0];
      if (perm) {
        const outcome = await ensurePermission({ permissions: perms });
        if (outcome !== "granted") {
          setTypeError({ type, message: permissionAskError(outcome, perm) });
          return;
        }
      }
      // Permission in hand and STILL no API — the browser doesn't implement it. Re-check
      // rather than trust the value we loaded on mount: granting the permission is what
      // makes an optional-permission API appear, so this is the first honest answer.
      const state = await dataTypeAvailability(type);
      setAvailability((prev) => ({ ...prev, [type]: state }));
      if (state.state === "unsupported") {
        setTypeError({ type, message: unsupportedReason(type) });
        return;
      }
    }
    const next = enabling
      ? [...settings.enabled_types, type]
      : settings.enabled_types.filter((t) => t !== type);
    update({ enabled_types: next });
  };

  /**
   * Re-ask for a type's optional permission WITHOUT making the user turn the switch
   * off and on again. On QuarkPC that detour produced no prompt at all (field report
   * 2026-11-08), so Data Types needs one button that only does the one thing.
   */
  const grantDataTypePermission = async (type: DataType) => {
    setTypeError(null);
    // request() has to be the first await in the click's task (see ensurePermission).
    const perms = permissionsToEnable(type, groupNames.askable);
    const perm = perms[0];
    const outcome = perm ? await ensurePermission({ permissions: perms }) : "granted";
    if (outcome !== "granted") {
      if (perm) setTypeError({ type, message: permissionAskError(outcome, perm) });
      return;
    }
    // The browser may say "granted" while the API still is not there. Re-read rather
    // than trust the answer; this is the first honest check of the new state.
    const state = await dataTypeAvailability(type);
    setAvailability((prev) => ({ ...prev, [type]: state }));
    if (state.state !== "ready" && perm) {
      setTypeError({
        type,
        message: state.state === "unsupported" ? unsupportedReason(type) : permissionAskError("denied", perm),
      });
      return;
    }
    // The type is usable now: sync it immediately instead of waiting for the next alarm.
    void request({ type: "SYNC_NOW", payload: { data_type: type } }).catch(() => {});
  };

  // Names and colours for tab groups, on top of the membership Open tabs always carries.
  // request() first, before anything is awaited, for the reason ensurePermission gives.
  const toggleGroupNames = async () => {
    setGroupNamesError(false);
    if (!groupNames.granted) {
      const outcome = await ensurePermission({ permissions: ["tabGroups"] });
      if (outcome === "granted") setGroupNames((p) => ({ ...p, granted: true }));
      else setGroupNamesError(true);
      return;
    }
    try {
      await browser.permissions.remove({ permissions: ["tabGroups"] });
    } catch {
      // The re-read below says what is really held, which is all the switch should show.
    }
    const still = await hasPermission({ permissions: ["tabGroups"] });
    setGroupNames((p) => ({ ...p, granted: still }));
  };

  // ─── Google Drive OAuth ────────────────────────────────────────────────

  const connectGDrive = async () => {
    setGdriveConnecting(true); setGdriveError(null);
    try {
      // One interactive consent (PKCE auth-code) → stores a refresh token, so
      // background sync renews silently afterwards. See lib/backends/gdrive-oauth.
      const s = await interactiveSignIn();
      setGdriveUser({ email: s.email, displayName: s.displayName });
      // Signing in is the clearest statement that this is the backend you want, so it
      // makes sure the row exists too rather than trusting that picking the card did.
      updateBackend("gdrive", {});
      update({ active_backend: "gdrive" });
    } catch (err) {
      setGdriveError(err instanceof Error ? err.message : t("opt_gdrive_connect_failed"));
    } finally {
      setGdriveConnecting(false);
    }
  };

  const disconnectGDrive = () => {
    // Through the same helper sign-in uses, rather than reaching for the storage key. It
    // is one line either way, but the key belongs to gdrive-oauth and a second place that
    // knows its name is a second place to update when the session shape changes.
    void clearGDriveSession().catch(() => {});
    setGdriveUser(null);
    if (settings?.active_backend === "gdrive") update({ active_backend: null });
  };

  /**
   * Sign in to Dropbox, which IS the whole setup for that backend: an App-folder app has
   * no URL, path or token to type.
   *
   * The host permission is asked for first and by name, because a refusal here is
   * otherwise indistinguishable from a broken sign-in — the token exchange would fail with
   * a bare "Failed to fetch" several steps later, after a consent window the user had
   * already gone through. Two separate sentences for the two ways it fails, as elsewhere:
   * a browser that cannot prompt told the user they declined something never asked.
   */
  const connectDropbox = async () => {
    setDropboxConnecting(true); setDropboxError(null);
    try {
      const outcome = await ensurePermission({ origins: [...DROPBOX_ORIGINS] });
      if (outcome !== "granted") {
        setDropboxError(outcome === "cannot-prompt" ? t("dropbox_err_perms_no_prompt") : t("dropbox_err_perms"));
        return;
      }
      const s = await interactiveDropboxSignIn();
      setDropboxUser({ email: s.email, displayName: s.displayName });
      // The account id goes into the config: the destination tag and the upload checksums
      // are both per-account, so a device moved to another Dropbox has to know.
      updateBackend("dropbox", { dropbox: { account: s.account_id } });
      update({ active_backend: "dropbox" });
    } catch (err) {
      setDropboxError(err instanceof Error ? err.message : t("onb_sign_in_dropbox"));
    } finally {
      setDropboxConnecting(false);
    }
  };

  const disconnectDropbox = () => {
    // Forget the session but NOT the account id in the config: the settings still name the
    // Dropbox this device syncs with, and clearing that too would let a stray sync write
    // into whichever account happened to sign in next.
    void clearDropboxSession().catch(() => {});
    setDropboxUser(null);
  };

  // ─── Export ───────────────────────────────────────────────────────────

  const exportData = async () => {
    setExportStatus("idle");
    try {
      // Collect all syncable data. history/management are optional permissions —
      // only query them when granted, so a user who never enabled those types still
      // gets a working bookmarks export instead of the whole thing throwing.
      // Permission AND API, because they can disagree: a browser can hold the permission
      // and never have implemented what sits behind it. Checking only the permission is
      // how one missing API turned the whole export — bookmarks included — into a
      // silent failure.
      const [hasHistory, hasMgmt] = await Promise.all([
        dataTypeApiPresent("history") ? hasPermission({ permissions: ["history"] }) : Promise.resolve(false),
        dataTypeApiPresent("extensions") ? hasPermission({ permissions: ["management"] }) : Promise.resolve(false),
      ]);
      const [bookmarkTree, extensions, historyItems] = await Promise.all([
        dataTypeApiPresent("bookmarks")
          ? browser.bookmarks.getTree()
          : Promise.resolve([] as chrome.bookmarks.BookmarkTreeNode[]),
        hasMgmt
          ? browser.management.getAll()
          : Promise.resolve([] as chrome.management.ExtensionInfo[]),
        hasHistory
          ? browser.history.search({ text: "", startTime: Date.now() - 30 * 24 * 60 * 60 * 1000, maxResults: 5000 })
          : Promise.resolve([] as chrome.history.HistoryItem[]),
      ]);

      const bundle = await buildDataBackup({
        bookmarks: bookmarkTree,
        extensions: extensions
          .filter(e => e.id !== (browser.runtime?.id ?? null) && e.installType !== "other" && e.installType !== "admin")
          .map(e => ({ id: e.id, name: e.name, version: e.version, enabled: e.enabled, store: currentStore(), storeUrl: storeUrlFor({ id: e.id, name: e.name, store: currentStore() }) })),
        history: historyItems.map(h => ({ url: h.url, title: h.title, lastVisitTime: h.lastVisitTime, visitCount: h.visitCount })),
      }, settings?.device_label ?? "unknown");

      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `kesonode-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setExportStatus("ok");
      setTimeout(() => setExportStatus("idle"), 3000);
    } catch {
      setExportStatus("error");
      setTimeout(() => setExportStatus("idle"), 2000);
    }
  };

  const importData = async (file: File) => {
    setImportStatus("idle");
    try {
      const text = await file.text();
      // readDataBackup validates the envelope (format marker + version) and normalises
      // both the wrapped layout and the older top-level one. A future format is refused
      // with a clear error instead of being parsed under rules that no longer apply.
      const data = await readDataBackup(JSON.parse(text) as unknown);

      let imported = 0;

      // Import bookmarks. The API check is not paranoia: a backup file can be opened on a
      // browser that has no bookmarks API, and without this the import dies on a TypeError
      // and reports a generic failure for a file that is perfectly fine.
      if (data.bookmarks.length && dataTypeApiPresent("bookmarks")) {
        const roots = (await browser.bookmarks.getTree())[0]?.children ?? [];
        const otherId = defaultOtherRootId(roots); // browser-agnostic "Other bookmarks"

        if (otherId) {
          const importFolder = await browser.bookmarks.create({
            parentId: otherId,
            title: `${IMPORT_FOLDER_NAME} ${new Date().toLocaleDateString()}`,
          });

          const walk = async (nodes: DataBackupBookmarkNode[], parentId: string) => {
            for (const node of nodes) {
              if (node.url) {
                // Only recreate plain web URLs — never javascript:/data:/file: from a
                // backup file (parity with the sync import guard).
                if (!isSafeContentUrl(node.url)) continue;
                try { await browser.bookmarks.create({ parentId, title: node.title, url: node.url }); imported++; } catch { /* skip invalid */ }
              } else if (Array.isArray(node.children)) {
                const f = await browser.bookmarks.create({ parentId, title: node.title });
                await walk(node.children, f.id);
              }
            }
          };

          for (const root of data.bookmarks) {
            if (Array.isArray(root.children)) await walk(root.children, importFolder.id);
          }
        }
      }

      // Import history. Same reasoning as the bookmarks guard above, plus one of its own:
      // `history` is an optional permission, so on a browser that gates the namespace this
      // is undefined until it is granted, and every single item would throw into its own
      // catch and be silently dropped.
      if (data.history.length && dataTypeApiPresent("history")) {
        for (const item of data.history) {
          if (item.url && isSafeContentUrl(item.url)) try { await browser.history.addUrl({ url: item.url }); } catch { /* skip */ }
        }
      }

      setImportStatus("ok");
      setImportCount(imported);
      setTimeout(() => { setImportStatus("idle"); setImportCount(0); }, 4000);
    } catch (error) {
      // A refused future format carries an actionable reason; keep it visible even though
      // the button only has a generic error state.
      console.error("[Kesonode] Data backup import failed:", error);
      setImportStatus("error");
      setTimeout(() => setImportStatus("idle"), 3000);
    }
  };

  // ─── Settings backup ──────────────────────────────────────────────────

  const downloadSettingsBackup = (data: unknown) => {
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `kesonode-settings-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const openConfigExport = () => {
    setConfigExportStatus("idle");
    setCfgExportError(null);
    setCfgExport({ include: false, password: "", confirm: "" });
  };

  const runConfigExport = async () => {
    if (!cfgExport) return;
    // Checked here rather than only disabling the button, so a stray Enter still gets a
    // sentence instead of a file encrypted with a password the user mistyped.
    if (cfgExport.include) {
      if (cfgExport.password.length < MIN_PASSPHRASE_LENGTH) {
        setCfgExportError(t("opt_cfg_export_pw_short", String(MIN_PASSPHRASE_LENGTH)));
        return;
      }
      if (cfgExport.password !== cfgExport.confirm) {
        setCfgExportError(t("opt_cfg_export_pw_mismatch"));
        return;
      }
    }
    setCfgExportBusy(true);
    setCfgExportError(null);
    try {
      const sent = await request({
        type: "EXPORT_SETTINGS",
        payload: { includeCredentials: cfgExport.include },
      });
      if (!sent.ok || sent.res.type !== "SETTINGS_BACKUP") {
        setConfigExportStatus("error");
        setTimeout(() => setConfigExportStatus("idle"), 3000);
        return;
      }
      // The worker never writes credentials in the clear: when they are included, this
      // page seals the whole document before the download exists.
      const doc = cfgExport.include
        ? await encryptSettingsBackup(sent.res.payload, cfgExport.password)
        : sent.res.payload;
      downloadSettingsBackup(doc);
      setCfgExport(null);
      setConfigExportStatus("ok");
      setTimeout(() => setConfigExportStatus("idle"), 3000);
    } catch {
      setConfigExportStatus("error");
      setTimeout(() => setConfigExportStatus("idle"), 3000);
    } finally {
      setCfgExportBusy(false);
    }
  };

  const clearPendingConfig = () => {
    setPendingConfig(null);
    setPendingSecret("");
    setPendingConfigError(null);
  };

  const pickConfigFile = async (file: File) => {
    setConfigImportStatus("idle");
    setConfigImportError(null);
    setConfigImportMissing(null);
    clearPendingConfig();
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      setConfigImportStatus("error");
      setTimeout(() => setConfigImportStatus("idle"), 3000);
      return;
    }
    if (isEncryptedSettingsBackup(parsed)) {
      setPendingConfig({ doc: parsed, needs: "password" });
      return;
    }
    // Asked before the overwrite questions: the worker refuses this import anyway, and
    // refusing after every question is answered is worse than asking up front.
    if (await redactedBackupNeedsPassphrase(parsed)) {
      setPendingConfig({ doc: parsed, needs: "passphrase" });
      return;
    }
    await importConfig(parsed, {});
  };

  const submitPendingConfig = async () => {
    if (!pendingConfig) return;
    setPendingConfigError(null);
    if (pendingConfig.needs === "passphrase") {
      if (!pendingSecret) {
        setPendingConfigError(t("opt_cfg_import_need_passphrase"));
        return;
      }
      if (pendingSecret.length < MIN_PASSPHRASE_LENGTH) {
        setPendingConfigError(t("opt_cfg_import_pass_short", String(MIN_PASSPHRASE_LENGTH)));
        return;
      }
      const doc = pendingConfig.doc;
      const passphrase = pendingSecret;
      clearPendingConfig();
      await importConfig(doc, { e2eePassphrase: passphrase });
      return;
    }
    setPendingConfigBusy(true);
    try {
      const doc = await openSettingsBackup(pendingConfig.doc, pendingSecret);
      clearPendingConfig();
      await importConfig(doc, {});
    } catch (error) {
      // A wrong password and a damaged file are the same failure to AES-GCM, so the
      // helper's sentence covers both; keep it visible instead of collapsing to a tick.
      setPendingConfigError(error instanceof Error ? error.message : String(error));
    } finally {
      setPendingConfigBusy(false);
    }
  };

  const importConfig = async (
    doc: unknown,
    options: { e2eePassphrase?: string },
  ) => {
    setConfigImportStatus("idle");
    setConfigImportError(null);
    clearPendingConfig();
    try {
      // The same conversation the setup wizard's first page offers: overwrite, new device,
      // risky changes, and the WebDAV origin that still needs granting.
      const outcome = await importSettingsBackupFromFile(doc, (message) => window.confirm(message), options);
      if (!outcome.ok) {
        if (outcome.reason === "cancelled") return;
        setConfigImportStatus("error");
        setConfigImportError(outcome.error ?? null);
        setTimeout(() => setConfigImportStatus("idle"), 5000);
        return;
      }
      // The worker has already reinitialised the engine; bring this page's copy of the
      // settings, and the Drive account chip, in line with what it just wrote.
      await load();
      const r = await browser.storage.local.get(KEYS.GDRIVE_SESSION);
      const s = r[KEYS.GDRIVE_SESSION] as { email?: string; displayName?: string } | undefined;
      setGdriveUser(s ? { email: s.email ?? "", displayName: s.displayName ?? "" } : null);
      setConfigImportStatus("ok");
      // Deliberately NOT asking here. The import already spent the click's user gesture on
      // the file read and the overwrite/risk questions, and `permissions.request()` outside
      // one can only throw "This function must be called during a user gesture" — which the
      // logger then recorded as a warning in Activity for a permission nobody refused. The
      // row below owns a real button, and a click on THAT still carries the gesture.
      if (outcome.hostOrigin && !(await hasPermission({ origins: [outcome.hostOrigin] }))) {
        setWebdavAuthNeeded(outcome.hostOrigin);
      }
      // A redacted backup restores servers, folders and schedules but no secrets. Starting
      // a sync then would only produce a failure the user did not ask for, so say which
      // account has to be signed in to and leave the sync to them.
      const missing = await missingImportedCredentials();
      if (missing.length) {
        setConfigImportMissing(missing);
      } else {
        // A restored configuration has never synced in THIS browser. Without a cycle here it
        // sits idle until the next alarm, and if this device already has bookmarks that
        // cycle parks on the "which side wins" question — which the popup shows and bookmark
        // changes respect by doing nothing. Start it now so the question surfaces while the
        // user is still looking at the import they just made.
        void sendMessage({ type: "SYNC_NOW" }).catch(() => {});
      }
      setTimeout(() => setConfigImportStatus("idle"), 4000);
    } catch (error) {
      setConfigImportStatus("error");
      setConfigImportError(error instanceof Error ? error.message : String(error));
      setTimeout(() => setConfigImportStatus("idle"), 5000);
    }
  };

  // ─── GitHub PAT verify ────────────────────────────────────────────────

  const verifyGithubToken = async (token: string) => {
    if (!token) { setGithubUser(null); return; }
    setGithubChecking(true);
    try {
      const res = await fetch("https://api.github.com/user", {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
      });
      if (res.ok) {
        const d = await res.json();
        setGithubUser({ login: d.login, name: d.name ?? d.login });
      } else {
        setGithubUser(null);
      }
    } catch { setGithubUser(null); }
    setGithubChecking(false);
  };

  if (!settings) {
    return (
      <div className="settings-root">
        <style>{STYLES}</style>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100vh", width: "100%" }}>
          {/* A spinner forever is what a failed load used to look like. `onb_err_read_settings`
              is reused rather than a new key invented: the sentence is exactly right here, it is
              already complete in every shipped language, and a new string would either ship
              untranslated or need four translations no native speaker wrote. The diagnostic
              under it stays English, following the rule for thrown errors: it is what people
              paste into a bug report. */}
          {loadError ? (
            <button
              className="btn-secondary"
              onClick={() => { void load(); }}
              /* The one secondary button that is two lines, so it opts out of the fixed
                 height the rest of them now take from --control-h-sm. */
              style={{ maxWidth: 420, display: "block", height: "auto", textAlign: "left", padding: "12px 16px" }}
            >
              <AlertTriangle size={12} /> {t("onb_err_read_settings")}
              <span style={{ display: "block", marginTop: 6, opacity: 0.7, fontSize: 12 }}>{loadError}</span>
            </button>
          ) : (
            <Loader2 size={20} className="spin" style={{ color: "var(--accent)" }} />
          )}
        </div>
      </div>
    );
  }

  // Three ways to arrive at "we cannot say what is missing here", and all three must clear
  // the list rather than answer from an empty local one: no peer cache, no API, or the
  // permission not granted. `extApiState` folds the last two together. The popup has done
  // this since 1.3.1; Settings kept computing, and with `management` revoked it published
  // the whole peer union as missing, directly under the row saying the type isn't syncing.
  const missingExtensions = remoteExtensions && extApiState === "ready"
    ? missingLocally(remoteExtensions, localExts, currentStore())
    : [];

  // First-run guidance. The onboarding wizard opens via a programmatic tabs.create
  // on install, which silently no-ops on WebKit/Orion — so the user only ever reaches
  // Options. This card makes Options self-sufficient: it shows until a backend is
  // actually configured and at least one data type is on, with buttons that jump to
  // the right tab (reliable everywhere, unlike opening a new tab).
  const activeBackendConfigured = (() => {
    const ab = settings.active_backend;
    if (ab === "gdrive") return !!gdriveUser;
    if (ab === "webdav") { const w = getBackend("webdav")?.webdav; return !!(w?.url && w?.username && w?.password); }
    if (ab === "github") { const g = getBackend("github")?.github; return !!(g?.token && g?.repo); }
    return false;
  })();
  const setupComplete = activeBackendConfigured && settings.enabled_types.length > 0;
  // Once first-run setup is complete, mark it persistently so the "Finish setting up"
  // card never returns while the user browses provider cards. `active_backend` flips
  // as they click around (deselecting their real backend), so the card can't rely on
  // the live config — this latched flag is the source of truth.
  const showSetupCard = !settings.onboarding_completed && !setupComplete;

  // Statistics-tab derived values.
  // Completed cycles, not the sum of per-type counters: a normal cycle bumps every
  // enabled type, so summing them printed 683 + 682 = 1365 runs for ~683 cycles.
  // States written before `sync_cycles` existed fall back to their largest count.
  const totalSyncRuns = syncState
    ? (syncState.sync_cycles ?? Math.max(0, ...Object.values(syncState.sync_counts)))
    : 0;
  const lastSyncLabel = syncState?.last_sync
    ? new Date(syncState.last_sync).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : t("opt_stat_never");

  // The group's bookmark baseline, named the way both tabs show it. "Mine" is this
  // install's id; `adopted_at` trailing the marker means this browser has not been through
  // its one-time replacement yet, which is a fact worth saying rather than leaving the
  // user to wonder why its bookmarks still look different.
  const baselineMine = baseline?.marker != null && baseline.marker.device_id === settings.device_id;
  // A browser that does not sync bookmarks never aligns with a baseline — that is what
  // it asked for — so it must not be told it is waiting for one.
  const baselineSyncsBookmarks = settings.enabled_types.includes("bookmarks");
  const baselineAwaiting = baseline?.marker != null && !baselineMine
    && baseline.adopted_at !== baseline.marker.at
    && baselineSyncsBookmarks;
  // Cached means the storage could not answer, so the marker on screen may already have
  // been replaced on another browser. Read is worth showing; acting on it is not.
  const baselineReady = baselineLoad === "ok" && baseline?.cached !== true;
  const baselineDeviceName = baseline?.marker
    ? (baseline.marker.device_label?.trim() || baseline.marker.device_id.replace(/-/g, "").slice(0, 8))
    : "";
  const baselineTime = baseline?.marker
    ? new Date(baseline.marker.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })
    : "";
  const baselineValue = baselineLoad === "loading"
    ? t("opt_baseline_loading")
    : baselineLoad !== "ok"
      ? t("opt_baseline_unavailable")
      : !baseline?.marker
        ? t("opt_baseline_none")
        : baselineMine
          ? t("opt_baseline_mine", baselineTime)
          : t("opt_baseline_other", [isolate(baselineDeviceName), baselineTime]);
  // Adoption is deliberately one-shot: upgrading the extension never re-applies a
  // baseline, so a tree aligned by an older build keeps whatever that build did. When
  // the marker predates the running build, point at the re-designation that refreshes it.
  const baselineFromOlderBuild = baselineLoad === "ok" && !!baseline?.marker && !baseline.cached
    && baselineNeedsRedesignation(APP_VERSION, baseline.set_with_version);
  const baselineNote = baselineLoad !== "ok" ? null
    : baseline?.cached ? t("opt_baseline_cached")
    : baseline?.stale ? t("opt_baseline_stale")
    : baselineFromOlderBuild ? t("opt_baseline_upgrade_notice")
    : baselineAwaiting ? t("opt_baseline_waiting", isolate(baselineDeviceName))
    : null;

  // The Device card has two states the Activity summary does not: an unaccepted
  // confirmation and the round trip that applies it. `baselineValue` is deliberately
  // the *committed* state — printing the pending action there is what made the card
  // read as contradictory ("Not set" beside "Yes, set this browser"). The card labels
  // that value "current", says the action has not run, and shows its own progress
  // while the worker is busy.
  const baselineConfirmKind = baselineConfirm ?? baselineAction;
  const baselineCardValue = baselineAction === "set" ? t("opt_baseline_setting")
    : baselineAction === "clear" ? t("opt_baseline_clearing")
      : baselineValue;
  const baselineMsgColor = baselineMsgTone === "ok" ? "var(--success)"
    : baselineMsgTone === "warn" ? "var(--warn-text)" : "var(--danger)";

  // The receipt the user is most likely asking about: what the last completed cycle did.
  const latestReport = syncState?.sync_report ?? reports[0] ?? null;
  const reportSample = latestReport?.types.find((row) => row.data_type === "bookmarks")?.preview?.sample ?? [];
  // The head card already shows the newest receipt; "Earlier cycles" is everything else.
  // Five rows until expanded: a ring of 30 receipts must not decide the page's height.
  const earlierReports = latestReport
    ? reports.filter((rep) => rep.at !== latestReport.at)
    : reports;
  const shownEarlier = reportsExpanded ? earlierReports : earlierReports.slice(0, 5);
  // The autosave ring is capped at 20 rows, but a query is still the fastest way to find
  // the window that had a particular tab in it.
  const visibleAutosaved = autosaveQuery.trim()
    ? searchAutosaved(autosaved, autosaveQuery)
    : autosaved;
  // "Select all" must mean "remove the extra copies", not "remove every copy": ticking
  // all items of a duplicate group and applying would delete the bookmark outright and
  // sync the tombstone. The keep-one plan is the selectable set; dead links are all removable.
  const cleanupIds = cleanup
    ? [...duplicateRemovalPlan(cleanup.duplicates), ...cleanup.dead.map((d) => d.id)]
    : [];
  const allCleanupSelected = cleanupIds.length > 0 && cleanupIds.every((id) => cleanupSelected.has(id));

  return (
    <div className="settings-root">
      <style>{STYLES}</style>

      {/* ── Top tab bar ── */}
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-brand">
            <div className="topbar-logo"><BrandMark size={14} /></div>
            <span className="topbar-title">Kesonode</span>
          </div>
          <nav ref={tabbarFade.ref} className={`tabbar ${tabbarFade.className}`}>
            {NAV.map(({ id, labelKey }) => (
              <button
                key={id}
                className={`tab-item ${activeNav === id ? "active" : ""}`}
                onClick={() => setActiveNav(id)}
                aria-current={activeNav === id ? "page" : undefined}
              >
                <span>{t(labelKey)}</span>
              </button>
            ))}
          </nav>
        </div>
      </header>

      {/* ── Content ── */}
      <main className="content">
        <div className="content-inner">

          {/* Hardcoded, not t(): the catalogue that would translate this is the stale one. */}
          {localeStale && (
            <div role="alert" style={{ margin: "0 0 12px", padding: "10px 14px", border: "1px solid var(--danger)", borderRadius: 8, color: "var(--danger)", fontSize: 13, lineHeight: 1.6 }}>
              语言资源未刷新：请在扩展页重新加载 Kesonode（或关闭再打开），然后刷新本页，新增按钮才会显示正确文字。
              <br />
              Locale files are cached when the extension loads. Reload Kesonode on the extensions page (or toggle it off and on), then refresh this page.
            </div>
          )}

          {/* ── First-run setup (esp. Orion/WebKit, where the wizard tab never opens) ── */}
          {showSetupCard && (
            <div className="setup-card">
              <div className="setup-card-head">
                <div className="setup-card-mark"><BrandMark size={16} /></div>
                <div>
                  <div className="setup-card-title">{t("opt_setup_title")}</div>
                  <div className="setup-card-sub">{t("opt_setup_sub")}</div>
                </div>
              </div>
              <ol className="setup-steps">
                <li className={activeBackendConfigured ? "done" : ""}>
                  <span className="step-badge">{activeBackendConfigured ? <CheckCircle2 size={14} /> : "1"}</span>
                  <span className="step-text">{t("opt_setup_step_storage")}</span>
                  {!activeBackendConfigured && (
                    <button className="step-action" onClick={() => setActiveNav("backend")}>
                      {t("opt_nav_backend")} <ArrowRight size={12} />
                    </button>
                  )}
                </li>
                <li className={settings.enabled_types.length > 0 ? "done" : ""}>
                  <span className="step-badge">{settings.enabled_types.length > 0 ? <CheckCircle2 size={14} /> : "2"}</span>
                  <span className="step-text">{t("opt_setup_step_types")}</span>
                  {settings.enabled_types.length === 0 && (
                    <button className="step-action" onClick={() => setActiveNav("data")}>
                      {t("opt_nav_data")} <ArrowRight size={12} />
                    </button>
                  )}
                </li>
              </ol>
            </div>
          )}

          {/* ── BACKEND ── */}
          {activeNav === "backend" && (
            <div className="section-wrap">
              <h1 className="page-title">{t("opt_backend_head")}</h1>
              <p className="page-subtitle">{t("opt_backend_head_sub")}</p>

              {/* A grid of tiles, and the chosen provider's settings in a full-width panel
                  under ITS row. Eleven cards stacked with one expanded pushed most of the
                  choices below the fold; as tiles they stay in view while one is open, and
                  the panel sits next to the tile it belongs to rather than at the end. Two
                  columns, so a translated hint fits on one line; one on a phone. `gridCols`
                  must say what the CSS draws, since it decides which tile the panel follows. */}
              <div className="provider-grid">
                {(() => {
                  const cards = providerCards(t("locale_bcp47"));
                  const sel = cards.findIndex((c) => c.id === selectedProvider);
                  const panelAfter = sel < 0 ? -1 : Math.min(cards.length - 1, sel - (sel % gridCols) + gridCols - 1);
                  return cards.map((card, i) => {
                    // Selection drives the panel; only the persisted provider earns "active".
                    const isSel = selectedProvider === card.id;
                    const isSaved = savedProvider === card.id;
                    // No sign-in window here at all (Firefox for Android has no identity
                    // API): said on the tile itself, as an unsupported data type is, not
                    // only once picked.
                    const tileOff = signInOff(card);
                    return (
                      <Fragment key={card.id}>
                        <div
                          className={`provider-tile ${isSel ? "selected" : ""}`}
                          role="button"
                          tabIndex={0}
                          aria-pressed={isSel}
                          aria-label={t("opt_use_provider", providerLabel(card))}
                          style={tileOff ? { opacity: 0.55 } : undefined}
                          onClick={() => pickProvider(card.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              pickProvider(card.id);
                            }
                          }}
                        >
                          <ProviderLogo id={card.id} size={20} />
                          <div className="provider-tile-text">
                            <div className="provider-tile-name">{providerLabel(card)}</div>
                            {/* The hint is what a user chooses BETWEEN — the account, or
                                the server — so it leads, and the longer description waits
                                in the panel. The unavailable case replaces it with the
                                SHORT reason: the full sentence ("pick another option") is
                                advice for whoever has just picked this tile. */}
                            <div className="provider-tile-hint">
                              {tileOff ? t("opt_drive_unavailable_short") : t(card.hintKey)}
                            </div>
                          </div>
                          {isSaved && <span className="badge-active">{t("opt_provider_active")}</span>}
                        </div>
                        {i === panelAfter && (() => {
                          // The selected provider's settings, rendered after the last tile
                          // of its row. Named `p` and `isActive` so the blocks below read as
                          // they did when each card carried its own.
                          const p = cards[sel];
                          const isActive = true;
                          const signInUnavailable = p.backend === "dropbox"
                            ? t("opt_dropbox_unavailable")
                            : t("opt_drive_unavailable");
                          return (
                            <div className="provider-panel" role="group" aria-label={providerLabel(p)}>
                              <div className="provider-panel-head">
                                <div className="provider-panel-name">{providerLabel(p)}</div>
                                <div className="backend-desc">{signInOff(p) ? signInUnavailable : t(p.descKey)}</div>
                              </div>

                      {/* ── Google Drive ── */}
                      {isActive && p.id === "gdrive" && (
                        <div className="backend-config" onClick={(e) => e.stopPropagation()}>
                          {gdriveUser ? (
                            <div className="account-row">
                              <div className="account-avatar"><User size={14} /></div>
                              <div className="account-info">
                                <div className="account-name">{gdriveUser.displayName}</div>
                                <div className="account-email">{gdriveUser.email}</div>
                              </div>
                              <button className="btn-disconnect" onClick={disconnectGDrive}>
                                <LogOut size={12} /> {t("opt_drive_disconnect")}
                              </button>
                            </div>
                          ) : !DRIVE_AVAILABLE ? (
                            <div className="error-row">
                              <XCircle size={12} /> {t("opt_drive_unavailable")}
                            </div>
                          ) : (
                            <div>
                              <button className="btn-connect-google" onClick={connectGDrive} disabled={gdriveConnecting}>
                                {gdriveConnecting ? <Loader2 size={14} className="spin" /> : (
                                  <svg width="16" height="16" viewBox="0 0 24 24">
                                    <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
                                    <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
                                    <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/>
                                    <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/>
                                  </svg>
                                )}
                                {gdriveConnecting ? t("onb_connecting") : t("onb_sign_in_google")}
                              </button>
                              {gdriveError && <div className="error-row"><XCircle size={12} /> {gdriveError}</div>}
                              <InfoHint>{scopeHint()}</InfoHint>
                            </div>
                          )}
                          {gdriveUser && (
                            <div className="field-group">
                              <label className="field-label">{t("opt_drive_folder_label")} <span className="optional">{t("opt_optional")}</span></label>
                              <input
                                className="field-input"
                                value={getBackend("gdrive")?.gdrive?.folderId ?? ""}
                                onChange={(e) => updateBackend("gdrive", { gdrive: { folderId: e.target.value } })}
                                placeholder={t("opt_drive_folder_placeholder")}
                              />
                            </div>
                          )}
                        </div>
                      )}

                      {/* ── Dropbox: a sign-in and nothing to type, like Drive ── */}
                      {isActive && p.backend === "dropbox" && (
                        <div className="backend-config" onClick={(e) => e.stopPropagation()}>
                          {dropboxUser ? (
                            <div className="account-row">
                              <div className="account-avatar"><User size={14} /></div>
                              <div className="account-info">
                                <div className="account-name"><bdi>{dropboxUser.displayName}</bdi></div>
                                <div className="account-email">{dropboxUser.email}</div>
                              </div>
                              <button className="btn-disconnect" onClick={disconnectDropbox}>
                                <LogOut size={12} /> {t("opt_drive_disconnect")}
                              </button>
                            </div>
                          ) : signInOff(p) ? (
                            <div className="error-row">
                              <XCircle size={12} /> {t("opt_dropbox_unavailable")}
                            </div>
                          ) : (
                            <div>
                              <button className="btn-connect-google" onClick={connectDropbox} disabled={dropboxConnecting}>
                                {dropboxConnecting ? <Loader2 size={14} className="spin" /> : <ProviderLogo id="dropbox" size={16} color="#0061FE" />}
                                {dropboxConnecting ? t("onb_connecting") : t("onb_sign_in_dropbox")}
                              </button>
                              {dropboxError && <div className="error-row"><XCircle size={12} /> {dropboxError}</div>}
                            </div>
                          )}
                          <InfoHint>{dropboxFolderHint()}</InfoHint>
                        </div>
                      )}

                      {/* ── Koofr / Fastmail / Nutstore: any preset with a fixed endpoint. Keyed on
                          `fixedUrl` rather than on ids, because a list of ids is what left the
                          Nutstore card with nothing to type into but Test Connection. ── */}
                      {isActive && p.fixedUrl && (
                        <div className="backend-config" onClick={(e) => e.stopPropagation()}>
                          <InfoHint>
                            {syncingTo(p.fixedUrl!)}{p.noteKey ? ` ${t(p.noteKey)}` : null}
                          </InfoHint>
                          {webdavCreds()}
                          {webdavHttpWarn()}
                        </div>
                      )}

                      {/* ── pCloud (EU/US region) ── */}
                      {isActive && p.id === "pcloud" && (
                        <div className="backend-config" onClick={(e) => e.stopPropagation()}>
                          <div className="field-group">
                            <label className="field-label">{t("opt_region_label")}</label>
                            <div className="seg-group">
                              {p.regions!.map((r) => {
                                const on = pcloudRegionOf(getBackend("webdav")?.webdav?.url) === r.id;
                                return (
                                  <button
                                    key={r.id}
                                    type="button"
                                    className={`seg-btn ${on ? "on" : ""}`}
                                    onClick={() => updateBackend("webdav", { webdav: { ...getBackend("webdav")?.webdav, url: r.url } as any })}
                                  >
                                    {r.label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                          <InfoHint>
                            {syncingTo(getBackend("webdav")?.webdav?.url ?? "")}{" "}
                            {p.noteKey
                              ? t(p.noteKey, p.regions?.find((r) => pcloudRegionOf(getBackend("webdav")?.webdav?.url) === r.id)?.label ?? p.regions?.[0]?.label ?? "")
                              : null}
                          </InfoHint>
                          {webdavCreds()}
                          {webdavHttpWarn()}
                        </div>
                      )}

                      {/* ── Nextcloud / ownCloud (per-user host) ── */}
                      {isActive && p.id === "nextcloud" && (
                        <div className="backend-config" onClick={(e) => e.stopPropagation()}>
                          <div className="field-group">
                            <label className="field-label">{t("opt_webdav_host_label")}</label>
                            <input
                              className="field-input mono"
                              value={nextcloudBaseFromUrl(getBackend("webdav")?.webdav?.url)}
                              onChange={(e) => {
                                const w = getBackend("webdav")?.webdav;
                                updateBackend("webdav", { webdav: { ...w, url: nextcloudUrl(e.target.value, w?.username ?? "") } as any });
                              }}
                              placeholder="cloud.example.com (or cloud.example.com/nextcloud)"
                            />
                          </div>
                          <div className="field-group">
                            <label className="field-label">{t("opt_webdav_user_label")}</label>
                            <input
                              className="field-input mono"
                              value={getBackend("webdav")?.webdav?.username ?? ""}
                              onChange={(e) => {
                                const w = getBackend("webdav")?.webdav;
                                updateBackend("webdav", { webdav: { ...w, username: e.target.value, url: nextcloudUrl(nextcloudBaseFromUrl(w?.url), e.target.value) } as any });
                              }}
                              placeholder={t("opt_webdav_user_placeholder")}
                              autoComplete="off"
                            />
                          </div>
                          <div className="field-group">
                            <label className="field-label">{t("opt_webdav_pass_label")}</label>
                            <SecretField
                              value={getBackend("webdav")?.webdav?.password ?? ""}
                              placeholder="••••••••"
                              sensitive
                              onChange={(v) => updateBackend("webdav", { webdav: { ...getBackend("webdav")?.webdav, password: v } as any })}
                            />
                          </div>
                          <InfoHint>
                            {getBackend("webdav")?.webdav?.url
                              ? <>{syncingTo(getBackend("webdav")!.webdav!.url!)} {p.noteKey ? t(p.noteKey) : null}</>
                              : p.noteKey ? t(p.noteKey) : null}
                          </InfoHint>
                          {webdavHttpWarn()}
                        </div>
                      )}

                      {/* ── WebDAV (custom URL) ── */}
                      {isActive && p.id === "webdav" && (
                        <div className="backend-config" onClick={(e) => e.stopPropagation()}>
                          <div className="field-group">
                            <label className="field-label">{t("opt_webdav_url_label")}</label>
                            <input
                              className="field-input mono"
                              value={getBackend("webdav")?.webdav?.url ?? ""}
                              onChange={(e) => updateBackend("webdav", { webdav: { ...getBackend("webdav")?.webdav, url: e.target.value } as any })}
                              placeholder="https://host/remote.php/dav/files/username/"
                            />
                          </div>
                          {webdavCreds()}
                          {webdavHttpWarn()}
                        </div>
                      )}

                      {/* ── GitHub PAT ── */}
                      {isActive && p.id === "github" && (
                        <div className="backend-config" onClick={(e) => e.stopPropagation()}>
                          <div className="field-group">
                            <label className="field-label">{t("opt_github_token_label")}</label>
                            <SecretField
                              value={getBackend("github")?.github?.token ?? ""}
                              placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
                              sensitive
                              onChange={async (v) => {
                                updateBackend("github", { github: { ...getBackend("github")?.github, token: v } });
                                if (v.length > 10) await verifyGithubToken(v);
                              }}
                            />
                            {githubChecking && <div className="verify-row"><Loader2 size={12} className="spin" /> {t("onb_verifying")}</div>}
                            {githubUser && !githubChecking && (
                              <div className="verify-row ok"><CheckCircle2 size={12} /> @{githubUser.login} · <bdi>{githubUser.name}</bdi></div>
                            )}
                          </div>
                          <div className="field-row-2">
                            <div className="field-group" style={{ flex: 2 }}>
                              <label className="field-label">{t("opt_github_repo_label")}</label>
                              <input
                                className="field-input mono"
                                value={getBackend("github")?.github?.repo ?? ""}
                                onChange={(e) => updateBackend("github", { github: { ...getBackend("github")?.github, repo: e.target.value } })}
                                placeholder="username/repo-name"
                              />
                            </div>
                            <div className="field-group" style={{ flex: 1 }}>
                              <label className="field-label">{t("opt_github_branch_label")}</label>
                              <input
                                className="field-input mono"
                                value={getBackend("github")?.github?.branch ?? "main"}
                                onChange={(e) => updateBackend("github", { github: { ...getBackend("github")?.github, branch: e.target.value } })}
                                placeholder="main"
                              />
                            </div>
                          </div>
                          <a
                            href="https://github.com/settings/personal-access-tokens/new"
                            target="_blank" rel="noreferrer"
                            className="link-external"
                          >
                            <ExternalLink size={12} /> Create a fine-grained token (only this repo · Contents: Read &amp; Write)
                          </a>
                        </div>
                      )}

                      {/* ── Gitea / Forgejo: the GitHub fields plus the instance's address.
                          Its own config block, so a token typed here never goes to GitHub. ── */}
                      {isActive && p.backend === "gitea" && (() => {
                        const g = getBackend("gitea")?.gitea;
                        const setG = (patch: Partial<NonNullable<BackendConfig["gitea"]>>) =>
                          updateBackend("gitea", { gitea: { ...getBackend("gitea")?.gitea, ...patch } });
                        const base = forgeBaseUrl(g?.url);
                        return (
                          <div className="backend-config" onClick={(e) => e.stopPropagation()}>
                            <div className="field-group">
                              <label className="field-label">{t("opt_webdav_host_label")}</label>
                              <input
                                className="field-input mono"
                                value={g?.url ?? ""}
                                onChange={(e) => setG({ url: e.target.value })}
                                placeholder="git.example.com" /* an example host, the same in every language */
                              />
                            </div>
                            {isRefusedHttpUrl(g?.url) && (
                              <div className="error-row"><AlertTriangle size={12} /> {t("gitea_err_http")}</div>
                            )}
                            <div className="field-group">
                              <label className="field-label">{t("opt_gitea_token_label")}</label>
                              <SecretField
                                value={g?.token ?? ""}
                                placeholder="••••••••"
                                sensitive
                                onChange={(v) => setG({ token: v })}
                              />
                            </div>
                            <div className="field-row-2">
                              <div className="field-group" style={{ flex: 2 }}>
                                <label className="field-label">{t("opt_github_repo_label")}</label>
                                <input
                                  className="field-input mono"
                                  value={g?.repo ?? ""}
                                  onChange={(e) => setG({ repo: e.target.value })}
                                  placeholder="username/repo-name"
                                />
                              </div>
                              <div className="field-group" style={{ flex: 1 }}>
                                <label className="field-label">{t("opt_github_branch_label")}</label>
                                <input
                                  className="field-input mono"
                                  value={g?.branch ?? "main"}
                                  onChange={(e) => setG({ branch: e.target.value })}
                                  placeholder="main"
                                />
                              </div>
                            </div>
                            {p.noteKey && <InfoHint>{t(p.noteKey)}</InfoHint>}
                            {/* Only once the address is one Kesonode would connect to: the
                                link is built from what the user typed. */}
                            {base && isSecureBackendUrl(base) && (
                              <a
                                href={`${base}/user/settings/applications`}
                                target="_blank" rel="noreferrer"
                                className="link-external"
                              >
                                <ExternalLink size={12} /> {t("gitea_token_link")}
                              </a>
                            )}
                          </div>
                        );
                      })()}

                      {/* ── S3 and S3-compatible storage: the endpoint (empty for Amazon S3),
                          the bucket, the keys, and where in the bucket. Region and path-style
                          addressing default from the endpoint, so a self-hosted MinIO or
                          RustFS needs neither touched. ── */}
                      {isActive && p.backend === "s3" && (() => {
                        const c = getBackend("s3")?.s3;
                        const setS = (patch: Partial<NonNullable<BackendConfig["s3"]>>) =>
                          updateBackend("s3", { s3: { ...getBackend("s3")?.s3, ...patch } });
                        const target = s3Target(c);
                        const refused = isRefusedHttpUrl(c?.endpoint);
                        const prefix = s3Prefix(c);
                        return (
                          <div className="backend-config" onClick={(e) => e.stopPropagation()}>
                            <div className="field-group">
                              <label className="field-label">{t("opt_s3_endpoint_label")}</label>
                              <input
                                className="field-input mono"
                                value={c?.endpoint ?? ""}
                                onChange={(e) => setS({ endpoint: e.target.value })}
                                placeholder="s3.example.com" /* an example host, the same in every language */
                                spellCheck={false}
                              />
                            </div>
                            {refused && (
                              <div className="error-row"><AlertTriangle size={12} /> {t("s3_err_http")}</div>
                            )}
                            <div className="field-row-2">
                              <div className="field-group" style={{ flex: 2 }}>
                                <label className="field-label">{t("opt_s3_bucket_label")}</label>
                                <input
                                  className="field-input mono"
                                  value={c?.bucket ?? ""}
                                  onChange={(e) => setS({ bucket: e.target.value })}
                                  placeholder="kesonode-sync"
                                  spellCheck={false}
                                />
                              </div>
                              <div className="field-group" style={{ flex: 1 }}>
                                <label className="field-label">{t("opt_region_label")} <span className="optional">{t("opt_optional")}</span></label>
                                <input
                                  className="field-input mono"
                                  value={c?.region ?? ""}
                                  onChange={(e) => setS({ region: e.target.value })}
                                  placeholder={inferS3Region(c?.endpoint)} /* what an empty field means */
                                  spellCheck={false}
                                />
                              </div>
                            </div>
                            <div className="field-group">
                              <label className="field-label">{t("opt_s3_access_key_label")}</label>
                              <input
                                className="field-input mono"
                                value={c?.accessKeyId ?? ""}
                                onChange={(e) => setS({ accessKeyId: e.target.value })}
                                autoComplete="off"
                                spellCheck={false}
                              />
                            </div>
                            <div className="field-group">
                              <label className="field-label">{t("opt_s3_secret_label")}</label>
                              <SecretField
                                value={c?.secretAccessKey ?? ""}
                                placeholder="••••••••"
                                sensitive
                                onChange={(v) => setS({ secretAccessKey: v })}
                              />
                            </div>
                            <div className="field-group">
                              <label className="field-label">{t("opt_s3_prefix_label")}</label>
                              <input
                                className="field-input mono"
                                value={c?.prefix ?? folderPathFor(settings?.compat_mode)}
                                onChange={(e) => setS({ prefix: e.target.value })}
                                placeholder={folderPathFor(settings?.compat_mode)}
                                spellCheck={false}
                              />
                            </div>
                            <div className="field-switch">
                              <div>
                                <div className="row-label">{t("opt_s3_path_style_label")}</div>
                                <div className="row-desc">{t("opt_s3_path_style_desc")}</div>
                              </div>
                              <label className="toggle-wrap">
                                <input type="checkbox" className="toggle-input"
                                  checked={s3PathStyle(c)}
                                  onChange={(e) => setS({ pathStyle: e.target.checked })} />
                                <span className="toggle-track"><span className="toggle-thumb" /></span>
                              </label>
                            </div>
                            <InfoHint>
                              {target && !refused ? <>{syncingTo(`${target.bucketUrl}/${prefix ? `${prefix}/` : ""}`)} </> : null}
                              {p.noteKey ? t(p.noteKey) : null}
                            </InfoHint>
                          </div>
                        );
                      })()}

                      {/* Inside the panel, under the fields it checks. It tests what is in
                          the form rather than what is saved, and the form IS this panel, so
                          down here it sits with the inputs it validates instead of at the
                          bottom of the page next to an unrelated Save. */}
                      {isActive && (
                        <div className="card-test">
                          <button className="btn-secondary" onClick={testBackend} disabled={testing}>
                            {testing && <Loader2 size={12} className="spin" />}
                            {t("opt_test_connection")}
                          </button>
                          {testStatus && (
                            <span className={`test-result ${testStatus.ok ? "ok" : "fail"}`}>
                              {testStatus.ok ? <CheckCircle2 size={12} /> : <XCircle size={12} />}
                              {testStatus.message}
                            </span>
                          )}
                        </div>
                      )}
                            </div>
                          );
                        })()}
                      </Fragment>
                    );
                  });
                })()}
              </div>

              {/* Under the provider list, not on Advanced. The question encryption answers
                  is about the provider: can the place I just chose read this? That question
                  only exists because a provider was chosen, so it belongs beside it, and the
                  threat model differs per provider (your own Nextcloud versus Drive). It also
                  matches the order onboarding already walks: pick the storage, then decide
                  whether it can read your data. On Advanced it sat in a drawer with Feedback,
                  Debug mode and About, which undersold one of the reasons to use Kesonode. */}
              <div className="settings-section">
                <div className="settings-card-head">{t("opt_encryption_section")}</div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("common_e2ee")}</div>
                      <div className="row-desc">{t("opt_e2ee_desc")}</div>
                    </div>
                  </div>
                  <label className="toggle-wrap">
                    <input type="checkbox" className="toggle-input"
                      checked={settings.encryption_enabled}
                      onChange={(e) => {
                        const next = e.target.checked;
                        // Turning E2EE OFF is a downgrade — the next sync re-uploads
                        // this device's data unencrypted. Require an explicit confirm
                        // (don't flip the toggle yet) so it can't be switched off by a
                        // stray click. Turning it on needs no confirm.
                        if (!next && (settings.encryption_passphrase ?? "").length > 0) {
                          setConfirmDisableEnc(true);
                        } else {
                          update({ encryption_enabled: next });
                        }
                      }} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
                {confirmDisableEnc && (
                  <div className="settings-row" style={{ paddingTop: 0 }}>
                    <div className="settings-row-left">
                      <div className="row-desc" style={{ color: "var(--danger)" }}>
                        {boldUnencrypted("opt_e2ee_disable_confirm")}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                      <button className="btn-secondary" type="button" onClick={() => setConfirmDisableEnc(false)}>
                        {t("opt_cancel")}
                      </button>
                      <button
                        className="btn-secondary"
                        type="button"
                        style={{ color: "var(--danger)", borderColor: "var(--danger)" }}
                        onClick={() => { update({ encryption_enabled: false }); setConfirmDisableEnc(false); }}
                      >
                        {t("opt_e2ee_turn_off")}
                      </button>
                    </div>
                  </div>
                )}
                {settings.encryption_enabled && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div>
                        <div className="row-label">{t("opt_passphrase_label")}</div>
                        <div className="row-desc">{t("opt_passphrase_desc")}</div>
                      </div>
                    </div>
                    <div style={{ width: 220 }}>
                      <SecretField
                        value={settings.encryption_passphrase ?? ""}
                        placeholder={t("opt_passphrase_placeholder")}
                        sensitive
                        onChange={(v) => update({ encryption_passphrase: v })}
                      />
                      {passTooShort && (
                        <div className="row-desc" style={{ marginTop: 4, color: "var(--danger)" }}>
                          {t("onb_pass_too_short", String(MIN_PASSPHRASE_LENGTH))}
                        </div>
                      )}
                      {needsPassConfirm && (
                        <div style={{ marginTop: 8 }}>
                          <PwInput
                            className="field-input mono"
                            value={passConfirm}
                            placeholder={t("opt_passphrase_confirm_placeholder")}
                            autoComplete="off"
                            onChange={(e) => setPassConfirm(e.target.value)}
                          />
                          {passMismatch ? (
                            <div className="row-desc" style={{ marginTop: 4, color: "var(--danger)" }}>
                              {t("onb_pass_mismatch")}
                            </div>
                          ) : (
                            <div className="row-desc" style={{ marginTop: 4, color: "var(--accent)", display: "flex", alignItems: "center", gap: 4 }}>
                              <CheckCircle2 size={12} style={{ flexShrink: 0 }} /> {t("opt_passphrase_match")}
                            </div>
                          )}
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => { const k = generateRecoveryKey(); setGenKey(k); update({ encryption_passphrase: k }); }}
                        style={{ marginTop: 8, display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--accent)", background: "none", border: "none", cursor: "pointer", padding: 0 }}>
                        <Key size={12} /> {t("common_generate_key")}
                      </button>
                      {genKey && (
                        <div className="row-desc" style={{ marginTop: 8, color: "var(--text-primary)" }}>
                          {t("opt_genkey_saved_warning")}
                          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
                            <code style={{ userSelect: "all", fontSize: 12, wordBreak: "break-all" }}>{genKey}</code>
                            <button type="button" title={t("opt_secret_copy")} onClick={() => navigator.clipboard?.writeText(genKey)}
                              style={{ background: "none", border: "none", cursor: "pointer", color: "var(--accent)", flexShrink: 0 }}>
                              <Copy size={12} />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                )}
                {settings.encryption_enabled && !settings.encryption_passphrase && (
                  <div className="settings-row" style={{ paddingTop: 0 }}>
                    <div className="settings-row-left">
                      <div className="row-desc" style={{ color: "var(--danger)" }}>
                        {t("opt_e2ee_no_passphrase")}
                      </div>
                    </div>
                  </div>
                )}
                {!settings.encryption_enabled && (
                  <div className="settings-row" style={{ background: "var(--warn-bg)" }}>
                    <div className="settings-row-left">
                      <AlertTriangle size={14} className="row-icon" style={{ color: "var(--warn-border)" }} />
                      <div className="row-desc" style={{ color: "var(--warn-text)" }}>
                        {boldUnencrypted("opt_e2ee_off_warning")}
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Folder layout decides where the files land, so it sits beside the
                  provider and encryption cards instead of in a drawer with Feedback
                  and About — the two answers belong to the same question. */}
              <div className="settings-section">
                <div className="settings-card-head">{t("opt_compat_section")}</div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_compat_mode_label")}</div>
                      <div className="row-desc">{t("opt_compat_mode_desc")}</div>
                    </div>
                  </div>
                </div>
                {([
                  { value: "upstream",   labelKey: "opt_compat_mode_upstream" },
                  { value: "isolated",   labelKey: "opt_compat_mode_isolated" },
                  { value: "standalone", labelKey: "opt_compat_mode_standalone" },
                ] as const).map(({ value, labelKey }) => (
                  <label key={value} className="settings-row radio-row">
                    <div className="settings-row-left">
                      <div><div className="row-label">{t(labelKey)}</div></div>
                    </div>
                    <input type="radio" name="compat" className="radio-input"
                      value={value} checked={(settings.compat_mode ?? "upstream") === value}
                      onChange={() => update({ compat_mode: value })} />
                    <span className="radio-circle" aria-hidden="true" />
                  </label>
                ))}
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_compat_folder_label")}</div>
                      <div className="row-desc">{t("opt_compat_folder_desc")}</div>
                    </div>
                  </div>
                  <span className="mono-value">{folderPathFor(settings.compat_mode)}</span>
                </div>
              </div>

            </div>
          )}

          {/* ── DATA TYPES ── */}
          {activeNav === "data" && (
            <div className="section-wrap">
              <h1 className="page-title">{t("opt_data_head")}</h1>
              <p className="page-subtitle">{t("opt_data_head_sub")}</p>

              <div className="settings-section">
                <div className="settings-card-head">{t("opt_data_section")}</div>
                {DATA_TYPES.map((type) => {
                  // Not implemented by this browser: keep the row, drop the switch, and
                  // put the reason where the description was. A dead toggle that springs
                  // back is the one outcome this must never produce again.
                  const off = availability[type]?.state === "unsupported";
                  const needsPerm = settings.enabled_types.includes(type)
                    && availability[type]?.state === "needs-permission";
                  // Shown on either version of the warning row: a failed Grant access
                  // still has to leave a way to try again.
                  const grantBtn = needsPerm ? (
                    <button type="button" className="btn-secondary" style={{ marginLeft: 8 }}
                      onClick={() => void grantDataTypePermission(type)}>
                      {t("opt_cfg_import_auth_btn")}
                    </button>
                  ) : null;
                  return (
                    <div key={type} className={`settings-row${off ? " is-unavailable" : ""}`}>
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">{t(`datatype_${type}`)}</div>
                          <div className="row-desc">
                            {off ? unsupportedReason(type) : t(`datatype_${type}_desc`)}
                          </div>
                          {/* Switched on, browser can do it, permission gone. Browsers let
                              you revoke an optional permission from their own extension
                              settings and tell the extension nothing, so this type would
                              otherwise sit here looking enabled and sync nothing at all. */}
                          {needsPerm && typeError?.type !== type && (
                            <div className="error-row" role="alert">
                              <AlertTriangle size={12} /> {t("opt_data_permission_lost")}
                              {grantBtn}
                            </div>
                          )}
                          {typeError?.type === type && (
                            <div className="error-row" role="alert">
                              <AlertTriangle size={12} /> {typeError.message}
                              {grantBtn}
                            </div>
                          )}
                        </div>
                      </div>
                      {!off && (
                        <label className="toggle-wrap">
                          <input type="checkbox" className="toggle-input"
                            checked={settings.enabled_types.includes(type)}
                            onChange={() => toggleDataType(type)} />
                          <span className="toggle-track"><span className="toggle-thumb" /></span>
                        </label>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Bookmarks this device keeps to itself (#54), for an extension that keeps a huge
                  folder of its own. Off unless asked for: the tree only opens behind the
                  switch, and switching it off again puts everything back into the sync. */}
              {availability.bookmarks?.state !== "unsupported" && (() => {
                const excluded = settings.excluded_bookmarks ?? [];
                const shown = excludeOpen ?? excluded.length > 0;
                return (
                  <div className="settings-section">
                    <div className="settings-card-head">{t("datatype_bookmarks")}</div>
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">{t("bm_exclude_label")}</div>
                          <div className="row-desc">{t("bm_exclude_desc")}</div>
                        </div>
                      </div>
                      <label className="toggle-wrap">
                        <input type="checkbox" className="toggle-input" checked={shown}
                          aria-label={t("bm_exclude_label")}
                          onChange={(e) => {
                            setExcludeOpen(e.target.checked);
                            if (!e.target.checked) update({ excluded_bookmarks: [] });
                          }} />
                        <span className="toggle-track"><span className="toggle-thumb" /></span>
                      </label>
                    </div>
                    {shown && (
                      <div style={{ padding: "0 var(--sp-xl) var(--sp-xl)" }}>
                        <BookmarkExclusionTree value={excluded} onChange={(next) => update({ excluded_bookmarks: next })} />
                        <InfoHint>{t("bm_exclude_hint")}</InfoHint>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Bookmark cleanup: duplicates are found from the local tree, dead links
                  only when the network check is asked for. Nothing is removed until the
                  user ticks the rows and confirms, because these are real deletions. */}
              {availability.bookmarks?.state !== "unsupported" && (
                <div className="settings-section">
                  <div className="settings-card-head">
                    {t("opt_cleanup_section")}
                    <span className="head-sub">{t("opt_cleanup_section_sub")}</span>
                  </div>
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div>
                        <div className="row-label">{t("opt_cleanup_scan_label")}</div>
                        <div className="row-desc">{t("opt_cleanup_scan_desc")}</div>
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
                      <label className="toggle-wrap" title={t("opt_cleanup_dead_label")}>
                        <input type="checkbox" className="toggle-input" checked={cleanupDead}
                          aria-label={t("opt_cleanup_dead_label")}
                          onChange={(e) => setCleanupDead(e.target.checked)} />
                        <span className="toggle-track"><span className="toggle-thumb" /></span>
                      </label>
                      <button className="btn-secondary" onClick={() => void scanCleanup(cleanupDead)} disabled={cleanupBusy}>
                        {cleanupBusy ? <Loader2 size={12} className="spin" /> : <ListChecks size={12} />}
                        {" "}{t("opt_cleanup_scan")}
                      </button>
                    </div>
                  </div>
                  <div className="settings-row" style={{ marginTop: -6 }}>
                    <div className="settings-row-left">
                      <div className="row-desc">{t("opt_cleanup_dead_desc")}</div>
                    </div>
                  </div>
                  {cleanupMsg && (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div className="row-desc">{cleanupMsg}</div>
                      </div>
                    </div>
                  )}
                  {cleanup && (
                    <>
                      <div className="settings-row">
                        <div className="settings-row-left">
                          <div className="row-desc">
                            {t("opt_cleanup_summary", [
                              String(cleanup.scanned),
                              String(cleanup.duplicates.length),
                              String(cleanup.dead.length),
                            ])}
                          </div>
                        </div>
                      </div>
                      {cleanup.dead_checked && (cleanup.dead_unchecked ?? 0) > 0 && (
                        <div className="settings-row" style={{ marginTop: -6 }}>
                          <div className="settings-row-left">
                            <div className="row-desc">
                              {t("opt_cleanup_dead_cap", String(cleanup.dead_probed ?? 0))}
                            </div>
                          </div>
                        </div>
                      )}
                      {cleanupIds.length > 0 && (
                        <>
                          <div className="settings-row">
                            <div className="settings-row-left">
                              <div className="row-desc">{t("opt_cleanup_select_all")}</div>
                            </div>
                            <label className="toggle-wrap">
                              <input type="checkbox" className="toggle-input" checked={allCleanupSelected}
                                aria-label={t("opt_cleanup_select_all")}
                                onChange={() => setCleanupSelected(allCleanupSelected ? new Set() : new Set(cleanupIds))} />
                              <span className="toggle-track"><span className="toggle-thumb" /></span>
                            </label>
                          </div>
                          {/* A scan can return hundreds of rows (the dead-link probe alone
                              caps at 300); the results scroll inside the card, not the page. */}
                          <div className="list-scroll">
                          {cleanup.duplicates.map((group) => (
                            <div key={group.url} className="settings-row" style={{ alignItems: "flex-start" }}>
                              <div className="settings-row-left" style={{ minWidth: 0 }}>
                                <div style={{ minWidth: 0 }}>
                                  <div className="row-label" title={group.url} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {group.url}
                                  </div>
                                  {group.items.map((item) => (
                                    <label key={item.id} style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 6, minWidth: 0 }}>
                                      <input type="checkbox" checked={cleanupSelected.has(item.id)}
                                        onChange={() => toggleCleanup(item.id)} />
                                      <span className="row-desc" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                        <bdi>{item.title || group.url}</bdi>
                                        {item.folder ? ` · ${item.folder}` : ""}
                                      </span>
                                    </label>
                                  ))}
                                </div>
                              </div>
                            </div>
                          ))}
                          {cleanup.dead.map((link) => (
                            <div key={link.id} className="settings-row" style={{ alignItems: "flex-start" }}>
                              <div className="settings-row-left" style={{ minWidth: 0 }}>
                                <label style={{ display: "flex", gap: 8, alignItems: "center", minWidth: 0 }}>
                                  <input type="checkbox" checked={cleanupSelected.has(link.id)}
                                    onChange={() => toggleCleanup(link.id)} />
                                  <span className="row-desc" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={link.url}>
                                    <bdi>{link.title || link.url}</bdi>
                                    {link.status ? ` · HTTP ${link.status}` : ""}
                                  </span>
                                </label>
                              </div>
                            </div>
                          ))}
                          </div>
                          <div className="settings-row">
                            <div className="settings-row-left">
                              <div className="row-desc">{plural("opt_cleanup_selected", cleanupSelected.size)}</div>
                            </div>
                            <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                              {cleanupConfirm && (
                                <button className="btn-secondary" onClick={() => setCleanupConfirm(false)}
                                  disabled={cleanupBusy}>{t("opt_cancel")}</button>
                              )}
                              <button className="btn-secondary"
                                style={{ color: "var(--danger)", borderColor: "var(--danger)" }}
                                onClick={() => void applyCleanup()}
                                disabled={!cleanupSelected.size || cleanupBusy}>
                                {cleanupBusy ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
                                {" "}{cleanupConfirm ? t("opt_cleanup_confirm") : t("opt_cleanup_apply")}
                              </button>
                            </div>
                          </div>
                        </>
                      )}
                      {cleanupIds.length === 0 && (
                        <div className="settings-row">
                          <div className="settings-row-left">
                            <div className="row-desc">{t("opt_cleanup_none")}</div>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Off by default: pinned tabs are usually a device's own app tabs, whose
                  addresses drift, so a restore opened them again beside the ones pinned
                  here. The popup's count follows the same switch (lib/session-restore). */}
              {settings.enabled_types.includes("sessions") && (
              <div className="settings-section">
                <div className="settings-card-head">{t("datatype_sessions")}</div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_restore_pinned_label")}</div>
                      <div className="row-desc">{t("opt_restore_pinned_desc")}</div>
                    </div>
                  </div>
                  <label className="toggle-wrap">
                    <input type="checkbox" className="toggle-input"
                      checked={!!settings.restore_pinned_tabs}
                      aria-label={t("opt_restore_pinned_label")}
                      onChange={(e) => update({ restore_pinned_tabs: e.target.checked })} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
                {/* Open tabs carry their groups wherever the browser has them; this row adds
                    the names and colours. Shown only where tabGroups can be asked for at all,
                    so a browser without it never sees a switch that can only fail. */}
                {groupNames.askable && (
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_tab_groups_label")}</div>
                      <div className="row-desc">{t("opt_tab_groups_desc")}</div>
                      {groupNamesError && (
                        <div className="error-row" role="alert">
                          <AlertTriangle size={12} /> {t("opt_tab_groups_denied")}
                        </div>
                      )}
                    </div>
                  </div>
                  <label className="toggle-wrap">
                    <input type="checkbox" className="toggle-input"
                      checked={groupNames.granted}
                      aria-label={t("opt_tab_groups_label")}
                      onChange={() => void toggleGroupNames()} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
                )}
              </div>
              )}

              {/* Device-local open-tab snapshots (P1). They never travel through a
                  SyncPacket: this is working state the sync keeps on the device that has
                  the tabs, so a crash or a closed window leaves a way back. */}
              {availability.sessions?.state !== "unsupported" && (
                <div className="settings-section">
                  <div className="settings-card-head">
                    {t("opt_autosave_section")}
                    <span className="head-sub">{t("opt_autosave_section_sub")}</span>
                  </div>
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div>
                        <div className="row-label">{t("opt_autosave_enable_label")}</div>
                        <div className="row-desc">{t("opt_autosave_enable_desc")}</div>
                      </div>
                    </div>
                    <label className="toggle-wrap">
                      <input type="checkbox" className="toggle-input"
                        checked={settings.session_autosave_enabled !== false}
                        onChange={(e) => update({ session_autosave_enabled: e.target.checked })} />
                      <span className="toggle-track"><span className="toggle-thumb" /></span>
                    </label>
                  </div>
                  {autosaveMsg && (
                    <div className="settings-row">
                      <div className="settings-row-left"><div className="row-desc">{autosaveMsg}</div></div>
                    </div>
                  )}
                  {autosavedLoad === "loading" ? (
                    <div className="settings-row">
                      <div className="settings-row-left"><div className="row-desc">{t("opt_snap_loading")}</div></div>
                    </div>
                  ) : autosavedLoad !== "ok" ? (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div className="error-row" role="alert"><AlertTriangle size={12} /> {autosavedLoad}</div>
                      </div>
                    </div>
                  ) : autosaved.length === 0 ? (
                    <div className="settings-row">
                      <div className="settings-row-left"><div className="row-desc">{t("opt_autosave_empty")}</div></div>
                    </div>
                  ) : (
                    <>
                      <div className="settings-row">
                        <div className="settings-row-left" style={{ minWidth: 0 }}>
                          <input className="field-input-inline" dir="auto" type="search"
                            value={autosaveQuery}
                            onChange={(e) => setAutosaveQuery(e.target.value)}
                            placeholder={t("opt_autosave_search")}
                            aria-label={t("opt_autosave_search")}
                            style={{ width: "100%" }} />
                        </div>
                      </div>
                      {visibleAutosaved.length === 0 ? (
                        <div className="settings-row">
                          <div className="settings-row-left"><div className="row-desc">{t("opt_autosave_search_empty")}</div></div>
                        </div>
                      ) : (
                        <div className="list-scroll">
                        {visibleAutosaved.map((session) => (
                    <div key={session.id} className="settings-row" style={{ alignItems: "flex-start" }}>
                      <div className="settings-row-left" style={{ minWidth: 0 }}>
                        <div style={{ minWidth: 0 }}>
                          <div className="row-label">
                            {session.label ? <bdi>{session.label}</bdi> : t("opt_autosave_unnamed")}
                          </div>
                          <div className="row-desc">
                            {new Date(session.saved_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
                            {" · "}{plural("popup_tabs", session.tabs.length)}
                          </div>
                          {autosaveOpen === session.id && (
                            <div className="tab-scroll" style={{ marginTop: 6 }}>
                              {session.tabs.map((tab, index) => {
                                const key = `${session.id}:${index}`;
                                return (
                                  <label key={key} style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 4, minWidth: 0 }}>
                                    <input type="checkbox" checked={autosaveSelected.has(key)}
                                      onChange={() => setAutosaveSelected((prev) => {
                                        const next = new Set(prev);
                                        if (next.has(key)) next.delete(key);
                                        else next.add(key);
                                        return next;
                                      })} />
                                    <span className="row-desc" title={tab.url}
                                      style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                      {tab.title ? <bdi>{tab.title}</bdi> : tab.url}
                                    </span>
                                  </label>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                        <button className="btn-secondary"
                          onClick={() => {
                            setAutosaveOpen(autosaveOpen === session.id ? null : session.id);
                            setAutosaveSelected(new Set());
                          }}>
                          {autosaveOpen === session.id ? t("opt_autosave_collapse") : t("opt_autosave_choose")}
                        </button>
                        {autosaveOpen === session.id ? (
                          <button className="btn-secondary" disabled={autosaveBusy !== null}
                            onClick={() => {
                              const urls = session.tabs
                                .filter((_, index) => autosaveSelected.has(`${session.id}:${index}`))
                                .map((tab) => tab.url);
                              if (urls.length) void restoreAutosave(session, urls);
                            }}>
                            {autosaveBusy === session.id ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
                            {" "}{t("opt_autosave_restore_selected")}
                          </button>
                        ) : (
                          <button className="btn-secondary" disabled={autosaveBusy !== null}
                            onClick={() => void restoreAutosave(session)}>
                            {autosaveBusy === session.id ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
                            {" "}{t("popup_restore")}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Nothing to configure when the browser has no history API — the row above
                  already explains why, and a live "days to sync" slider under it would
                  only suggest the feature is one setting away. */}
              {availability.history?.state !== "unsupported" && (
              <div className="settings-section">
                <div className="settings-card-head">{t("datatype_history")}</div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_history_days_label")}</div>
                      <div className="row-desc">{t("opt_history_days_desc")}</div>
                    </div>
                  </div>
                  <div className="slider-wrap">
                    <input type="range" min={7} max={365} step={1}
                      value={settings.history_days_limit}
                      onChange={(e) => update({ history_days_limit: Number(e.target.value) })}
                      className="slider" />
                    <span className="slider-val">{t("opt_history_days_value", String(settings.history_days_limit))}</span>
                  </div>
                </div>
                {/* Nothing said this anywhere, and it makes a working sync look broken: a
                    user checks yesterday on the receiving machine, finds nothing, and
                    concludes the history never arrived. Chrome's history.addUrl takes no
                    visit time (Firefox's does, and we pass it), so on Chromium the arriving
                    page can only be stamped with the moment it arrived. */}
                <InfoHint>{t("opt_history_hint")}</InfoHint>
              </div>
              )}

              {missingExtensions.length > 0 && (
                <>
                  <div className="settings-section">
                    <div className="settings-card-head">{t("opt_missing_ext_head", String(missingExtensions.length))}</div>
                    {missingExtensions.map((ext) => (
                      <div key={ext.id} className="settings-row">
                        <div className="settings-row-left">
                          <Puzzle size={16} className="row-icon" />
                          <div>
                            <div className="row-label">
                              <bdi>{ext.name}</bdi>{" "}
                              <span className="row-desc">{t("opt_ext_from", STORE_NAME[inferStore(ext)])}</span>
                            </div>
                            {ext.description && <div className="row-desc" dir="auto">{ext.description.slice(0, 80)}</div>}
                          </div>
                        </div>
                        <a href={installOrSearchUrl(ext, currentStore())} target="_blank" rel="noreferrer" className="btn-install">
                          {inferStore(ext) === currentStore() ? t("opt_ext_install") : t("opt_ext_find")}
                        </a>
                      </div>
                    ))}
                  </div>
                </>
              )}

              <div className="notice-warn">
                <AlertTriangle size={14} />
                <div>
                  <strong>{t("opt_no_password_title")}</strong>{" "}
                  {t("opt_no_password_body")}{" "}
                  {passwordManagers()}
                </div>
              </div>

            </div>
          )}

          {/* ── DEVICE ── */}
          {activeNav === "device" && (
            <div className="section-wrap">
              <h1 className="page-title">{t("opt_device_head")}</h1>
              <p className="page-subtitle">{t("opt_device_head_sub")}</p>

              <div className="settings-section">
                <div className="settings-card-head">{t("opt_identity_section")}</div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_device_name_label")}</div>
                      <div className="row-desc">{t("opt_device_name_desc")}</div>
                    </div>
                  </div>
                  <input className="field-input-inline" dir="auto"
                    value={settings.device_label}
                    onChange={(e) => update({ device_label: e.target.value })}
                    placeholder={t("opt_device_name_placeholder")} />
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_device_id_label")}</div>
                      <div className="row-desc">{t("opt_device_id_desc")}</div>
                    </div>
                  </div>
                  <span className="mono-value">{settings.device_id.slice(0, 16)}…</span>
                </div>
              </div>

              {/* Replaces the "Devices: 3" and "Peer sessions" tiles. A count answered the
                  wrong question: with two Windows laptops both on Brave, knowing there are
                  three of them doesn't tell you WHICH is which, and that is exactly what
                  cost half a day on a field report. */}
              <div className="settings-section">
                <div className="settings-card-head">
                  {t("opt_devices_section")}
                  <span className="head-sub">{t("opt_devices_section_sub")}</span>
                </div>
                {forgetResult && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div className="row-desc">
                        {plural("opt_forget_result", forgetResult.removed, [String(forgetResult.removed), isolate(forgetResult.label)])}
                      </div>
                    </div>
                    <button className="btn-secondary" style={{ flexShrink: 0 }}
                      onClick={() => setForgetResult(null)}>{t("opt_dismiss")}</button>
                  </div>
                )}
                {devicesError && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div className="row-desc" style={{ color: "var(--danger)" }}>
                        {t("opt_devices_error", devicesError)}
                        {!devicesError.startsWith(PERMISSION_LOST_PREFIX) && <> {t("opt_error_check_connection")}</>}
                      </div>
                    </div>
                  </div>
                )}
                {devices === null && !devicesError && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div className="row-desc"><Loader2 size={12} className="spin" /> {t("opt_devices_loading")}</div>
                    </div>
                  </div>
                )}
                {devices?.length === 0 && !devicesError && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div className="row-desc">{t("opt_devices_empty")}</div>
                    </div>
                  </div>
                )}
                {devices?.map((d) => (
                  <Fragment key={d.device_id}>
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">
                            {d.label != null ? <bdi>{d.label}</bdi> : t("opt_device_unnamed", d.device_id.slice(0, 8))}
                            {/* The 8-char id, next to the name rather than inside it. It is
                                what a restore point's name ends with, so this is the row that
                                answers "which device made 451dbeb9". Kept out of the label
                                itself: the label is the user's words, and a machine half
                                glued onto it survived every edit. */}
                            {d.label != null && !d.label.includes(d.device_id.replace(/-/g, "").slice(0, 8))
                              && <span className="device-short-id">{d.device_id.replace(/-/g, "").slice(0, 8)}</span>}
                            {/* What the device runs, from its own packets (#10). It tells the
                                Chrome build and the Firefox build on one machine apart; two
                                identical machines it cannot, which the time below does. */}
                            {d.browser && <span className="device-browser">{browserText(d.browser)}</span>}
                            {d.isSelf && <span className="badge-active" style={{ marginLeft: 8 }}>{t("opt_this_device")}</span>}
                            {isDormant(d.lastSeen, d.isSelf, Date.now()) && <span className="badge-quiet">{t("opt_device_dormant")}</span>}
                          </div>
                          <div className="row-desc">
                            {typeList(d.types)}
                            {/* "39 days ago" is what tells a ghost from a live device at a
                                glance; the exact time stays one hover away. */}
                            {d.lastSeen && <> <span title={new Date(d.lastSeen).toLocaleString()}>
                              {t("opt_last_upload_ago", relativeTime(d.lastSeen, Date.now(), catalogueLocale()))}
                            </span></>}
                          </div>
                          {/* A mark, never an action: the files are in the user's own storage,
                              so Forget stays theirs to press (#10, open question 3). */}
                          {isDormant(d.lastSeen, d.isSelf, Date.now()) && (
                            <div className="row-desc">{plural("opt_device_dormant_note", DORMANT_DEVICE_DAYS)}</div>
                          )}
                        </div>
                      </div>
                      {/* No trash can. The icon did more of the work than the word did: a bin
                          next to "Forget" reads as "your bookmarks are about to go", when what
                          goes is a few files in your own storage folder. */}
                      {!d.isSelf && confirmForget !== d.device_id && (
                        <button className="btn-secondary" disabled={forgetting !== null}
                          onClick={() => setConfirmForget(d.device_id)}>
                          {forgetting === d.device_id && <Loader2 size={12} className="spin" />} {t("opt_forget")}
                        </button>
                      )}
                    </div>
                    {/* The confirm carries the facts, because this is where the decision is
                        made — a line in the section header above is read once, if at all. */}
                    {confirmForget === d.device_id && (
                      <div className="settings-row">
                        <div className="settings-row-left">
                          <div className="row-desc">
                            {plural("opt_forget_confirm", d.types.length, [String(d.types.length), typeList(d.types)])}
                          </div>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                          <button className="btn-secondary" onClick={() => setConfirmForget(null)}>{t("opt_cancel")}</button>
                          <button className="btn-secondary" style={{ color: "var(--danger)" }}
                            onClick={() => void forgetDevice(d.device_id, d.label ?? t("opt_that_device"))}>
                            {t("opt_forget_it")}
                          </button>
                        </div>
                      </div>
                    )}
                  </Fragment>
                ))}
              </div>

              <div className="settings-section">
                <div className="settings-card-head">{t("opt_behavior_section")}</div>
                {/* The popup's pause holds both toggles below without changing them (#89),
                    so they would read "on" while nothing syncs on its own. Say so here. */}
                {settings.sync_paused && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div><div className="row-label">{t("opt_paused_label")}</div><div className="row-desc">{t("opt_paused_desc")}</div></div>
                    </div>
                    <button className="btn-secondary" onClick={() => void resumeSync()}>{t("popup_resume")}</button>
                  </div>
                )}
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div><div className="row-label">{t("opt_sync_on_change_label")}</div><div className="row-desc">{t("opt_sync_on_change_desc")}</div></div>
                  </div>
                  <label className="toggle-wrap">
                    {/* Disabled while paused: they keep showing what comes back when sync
                        is turned on again, but cannot claim to be running meanwhile. */}
                    <input type="checkbox" className="toggle-input" checked={settings.sync_on_change ?? true}
                      disabled={!!settings.sync_paused}
                      onChange={(e) => update({ sync_on_change: e.target.checked })} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div><div className="row-label">{t("opt_auto_sync_label")}</div><div className="row-desc">{t("opt_auto_sync_desc")}</div></div>
                  </div>
                  <label className="toggle-wrap">
                    <input type="checkbox" className="toggle-input" checked={settings.auto_sync}
                      disabled={!!settings.sync_paused}
                      onChange={(e) => update({ auto_sync: e.target.checked })} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div><div className="row-label">{t("opt_notifications_label")}</div><div className="row-desc">{t("opt_notifications_desc")}</div></div>
                  </div>
                  <label className="toggle-wrap">
                    <input type="checkbox" className="toggle-input" checked={settings.notifications_enabled}
                      onChange={(e) => update({ notifications_enabled: e.target.checked })} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
                {/* On unless turned off. The worker rebuilds the menu when this changes;
                    the popup's paper plane stays either way. Not shown where the browser
                    has no context menus (Firefox for Android). */}
                {hasContextMenus && (
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div><div className="row-label">{t("opt_send_menu_label")}</div><div className="row-desc">{t("opt_send_menu_desc")}</div></div>
                  </div>
                  <label className="toggle-wrap">
                    <input type="checkbox" className="toggle-input" checked={sendContextMenuOn(settings)}
                      aria-label={t("opt_send_menu_label")}
                      onChange={(e) => update({ send_context_menu: e.target.checked })} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
                )}
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div><div className="row-label">{t("opt_interval_label")}</div><div className="row-desc">{t("opt_interval_desc")}</div></div>
                  </div>
                  <div className="slider-wrap">
                    <input type="range" min={30} max={600} step={30}
                      value={settings.sync_interval_seconds}
                      onChange={(e) => update({ sync_interval_seconds: Number(e.target.value) })}
                      className="slider" />
                    <span className="slider-val">{t("opt_interval_value", String(settings.sync_interval_seconds))}</span>
                  </div>
                </div>
              </div>

              <div className="settings-section" id="baseline-card">
                <div className="settings-card-head">
                  {t("opt_baseline_label")}
                  <span className="head-sub">{t("opt_baseline_desc")}</span>
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      {/* A caption, not part of the value: the buttons to the right are an
                          action that has NOT run yet. Without "current" the two halves read
                          as one contradiction — "Not set" beside "set this browser". */}
                      <div className="row-caption">{t("opt_baseline_current")}</div>
                      <div className="row-label">{baselineCardValue}</div>
                      {!baselineBusy && baselineNote && <div className="row-desc">{baselineNote}</div>}
                      {/* A failed read keeps its diagnostic here, the way the device list
                          does: the sentence above says what it means, this says why. */}
                      {baselineLoad !== "loading" && baselineLoad !== "ok" && (
                        <div className="row-desc" style={{ color: "var(--danger)" }}>{baselineLoad}</div>
                      )}
                      {/* The outcome has to be SAID: the marker lives in the storage and
                          the reply can carry a refused delete or a failed restore point. */}
                      {baselineMsg && <div className="row-desc" style={{ color: baselineMsgColor }}>{baselineMsg}</div>}
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                    {baselineConfirmKind === "set" ? (
                      <>
                        <button className="btn-secondary" onClick={() => { setBaselineConfirm(null); setBaselineMsg(null); }} disabled={baselineBusy}>
                          {t("opt_cancel")}
                        </button>
                        <button className="btn-secondary" style={{ color: "var(--accent)", borderColor: "var(--accent)" }}
                          onClick={setBaselineHere} disabled={baselineBusy}>
                          {baselineBusy ? <Loader2 size={12} className="spin" /> : <Star size={12} />} {baselineBusy ? t("opt_baseline_busy") : t("opt_baseline_set_confirm")}
                        </button>
                      </>
                    ) : baselineConfirmKind === "clear" ? (
                      <>
                        <button className="btn-secondary" onClick={() => { setBaselineConfirm(null); setBaselineMsg(null); }} disabled={baselineBusy}>
                          {t("opt_cancel")}
                        </button>
                        <button className="btn-secondary" style={{ color: "var(--danger)" }}
                          onClick={clearBaselineHere} disabled={baselineBusy}>
                          {baselineBusy ? <Loader2 size={12} className="spin" /> : null} {baselineBusy ? t("opt_baseline_busy") : t("opt_baseline_clear_confirm")}
                        </button>
                      </>
                    ) : (
                      <>
                        {baselineReady && (!baselineMine || baseline?.stale || baselineFromOlderBuild) && (
                          <button className="btn-secondary" disabled={baselineBusy}
                            onClick={() => { setBaselineMsg(null); setBaselineConfirm("set"); }}>
                            <Star size={12} /> {baselineMine && baselineFromOlderBuild ? t("opt_baseline_reset") : t("opt_baseline_set")}
                          </button>
                        )}
                        {baselineReady && baseline?.marker && (
                          <button className="btn-secondary" disabled={baselineBusy}
                            onClick={() => { setBaselineMsg(null); setBaselineConfirm("clear"); }}>
                            {t("opt_baseline_clear")}
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
                {/* The confirmation is a distinct, tinted block — a pending operation, not
                    a second reading of the status above. It stays put while the request is
                    in flight so the card never appears to revert to "not set". */}
                {baselineConfirmKind && (
                  <div className="settings-row" style={{ background: "var(--warn-bg)" }}>
                    <div className="settings-row-left">
                      <AlertTriangle size={14} className="row-icon" style={{ color: "var(--warn-border)" }} />
                      <div>
                        {!baselineBusy && (
                          <div className="row-desc" style={{ color: "var(--warn-text)", fontWeight: 600 }}>
                            {t("opt_baseline_pending_hint")}
                          </div>
                        )}
                        <div className="row-desc" style={{ color: "var(--warn-text)" }}>
                          {baselineConfirmKind === "set" ? t("opt_baseline_confirm_set") : t("opt_baseline_confirm_clear")}
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div className="settings-section" id="direction-card">
                <div className="settings-card-head">
                  {t("opt_direction_label")}
                  <span className="head-sub">{t("opt_direction_desc")}</span>
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div className="row-desc">{t("opt_direction_hint")}</div>
                    {directionMsg && (
                      <div className="row-desc" role="alert" style={{ color: "var(--danger)" }}>
                        {directionMsg}
                      </div>
                    )}
                  </div>
                  <button
                    className="btn-secondary"
                    disabled={directionBusy}
                    onClick={() => void reaskDirection()}
                  >
                    {directionBusy ? <Loader2 size={12} className="spin" /> : <GitMerge size={12} />}
                    {t("opt_direction_reask")}
                  </button>
                </div>
              </div>

              <div className="settings-section">
                <div className="settings-card-head">{t("opt_conflict_section")}</div>
                {([
                  { value: "lww",           labelKey: "opt_conflict_lww",    descKey: "opt_conflict_lww_desc" },
                  { value: "prefer-local",  labelKey: "opt_conflict_local",  descKey: "opt_conflict_local_desc" },
                  { value: "prefer-remote", labelKey: "opt_conflict_remote", descKey: "opt_conflict_remote_desc" },
                  { value: "manual",        labelKey: "opt_conflict_manual", descKey: "opt_conflict_manual_desc" },
                ] as const).map(({ value, labelKey, descKey }) => (
                  <label key={value} className="settings-row radio-row">
                    <div className="settings-row-left">
                      <div><div className="row-label">{t(labelKey)}</div><div className="row-desc">{t(descKey)}</div></div>
                    </div>
                    {/* The real input stays, hidden, so this is still a radio GROUP to the
                        keyboard and to a screen reader: arrow keys move between options and
                        the name attribute ties them together. The circle beside it is the
                        same one the storage cards draw, which is what makes them match. The
                        native control was styled with accent-color alone, so it rendered
                        differently on every platform. */}
                    <input type="radio" name="conflict" className="radio-input"
                      value={value} checked={settings.conflict_strategy === value}
                      onChange={() => update({ conflict_strategy: value })} />
                    <span className="radio-circle" aria-hidden="true" />
                  </label>
                ))}
              </div>

              {/* Per-type overrides (P0). Empty = follow the setting above, which is what
                  every device did before this row existed, so an untouched map changes
                  nothing. Bookmarks can ask while history follows latest-wins. Sessions and
                  extensions are keyed per device (one slot per peer), so they have no
                  two-sided conflict for a strategy to resolve — offering them here was a
                  control that could never do anything. */}
              <div className="settings-section">
                <div className="settings-card-head">
                  {t("opt_conflict_types_section")}
                  <span className="head-sub">{t("opt_conflict_types_section_sub")}</span>
                </div>
                {DATA_TYPES.filter((type) => type === "bookmarks" || type === "history").map((type) => {
                  const specific = settings.conflict_strategies?.[type] ?? "";
                  return (
                    <div key={type} className="settings-row">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">{t(`datatype_${type}`)}</div>
                          <div className="row-desc">{t("opt_conflict_type_desc")}</div>
                        </div>
                      </div>
                      <select className="field-input-inline" value={specific}
                        aria-label={t(`datatype_${type}`)}
                        onChange={(e) => {
                          const next = { ...(settings.conflict_strategies ?? {}) };
                          if (e.target.value) {
                            next[type] = e.target.value as SyncSettings["conflict_strategy"];
                          } else {
                            delete next[type];
                          }
                          update({ conflict_strategies: next });
                        }}>
                        <option value="">{t("opt_conflict_type_global")}</option>
                        <option value="lww">{t("opt_conflict_lww")}</option>
                        <option value="prefer-local">{t("opt_conflict_local")}</option>
                        <option value="prefer-remote">{t("opt_conflict_remote")}</option>
                        <option value="manual">{t("opt_conflict_manual")}</option>
                      </select>
                    </div>
                  );
                })}
              </div>

              {/* ── Conflicts (#35) ──
                  Right after the strategy that produced them: choosing "manual" and
                  answering a manual conflict are one task, so they live together. The
                  popup's Resolve button deep-links here. */}
              <ConflictsSection
                conflicts={syncState?.pending_conflicts ?? []}
                onResolved={async () => {
                  const after = await request({ type: "GET_STATE" });
                  if (after.ok && after.res.type === "STATE") setSyncState(after.res.payload);
                }}
              />

              <div className="settings-section">
                <div className="settings-card-head">{t("opt_safety_section")}</div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_bulk_delete_label")}</div>
                      <div className="row-desc">{t("opt_bulk_delete_desc")}</div>
                    </div>
                  </div>
                  <div className="slider-wrap">
                    <input type="range" min={50} max={95} step={5}
                      value={settings.bulk_delete_percent}
                      onChange={(e) => update({ bulk_delete_percent: Number(e.target.value) })}
                      className="slider" />
                    <span className="slider-val">{settings.bulk_delete_percent}%</span>
                  </div>
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_auto_snapshot_label")}</div>
                      <div className="row-desc">{t("opt_auto_snapshot_desc")}</div>
                    </div>
                  </div>
                  <label className="toggle-wrap">
                    <input type="checkbox" className="toggle-input"
                      checked={settings.auto_restore_point !== false}
                      onChange={(e) => update({ auto_restore_point: e.target.checked })} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_order_label")}</div>
                      <div className="row-desc">{t("opt_order_desc")}</div>
                    </div>
                  </div>
                  <select className="field-input-inline"
                    aria-label={t("opt_order_label")}
                    value={settings.bookmark_order_mode ?? "lww"}
                    onChange={(e) => update({ bookmark_order_mode: e.target.value as "lww" | "keep-local" | "browser" })}>
                    <option value="lww">{t("opt_order_lww")}</option>
                    <option value="keep-local">{t("opt_order_keep_local")}</option>
                    <option value="browser">{t("opt_order_browser")}</option>
                  </select>
                </div>
              </div>

              {/* Another guard against a peer wiping its tree: it belongs with the
                  bulk-delete threshold above, not in the tools drawer. */}
              <div className="settings-section">
                <div className="settings-card-head">{t("opt_guard_section")}</div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_guard_label")}</div>
                      <div className="row-desc">{t("opt_guard_desc")}</div>
                    </div>
                  </div>
                  <label className="toggle-wrap">
                    <input type="checkbox" className="toggle-input"
                      checked={settings.guard_enabled ?? true}
                      onChange={(e) => update({ guard_enabled: e.target.checked })} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
                {(settings.guard_enabled ?? true) && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div>
                        <div className="row-label">{t("opt_guard_cap_label")}</div>
                        <div className="row-desc">{t("opt_guard_cap_desc")}</div>
                      </div>
                    </div>
                    <div className="slider-wrap">
                      <input type="range" min={5} max={200} step={5}
                        value={settings.guard_cap ?? 20}
                        onChange={(e) => update({ guard_cap: Number(e.target.value) })} className="slider" />
                      <span className="slider-val">{settings.guard_cap ?? 20}</span>
                    </div>
                  </div>
                )}
              </div>

            </div>
          )}

          {/* ── STATISTICS ── */}
          {/* ── ACTIVITY ── */}
          {activeNav === "activity" && (() => {
            const shown = auditOnlyErrors ? audit.filter((e) => !e.ok) : audit;
            // Count the two apart. `!e.ok` lumps a deliberate skip in with a failure, so a
            // log made entirely of harmless notices announced itself as "143 with errors"
            // right above 143 yellow warning icons.
            const errorCount = audit.filter((e) => (e.level ?? (e.ok ? "ok" : "error")) === "error").length;
            const noticeCount = audit.filter((e) => e.level === "notice").length;
            // Tone and wording come from the same status the popup colours by, so the two
            // surfaces cannot disagree about whether the sync is healthy.
            const syncStatus = syncState?.status ?? "idle";
            const syncTone = syncStatus === "syncing" ? "busy"
              : syncStatus === "error" ? "bad"
              : syncStatus === "conflict" ? "warn"
              : syncStatus === "success" ? "ok" : "";
            // Unknown settings (still loading) must not dim every chip as if it were off.
            const enabledTypes: DataType[] | null = settings?.enabled_types ?? null;
            return (
              <div className="section-wrap">
                <h1 className="page-title">{t("opt_activity_head")}</h1>
                <p className="page-subtitle">{t("opt_activity_head_sub")}</p>

                <div className="settings-section">
                  <div className="settings-card-head">{t("opt_sync_activity_section")}</div>

                  {/* ── Is it working? ──
                      Nothing on this page answered that. The tiles below count what moved
                      and when it last happened, which reads as "something is happening" even
                      while every cycle fails, and the one place the failure WAS written was
                      the popup's banner — invisible to anyone sitting in Settings, which is
                      exactly where you go when sync looks wrong. */}
                  <div className="sync-bar">
                    <div className="sync-bar-main">
                      <span className={`sync-bar-dot ${syncTone}`} aria-hidden="true" />
                      <div className="sync-bar-text">
                        <div className="sync-bar-title">{t(`status_${syncStatus}`)}</div>
                        {syncStatus === "error" && syncState?.last_error && (
                          <div className="sync-bar-error">{syncState.last_error}</div>
                        )}
                      </div>
                    </div>
                    <div className="sync-bar-facts">
                      <div>
                        {/* Not "Last sync": that label is already on the tile below, where it
                            carries the exact moment. Here the question is freshness, so the
                            label says so and the two rows stop reading as a duplicate. */}
                        <div className="sync-fact-label">{t("opt_status_since_last_sync")}</div>
                        {/* Relative, with the exact moment on hover: "3 minutes ago" is the
                            question people actually have, and a clock time alone needs the
                            reader to do the subtraction. */}
                        <div
                          className="sync-fact-value"
                          title={syncState?.last_sync ? new Date(syncState.last_sync).toLocaleString() : undefined}
                        >
                          {syncState?.last_sync
                            ? relativeTime(syncState.last_sync, now, catalogueLocale())
                            : t("stream_never")}
                        </div>
                      </div>
                      <div>
                        <div className="sync-fact-label">{t("opt_status_next_sync")}</div>
                        {/* A parked worker still has a perfectly normal alarm time, so the
                            periodic answer alone claimed the next cycle would run. When a
                            cooldown/backoff is in force, say when auto sync resumes. */}
                        <div className="sync-fact-value" title={syncPausedUntil !== null ? t("opt_status_paused_hint") : undefined}>
                          {syncPausedUntil !== null
                            ? t("opt_status_paused", new Date(syncPausedUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }))
                            : nextSyncAt === null
                              ? t("opt_status_next_off")
                              : new Date(nextSyncAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* The direction card lives in the popup/onboarding. A person who lands
                      straight here (as in the "sync ran but nothing changed" report) saw
                      only counters and a restore point, with no hint that sync() returned
                      BEFORE the merge. Put the same unanswered question next to the
                      counters, with the one action that resolves it. */}
                  {syncState?.first_sync_pending && (
                    <div className="settings-row" role="status">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label" style={{ color: "var(--warn-text)" }}>
                            {t("popup_first_sync_notice")}
                          </div>
                          <div className="row-desc">{t("onb_direction_subtitle")}</div>
                          <div className="row-desc">{t("onb_direction_hint")}</div>
                        </div>
                      </div>
                      <button
                        className="btn-secondary"
                        style={{ color: "var(--warn-text)", borderColor: "var(--warn-text)", flexShrink: 0 }}
                        onClick={() => void browser.tabs.create({ url: browser.runtime.getURL("onboarding.html") })}
                      >
                        {t("popup_first_sync_cta")}
                      </button>
                    </div>
                  )}

                  {/* What has actually gone across, per type — ITEMS, not completed syncs
                      (this printed "extensions 682" for a browser with a few dozen). The
                      type switches are on another tab, so "why is history always 0" needed
                      somewhere to look. */}
                  <div className="sync-types">
                    <span className="sync-types-label" title={t("opt_status_totals_hint")}>{t("opt_status_totals")}</span>
                    {DATA_TYPES.map((type) => {
                      const on = enabledTypes === null || enabledTypes.includes(type);
                      return (
                        <span key={type} className={`sync-type ${on ? "" : "off"}`}>
                          {t(`datatype_${type}`)}
                          <b>{(syncState?.sync_totals?.[type] ?? 0).toLocaleString()}</b>
                        </span>
                      );
                    })}
                  </div>

                  {/* Which browser the group's bookmarks were aligned to. A one-time
                      "use this copy" answer is otherwise invisible afterwards, which made
                      it look like the choice had been ignored. Changing it lives in
                      Settings → This device, where the rest of the identity is. */}
                  <div className="sync-baseline">
                    <span className="sync-types-label">{t("opt_baseline_label")}</span>
                    <span className="sync-baseline-value">
                      {baselineValue}
                      {baselineNote && <span className="sync-baseline-note">{baselineNote}</span>}
                    </span>
                  </div>

                  <div className="stat-grid">
                    <div className="stat-tile"><div className="stat-value">{formatBytes(syncState?.bytes_transferred ?? 0)}</div><div className="stat-label">{t("opt_stat_transferred")}</div></div>
                    <div className="stat-tile"><div className="stat-value">{totalSyncRuns}</div><div className="stat-label">{t("opt_stat_runs")}</div></div>
                    <div className="stat-tile"><div className="stat-value stat-value-sm">{lastSyncLabel}</div><div className="stat-label">{t("opt_stat_last_sync")}</div></div>
                  </div>
                </div>

                {/* ── Blocked deletion ──
                    Shown only while one is pending. The popup banner has always sent
                    people here, but until now the only thing waiting for them was a log
                    line: the percentage slider tops out at 95%, so a peer clearing
                    nearly its whole tree stayed blocked at every setting and the
                    warning never cleared (#18). This is the way through it. */}
                {syncState?.recovery_notice && (
                  <div className="settings-section">
                    <div className="settings-card-head">
                      {t("opt_blocked_section")}
                      <span className="head-sub">{t("opt_blocked_section_sub")}</span>
                    </div>
                    <div className="settings-row">
                      <div className="settings-row-left">
                        {/* minWidth 0 lets a long address in the list below end in an
                            ellipsis instead of pushing the Apply button off the card. */}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          {/* "48 of your 49" is the number that decides this, and a bare
                              48 is not: a notice from an older build has no total, so it
                              falls back to the count it does have rather than to "of 0". */}
                          <div className="row-label">
                            {syncState.recovery_notice.local_total != null
                              ? plural("opt_blocked_headline", syncState.recovery_notice.blocked,
                                  [String(syncState.recovery_notice.blocked), String(syncState.recovery_notice.local_total)])
                              : plural("opt_blocked_count", syncState.recovery_notice.blocked)}
                          </div>
                          <div className="row-desc">
                            {syncState.recovery_notice.device_label
                              ? t("opt_blocked_from", isolate(syncState.recovery_notice.device_label))
                              : t("opt_blocked_from_unknown")}{" "}
                            {t("opt_blocked_saved")}
                          </div>
                          {/* A deletion under the cap on its own, held back for what other
                              devices removed here just before it (#41). Without this line
                              "10 of your 40" at a 60% limit reads as the guard misfiring. */}
                          {(syncState.recovery_notice.recent ?? 0) > 0 && (
                            <div className="row-desc">
                              {plural("opt_blocked_recent", syncState.recovery_notice.recent ?? 0)}
                            </div>
                          )}
                          {/* Which bookmarks, not only how many (#23): "did I mean this?" is
                              answered by recognizing them, or by not recognizing them, which
                              points at a different bug. These are the ones Apply removes. A
                              notice from an older build has no sample and shows no list. */}
                          <BookmarkList
                            items={syncState.recovery_notice.sample ?? []}
                            total={syncState.recovery_notice.blocked}
                          />
                        </div>
                      </div>
                      {confirmApply ? (
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                          <button className="btn-secondary" onClick={() => setConfirmApply(false)} disabled={applyBusy}>{t("opt_cancel")}</button>
                          <button className="btn-secondary" style={{ color: "var(--danger)", borderColor: "var(--danger)" }} onClick={applyBlockedDeletion} disabled={applyBusy}>
                            {applyBusy ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />} {t("opt_blocked_confirm_apply")}
                          </button>
                        </div>
                      ) : (
                        <button className="btn-secondary" style={{ flexShrink: 0 }} onClick={() => setConfirmApply(true)} disabled={applyBusy}>
                          <Trash2 size={12} /> {t("opt_blocked_apply")}
                        </button>
                      )}
                    </div>
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div className="row-desc">{t("opt_blocked_keep")}</div>
                      </div>
                    </div>
                    {applyMsg && (
                      <div className="settings-row">
                        <div className="settings-row-left">
                          <div className="error-row" role="alert"><AlertTriangle size={12} /> {applyMsg}</div>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* ── Restore points ── */}
                <div className="settings-section">
                  <div className="settings-card-head">
                    {t("opt_snapshots_section")}
                    <span className="head-sub">{t("opt_snapshots_section_sub")}</span>
                  </div>
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div>
                        <div className="row-label">{t("opt_snap_now_label")}</div>
                        <div className="row-desc">{t("opt_snap_now_desc")}</div>
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
                      {snapMsg && <span className="row-desc">{snapMsg}</span>}
                      <button className="btn-secondary" onClick={() => createSnapshot()} disabled={snapBusy}>
                        {snapBusy ? <Loader2 size={12} className="spin" /> : <Camera size={12} />} {t("opt_snap_create")}
                      </button>
                      <button className="btn-icon" aria-label={t("opt_snap_create_kept")} title={t("opt_snap_create_kept")}
                        onClick={() => createSnapshot(true)} disabled={snapBusy}>
                        <Pin size={12} />
                      </button>
                    </div>
                  </div>
                  {/* A short list built from this device's own records is not evidence that
                      the other devices' points are gone. Say which one this is. */}
                  {snapPartial && (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div className="row-desc"><AlertTriangle size={12} style={{ verticalAlign: "-2px", marginRight: 6 }} />{t("opt_snap_partial")}</div>
                      </div>
                    </div>
                  )}
                  {snapLoad === "loading" ? (
                    <div className="settings-row">
                      <div className="settings-row-left"><div className="row-desc">{t("opt_snap_loading")}</div></div>
                    </div>
                  ) : snapLoad !== "ok" ? (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div className="error-row" role="alert">
                          <AlertTriangle size={12} /> {t("opt_snap_error", snapLoad)}
                        </div>
                        <div className="row-desc">
                          {t("opt_snap_error_desc")}
                          {/* The permission message says what to do already, and where. */}
                          {!snapLoad.startsWith(PERMISSION_LOST_PREFIX) && <> {t("opt_error_check_connection")}</>}
                        </div>
                      </div>
                    </div>
                  ) : snapshots.length === 0 ? (
                    <div className="settings-row">
                      <div className="settings-row-left"><div className="row-desc">{t("opt_snap_empty")}</div></div>
                    </div>
                  ) : (
                    <div className="list-scroll">
                    {snapshots.map((s) => (
                    <div key={s.name} className="settings-row">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">
                            {snapshotDisplayName(s)}
                            {s.pinned && <span className="badge-active" style={{ marginLeft: 8 }}>{t("opt_snap_pin")}</span>}
                            {s.origin === "auto" && <span className="badge-quiet" style={{ marginLeft: 8 }}>{t("opt_snap_auto")}</span>}
                          </div>
                          {/* The default name already carries the device + short id, so the
                              supporting line adds the device only when the user named the
                              point — and otherwise keeps the exact time and size. A count
                              that cannot be read (e.g. no passphrase set yet) is simply
                              left out rather than shown as a bare "bookmarks". */}
                          <div className="row-desc">
                            {!snapshotIsUnnamed(s) && snapDevice(s) ? `${isolate(snapDevice(s))} · ` : ""}
                            {new Date(s.timestamp).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
                            {s.count != null ? ` · ${plural("opt_snap_count", s.count)}` : ""}
                          </div>
                        </div>
                      </div>
                      {renaming === s.name ? (
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                          <input className="field-input-inline" dir="auto" autoFocus
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void renameSnapshot(s.name);
                              if (e.key === "Escape") setRenaming(null);
                            }}
                            placeholder={t("opt_snap_rename_placeholder")} />
                          <button className="btn-secondary" onClick={() => setRenaming(null)} disabled={snapBusy}>{t("opt_cancel")}</button>
                          <button className="btn-secondary" onClick={() => renameSnapshot(s.name)} disabled={snapBusy}>
                            {snapBusy ? <Loader2 size={12} className="spin" /> : <Check size={12} />} {t("opt_snap_rename_save")}
                          </button>
                        </div>
                      ) : confirmRestore === s.name ? (
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                          <button className="btn-secondary" onClick={() => setConfirmRestore(null)} disabled={snapBusy}>{t("opt_cancel")}</button>
                          <button className="btn-secondary" style={{ color: "var(--accent)", borderColor: "var(--accent)" }} onClick={() => restoreSnapshot(s.name)} disabled={snapBusy}>
                            {snapBusy ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />} {t("opt_snap_confirm_restore")}
                          </button>
                        </div>
                      ) : confirmDelete === s.name ? (
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                          <button className="btn-secondary" onClick={() => setConfirmDelete(null)} disabled={snapBusy}>{t("opt_cancel")}</button>
                          <button className="btn-secondary" style={{ color: "var(--danger)", borderColor: "var(--danger)" }} onClick={() => deleteSnapshot(s.name)} disabled={snapBusy}>
                            {snapBusy ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />} {t("opt_snap_confirm_delete")}
                          </button>
                        </div>
                      ) : (
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                          <button className="btn-secondary" onClick={() => setConfirmRestore(s.name)} disabled={snapBusy}>
                            <RotateCcw size={12} /> {t("popup_restore")}
                          </button>
                          <button className="btn-icon" aria-label={t("opt_snap_rename")} title={t("opt_snap_rename")}
                            onClick={() => { setRenaming(s.name); setRenameValue(s.label ?? ""); setConfirmRestore(null); setConfirmDelete(null); }} disabled={snapBusy}>
                            <Pencil size={12} />
                          </button>
                          <button className="btn-icon"
                            aria-label={s.pinned ? t("opt_snap_unpin") : t("opt_snap_pin")}
                            title={s.pinned ? t("opt_snap_unpin") : t("opt_snap_pin")}
                            onClick={() => pinSnapshot(s.name, !s.pinned)} disabled={snapBusy}>
                            {s.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                          </button>
                          <button className="btn-icon" aria-label={t("opt_snap_delete_aria")} title={t("opt_snap_delete_aria")} onClick={() => setConfirmDelete(s.name)} disabled={snapBusy}>
                            <Trash2 size={12} />
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                    </div>
                  )}
                </div>

                {/* ── What the last cycle did, with the pre-apply restore point ──
                    "Success" is true of a cycle that changed nothing and of one that
                    removed half the tree. This card answers "what changed here" and
                    keeps the undo next to the numbers that made it necessary. */}
                <div className="settings-section">
                  <div className="settings-card-head" style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                    <div>
                      {t("opt_receipt_section")}
                      <span className="head-sub">{t("opt_receipt_section_sub")}</span>
                    </div>
                    {(latestReport || reports.length > 0) && (
                      reportsClearConfirm ? (
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                          <button className="btn-secondary" onClick={() => setReportsClearConfirm(false)}>{t("opt_cancel")}</button>
                          <button className="btn-secondary" style={{ color: "var(--danger)", borderColor: "var(--danger)" }}
                            onClick={() => void clearReports()}>
                            <Trash2 size={12} /> {t("opt_receipt_clear_confirm")}
                          </button>
                        </div>
                      ) : (
                        <button className="btn-secondary" style={{ flexShrink: 0 }} onClick={() => setReportsClearConfirm(true)}>
                          <Trash2 size={12} /> {t("opt_receipt_clear")}
                        </button>
                      )
                    )}
                  </div>
                  {latestReport ? (
                    <>
                      <div className="settings-row">
                        <div className="settings-row-left">
                          <div>
                            <div className="row-label">
                              {t("opt_receipt_headline", [String(latestReport.added), String(latestReport.removed)])}
                            </div>
                            <div className="row-desc">
                              {new Date(latestReport.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
                              {" · "}
                              {(latestReport.duration_ms / 1000).toFixed(1)}s
                              {" · "}
                              {latestReport.total_before.toLocaleString()} → {latestReport.total_after.toLocaleString()}
                            </div>
                            {latestReport.dangerous && (
                              <div className="row-desc" style={{ color: "var(--danger)" }}>{t("opt_receipt_danger")}</div>
                            )}
                            {latestReport.errors && latestReport.errors.length > 0 && (
                              <div className="row-desc" style={{ color: "var(--danger)" }}>
                                {latestReport.errors.join(" · ")}
                              </div>
                            )}
                            {reportSample.length > 0 && (
                              <div className="row-desc" style={{ marginTop: 4 }}>
                                {t("opt_receipt_sample")}
                                <ul style={{ margin: "4px 0 0 18px" }}>
                                  {reportSample.map((s) => (
                                    <li key={s.url}><bdi>{s.title || s.url}</bdi></li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="settings-row">
                        <div className="settings-row-left">
                          <div className="row-desc">
                            {latestReport.types.map((row) => (
                              <div key={row.data_type}>
                                {t(`datatype_${row.data_type}`)}: +{row.added} / −{row.removed}
                                {row.moved > 0 && ` · ${t("opt_receipt_moved", String(row.moved))}`}
                                {row.retitled > 0 && ` · ${t("opt_receipt_retitled", String(row.retitled))}`}
                                {row.uploaded && ` · ${t("opt_receipt_uploaded")}`}
                                {row.held && ` · ${t("opt_receipt_held")}`}
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                      {latestReport.snapshot && (
                        <div className="settings-row">
                          <div className="settings-row-left">
                            <div>
                              <div className="row-label">{t("opt_receipt_undo_label")}</div>
                              <div className="row-desc">{t("opt_receipt_undo_desc")}</div>
                              {reportMsg && <div className="row-desc">{reportMsg}</div>}
                            </div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                            {reportUndoConfirm === latestReport.snapshot && (
                              <button className="btn-secondary" onClick={() => setReportUndoConfirm(null)}
                                disabled={reportUndoBusy !== null}>{t("opt_cancel")}</button>
                            )}
                            <button className="btn-secondary"
                              style={{ color: "var(--accent)", borderColor: "var(--accent)" }}
                              onClick={() => void undoReceipt(latestReport.snapshot!)}
                              disabled={reportUndoBusy !== null}>
                              {reportUndoBusy === latestReport.snapshot
                                ? <Loader2 size={12} className="spin" />
                                : <Undo2 size={12} />}
                              {" "}
                              {reportUndoConfirm === latestReport.snapshot
                                ? t("opt_snap_confirm_restore")
                                : t("opt_receipt_undo")}
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  ) : reportsLoad === "loading" ? (
                    <div className="settings-row">
                      <div className="settings-row-left"><div className="row-desc">{t("opt_snap_loading")}</div></div>
                    </div>
                  ) : reportsLoad !== "ok" ? (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div className="error-row" role="alert">
                          <AlertTriangle size={12} /> {reportsLoad}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div className="settings-row">
                      <div className="settings-row-left"><div className="row-desc">{t("opt_receipt_empty")}</div></div>
                    </div>
                  )}
                  {earlierReports.length > 0 && (
                    <>
                      <div className="settings-card-head" style={{ marginTop: 4, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <span>{t("opt_receipt_history")}</span>
                        {earlierReports.length > 5 && (
                          <button className="btn-secondary" style={{ flexShrink: 0 }}
                            onClick={() => setReportsExpanded((v) => !v)}>
                            {reportsExpanded ? t("opt_receipt_show_less") : t("opt_receipt_show_all", [String(earlierReports.length)])}
                          </button>
                        )}
                      </div>
                      <div className={reportsExpanded ? "list-scroll" : undefined}>
                      {shownEarlier.map((rep) => (
                        <div key={rep.at} className="settings-row">
                          <div className="settings-row-left">
                            <div>
                              <div className="row-label">
                                {t("opt_receipt_headline", [String(rep.added), String(rep.removed)])}
                              </div>
                              <div className="row-desc">
                                {new Date(rep.at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
                                {rep.snapshot && ` · ${t("opt_receipt_has_snapshot")}`}
                              </div>
                            </div>
                          </div>
                          {rep.snapshot && (
                            <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                              {reportUndoConfirm === rep.snapshot && (
                                <button className="btn-secondary" onClick={() => setReportUndoConfirm(null)}
                                  disabled={reportUndoBusy !== null}>{t("opt_cancel")}</button>
                              )}
                              <button className="btn-secondary" onClick={() => void undoReceipt(rep.snapshot!)}
                                disabled={reportUndoBusy !== null}>
                                {reportUndoBusy === rep.snapshot
                                  ? <Loader2 size={12} className="spin" />
                                  : <Undo2 size={12} />}
                                {" "}
                                {reportUndoConfirm === rep.snapshot ? t("opt_snap_confirm_restore") : t("opt_receipt_undo")}
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                      </div>
                    </>
                  )}
                </div>

                <div className="settings-section">
                  <div className="settings-card-head">
                    {t("opt_log_section")}
                    <span className="head-sub">
                      {audit.length === 0
                        ? t("opt_log_empty_sub")
                        : `${plural("opt_log_count", audit.length)}${errorCount ? t("opt_log_errors", String(errorCount)) : ""}${noticeCount ? t("opt_log_skipped", String(noticeCount)) : ""}.`}
                    </span>
                  </div>

                  {audit.length > 0 && (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">{t("opt_log_errors_only_label")}</div>
                          <div className="row-desc">{t("opt_log_errors_only_desc")}</div>
                        </div>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 12, flexShrink: 0 }}>
                        <label className="toggle-wrap">
                          <input type="checkbox" className="toggle-input"
                            checked={auditOnlyErrors}
                            onChange={(e) => setAuditOnlyErrors(e.target.checked)} />
                          <span className="toggle-track"><span className="toggle-thumb" /></span>
                        </label>
                        <button className="btn-secondary" onClick={clearAudit}>
                          <Trash2 size={12} /> {t("opt_log_clear")}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Word for word, and it says so here: the log names the storage host and
                      the pages that would not sync, and a report is usually public. */}
                  {audit.length > 0 && (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">{t("opt_log_copy_label")}</div>
                          <div className="row-desc">{t("opt_log_copy_desc")}</div>
                        </div>
                      </div>
                      <button className="btn-secondary" style={{ flexShrink: 0 }} onClick={copyAudit}>
                        {logCopied ? <Check size={12} /> : <Copy size={12} />} {logCopied ? t("opt_secret_copied") : t("opt_log_copy")}
                      </button>
                    </div>
                  )}

                  {auditMsg && (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div className="error-row" role="alert"><AlertTriangle size={12} /> {auditMsg}</div>
                      </div>
                    </div>
                  )}

                  {shown.length === 0 ? (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div className="row-desc">
                          {audit.length === 0
                            ? t("opt_log_nothing")
                            : t("opt_log_no_errors")}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <div ref={auditFade.ref} className={`audit-list ${auditFade.className}`}>
                      {shown.map((e, i) => (
                        <div key={`${e.timestamp}-${i}`} className="audit-row">
                          {/* `level` when the entry has one; older entries only have
                              `ok`, so fall back to the old two-way read for those. */}
                          {(e.level ?? (e.ok ? "ok" : "error")) === "ok"
                            ? <CheckCircle2 size={13} className="audit-icon ok" />
                            : (e.level ?? "error") === "notice"
                              ? <AlertTriangle size={13} className="audit-icon notice" />
                              : <XCircle size={13} className="audit-icon fail" />}
                          <div className="audit-main">
                            <div className="audit-action">
                              {e.action}
                              {/* A warning that kept coming back is one entry with a count,
                                  first time on top and last time under it (appendAudit). */}
                              {(e.count ?? 1) > 1 && <span className="audit-count">×{e.count}</span>}
                            </div>
                            {e.detail && <div className="audit-detail">{e.detail}</div>}
                          </div>
                          <div className="audit-time">
                            <time dateTime={e.timestamp}>{auditTime(e.timestamp)}</time>
                            {(e.count ?? 1) > 1 && e.last && (
                              <time dateTime={e.last}>– {auditTime(e.last)}</time>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {/* ── AI ASSISTANT (opt-in, bring your own key) ── */}
          {activeNav === "ai" && (
            <div className="section-wrap">
              <h1 className="page-title">{t("ai_nav")}</h1>
              {settings ? <AiSection settings={settings} onChange={update} /> : null}
            </div>
          )}

          {/* ── ADVANCED ── */}
          {activeNav === "advanced" && (
            <div className="section-wrap">
              <h1 className="page-title">{t("opt_advanced_head")}</h1>
              <p className="page-subtitle">{t("opt_advanced_head_sub")}</p>

              <div className="settings-section">
                <div className="settings-card-head">{t("opt_impexp_section")}</div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_export_label")}</div>
                      <div className="row-desc">{t("opt_export_desc")}</div>
                    </div>
                  </div>
                  <button className="btn-secondary" onClick={exportData}>
                    {exportStatus === "ok" ? <><CheckCircle2 size={12} /> {t("opt_exported")}</> :
                     exportStatus === "error" ? <><XCircle size={12} /> {t("opt_export_failed")}</> :
                     t("opt_export")}
                  </button>
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_import_label")}</div>
                      <div className="row-desc">
                        {importStatus === "ok"
                          ? plural("opt_import_ok", importCount, [String(importCount), IMPORT_FOLDER_NAME])
                          : importStatus === "error"
                          ? t("opt_import_bad_file")
                          : t("opt_import_desc")}
                      </div>
                    </div>
                  </div>
                  <label className="btn-secondary" style={{ cursor: "pointer" }}>
                    {importStatus === "ok" ? <><CheckCircle2 size={12} /> {t("opt_import_done")}</> :
                     importStatus === "error" ? <><XCircle size={12} /> {t("opt_import_error")}</> :
                     t("opt_import")}
                    <input
                      type="file" accept=".json" style={{ display: "none" }}
                      onChange={(e) => { const f = e.target.files?.[0]; if (f) importData(f); e.target.value = ""; }}
                    />
                  </label>
                </div>

                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_cfg_export_label")}</div>
                      <div className="row-desc">{t("opt_cfg_export_desc")}</div>
                    </div>
                  </div>
                  <button className="btn-secondary" onClick={openConfigExport} disabled={cfgExportBusy}>
                    {configExportStatus === "ok" ? <><CheckCircle2 size={12} /> {t("opt_exported")}</> :
                     configExportStatus === "error" ? <><XCircle size={12} /> {t("opt_export_failed")}</> :
                     t("opt_export")}
                  </button>
                </div>
                {cfgExport && (
                  <div className="settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 12 }}>
                    <label style={{ display: "flex", alignItems: "flex-start", gap: 8, cursor: "pointer" }}>
                      <input
                        type="checkbox" checked={cfgExport.include} style={{ marginTop: 3 }}
                        onChange={(e) => {
                          setCfgExport({ ...cfgExport, include: e.target.checked });
                          setCfgExportError(null);
                        }}
                      />
                      <span>
                        <span className="row-label">{t("opt_cfg_export_include_label")}</span>
                        <div className="row-desc">{t("opt_cfg_export_include_desc")}</div>
                      </span>
                    </label>
                    {cfgExport.include && (
                      <>
                        <PwInput
                          className="field-input mono" autoComplete="new-password"
                          placeholder={t("opt_cfg_export_password_ph")}
                          value={cfgExport.password}
                          onChange={(e) => { setCfgExport({ ...cfgExport, password: e.target.value }); setCfgExportError(null); }}
                        />
                        <PwInput
                          className="field-input mono" autoComplete="new-password"
                          placeholder={t("opt_cfg_export_confirm_ph")}
                          value={cfgExport.confirm}
                          onChange={(e) => { setCfgExport({ ...cfgExport, confirm: e.target.value }); setCfgExportError(null); }}
                        />
                        <div className="row-desc">{t("opt_cfg_export_password_note")}</div>
                      </>
                    )}
                    {cfgExportError && (
                      <div className="row-desc" style={{ color: "var(--danger)" }}>{cfgExportError}</div>
                    )}
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <button className="btn-secondary" onClick={() => setCfgExport(null)} disabled={cfgExportBusy}>
                        {t("opt_cancel")}
                      </button>
                      <button
                        className="btn-secondary" style={{ color: "var(--accent)", borderColor: "var(--accent)" }}
                        onClick={() => void runConfigExport()} disabled={cfgExportBusy}
                      >
                        {cfgExportBusy ? <Loader2 size={12} className="spin" /> : <Download size={12} />} {t("opt_export")}
                      </button>
                    </div>
                  </div>
                )}
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_cfg_import_label")}</div>
                      <div className="row-desc">{t("opt_cfg_import_desc")}</div>
                    </div>
                  </div>
                  <label className="btn-secondary" style={{ cursor: "pointer" }}>
                    {configImportStatus === "ok" ? <><CheckCircle2 size={12} /> {t("opt_import_done")}</> :
                     configImportStatus === "error" ? <><XCircle size={12} /> {t("opt_import_bad_file")}</> :
                     t("opt_import")}
                    <input
                      type="file" accept=".json" style={{ display: "none" }}
                      onChange={(e) => { const f = e.target.files?.[0]; if (f) void pickConfigFile(f); e.target.value = ""; }}
                    />
                  </label>
                </div>
                {pendingConfig && (
                  <div className="settings-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 12 }}>
                    <div>
                      <div className="row-label">
                        {pendingConfig.needs === "password" ? t("opt_cfg_import_pw_label") : t("opt_cfg_import_pass_label")}
                      </div>
                      <div className="row-desc">
                        {pendingConfig.needs === "password" ? t("opt_cfg_import_pw_desc") : t("opt_cfg_import_pass_desc")}
                      </div>
                    </div>
                    <PwInput
                      className="field-input mono" autoComplete="off" autoFocus
                      placeholder={pendingConfig.needs === "password" ? t("opt_cfg_import_pw_ph") : t("opt_cfg_import_pass_ph")}
                      value={pendingSecret}
                      onChange={(e) => { setPendingSecret(e.target.value); setPendingConfigError(null); }}
                      onKeyDown={(e) => { if (e.key === "Enter") void submitPendingConfig(); }}
                    />
                    {pendingConfigError && (
                      <div className="row-desc" style={{ color: "var(--danger)" }}>{pendingConfigError}</div>
                    )}
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <button className="btn-secondary" onClick={clearPendingConfig} disabled={pendingConfigBusy}>
                        {t("opt_cancel")}
                      </button>
                      <button
                        className="btn-secondary" style={{ color: "var(--accent)", borderColor: "var(--accent)" }}
                        onClick={() => void submitPendingConfig()} disabled={pendingConfigBusy || !pendingSecret}
                      >
                        {pendingConfigBusy ? <Loader2 size={12} className="spin" /> : null} {t("opt_cfg_import_open_btn")}
                      </button>
                    </div>
                  </div>
                )}
                {configImportError && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div className="row-desc" style={{ color: "var(--danger)" }}>{configImportError}</div>
                    </div>
                  </div>
                )}
                {configImportMissing && configImportMissing.length > 0 && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div className="row-desc" style={{ color: "var(--danger)" }}>
                        {t("opt_cfg_import_missing", configImportMissing.map((b) => BACKEND_LABEL[b]).join(", "))}
                      </div>
                    </div>
                  </div>
                )}
                {webdavAuthNeeded && (
                  <div className="settings-row" style={{ borderTop: "1px solid var(--hairline)" }}>
                    <div className="settings-row-left">
                      <div className="row-desc" style={{ color: "var(--danger)" }}>
                        {t("opt_cfg_import_auth", webdavAuthNeeded.replace(/\/\*$/, "").replace(/^https?:\/\//, ""))}
                      </div>
                    </div>
                    <button
                      className="btn-secondary"
                      onClick={async () => {
                        setWebdavAuthError(false);
                        const ok = await ensurePermission({ origins: [webdavAuthNeeded] });
                        if (ok === "granted" || (await hasPermission({ origins: [webdavAuthNeeded] }))) {
                          setWebdavAuthNeeded(null);
                        } else {
                          setWebdavAuthError(true);
                        }
                      }}
                    >
                      {t("opt_cfg_import_auth_btn")}
                    </button>
                  </div>
                )}
                {webdavAuthError && (
                  <div className="settings-row">
                    <div className="settings-row-left">
                      <div className="row-desc" style={{ color: "var(--danger)" }}>
                        {t("opt_cfg_import_auth_err")}
                      </div>
                    </div>
                  </div>
                )}

                {/* Escape hatches (P1). The JSON backup above is Kesonode's own shape; these
                    are formats another program reads: a browser's bookmark importer and
                    Raindrop's CSV. The read-only page is for a phone that has neither. */}
                {/* Column, not label-beside-controls: five buttons never fit beside the
                    description, and as a wrapped flex ITEM the group was clipped by the
                    card instead of wrapping its own buttons. Stacked, the group gets the
                    row's full width and wraps inside it.
                    Two groups, not one wrapping line: formats another program reads and
                    publishing the read-only page are different decisions, and letting the
                    line break fall between them keeps the rest from becoming a 4 + 1. */}
                <div className="settings-row" style={{ flexDirection: "column", flexWrap: "nowrap", alignItems: "stretch", justifyContent: "flex-start", borderTop: "1px solid var(--hairline)" }}>
                  {/* The row's text block is a flex item with `flex: 1 1 14rem`; in a column
                      that 14rem becomes a MINIMUM HEIGHT and space-between spreads the
                      leftover, so it has to give up growing here. */}
                  <div className="settings-row-left" style={{ flex: "0 0 auto" }}>
                    <div>
                      <div className="row-label">{t("opt_bm_export_label")}</div>
                      <div className="row-desc">{t("opt_bm_export_desc")}</div>
                      {exportMsg && <div className="row-desc">{exportMsg}</div>}
                    </div>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 16px", minWidth: 0 }}>
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0 }}>
                      <button className="btn-secondary btn-wrap" onClick={() => void exportBookmarks("netscape")} disabled={exportBusy !== null}>
                        {exportBusy === "netscape" ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
                        {" "}{t("opt_bm_export_netscape")}
                      </button>
                      <button className="btn-secondary btn-wrap" onClick={() => void exportBookmarks("raindrop")} disabled={exportBusy !== null}>
                        {exportBusy === "raindrop" ? <Loader2 size={12} className="spin" /> : <FileDown size={12} />}
                        {" "}{t("opt_bm_export_raindrop")}
                      </button>
                      <button className="btn-secondary btn-wrap" onClick={() => void exportBookmarks("view")} disabled={exportBusy !== null}>
                        {exportBusy === "view" ? <Loader2 size={12} className="spin" /> : <FileDown size={12} />}
                        {" "}{t("opt_bm_export_view")}
                      </button>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0 }}>
                      <button className="btn-secondary btn-wrap" onClick={() => void exportBookmarks("view", true)} disabled={exportBusy !== null}>
                        {exportBusy === "view-upload" ? <Loader2 size={12} className="spin" /> : <ShieldCheck size={12} />}
                        {" "}{t("opt_bm_export_view_upload")}
                      </button>
                      <button className="btn-secondary btn-wrap" onClick={() => void removePublishedView()} disabled={exportBusy !== null}>
                        {exportBusy === "view-remove" ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
                        {" "}{t("opt_bm_export_view_remove")}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {(FORK_LINKS.issues || FORK_LINKS.email || REVIEW_PAGE) && (
                <div className="settings-section">
                  <div className="settings-card-head">
                    {t("opt_feedback_section")}
                    <span className="head-sub">{t("opt_feedback_section_sub")}</span>
                  </div>
                  {FORK_LINKS.issues && (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">{t("opt_report_label")}</div>
                          <div className="row-desc">{t("opt_report_desc")}</div>
                        </div>
                      </div>
                      <a className="link-external" href={FORK_LINKS.issues} target="_blank" rel="noreferrer">
                        <Github size={12} /> {t("opt_open_issues")} <ExternalLink size={10} />
                      </a>
                    </div>
                  )}
                  {FORK_LINKS.email && (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">{t("opt_email_label")}</div>
                          <div className="row-desc">{t("opt_email_desc")}</div>
                        </div>
                      </div>
                      <a className="link-external" href={`mailto:${FORK_LINKS.email}`}>
                        <Mail size={12} /> {FORK_LINKS.email}
                      </a>
                    </div>
                  )}
                  {REVIEW_PAGE && (
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div>
                          <div className="row-label">{t("opt_rate_label")}</div>
                          <div className="row-desc">{t("opt_rate_desc")}</div>
                        </div>
                      </div>
                      <a className="link-external" href={REVIEW_PAGE.url} target="_blank" rel="noreferrer"
                        onClick={() => void setRateAnswered(new Date().toISOString())}>
                        <Star size={12} /> {REVIEW_PAGE.store} <ExternalLink size={10} />
                      </a>
                    </div>
                  )}
                </div>
              )}

              {/* Sync doctor (P0): a health summary in plain words, plus a bundle that is
                  safe to paste into an issue — no passphrase, token, password or full
                  storage URL survives redact(). */}
              <div className="settings-section">
                <div className="settings-card-head">
                  {t("opt_doctor_section")}
                  <span className="head-sub">{t("opt_doctor_section_sub")}</span>
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div>
                      <div className="row-label">{t("opt_doctor_run_label")}</div>
                      <div className="row-desc">{t("opt_doctor_run_desc")}</div>
                      {doctorMsg && <div className="row-desc" style={{ color: "var(--danger)" }}>{doctorMsg}</div>}
                    </div>
                  </div>
                  <button className="btn-secondary" onClick={() => void runDoctor()} disabled={doctorBusy}>
                    {doctorBusy ? <Loader2 size={12} className="spin" /> : <Stethoscope size={12} />}
                    {" "}{t("opt_doctor_run")}
                  </button>
                </div>
                {doctor && (
                  <>
                    {doctor.checks.map((row) => (
                      <div key={row.id} className="settings-row">
                        <div className="settings-row-left">
                          <div>
                            <div className="row-label">
                              {row.status === "ok"
                                ? <CheckCircle2 size={13} className="audit-icon ok" style={{ verticalAlign: "-2px", marginRight: 6 }} />
                                : row.status === "warn"
                                  ? <AlertTriangle size={13} style={{ verticalAlign: "-2px", marginRight: 6, color: "var(--warn, #b45309)" }} />
                                  : row.status === "error"
                                    ? <XCircle size={13} className="audit-icon fail" style={{ verticalAlign: "-2px", marginRight: 6 }} />
                                    : <Info size={13} style={{ verticalAlign: "-2px", marginRight: 6 }} />}
                              <span className="mono-value">{row.id}</span>
                            </div>
                            {row.detail && <div className="row-desc" dir="auto">{row.detail}</div>}
                          </div>
                        </div>
                      </div>
                    ))}
                    <div className="settings-row">
                      <div className="settings-row-left">
                        <div className="row-desc">{t("opt_doctor_copy_desc")}</div>
                      </div>
                      <button className="btn-secondary" onClick={() => void copyDoctor()}>
                        {doctorCopied ? <Check size={12} /> : <Copy size={12} />}
                        {" "}{doctorCopied ? t("opt_secret_copied") : t("opt_doctor_copy")}
                      </button>
                    </div>
                  </>
                )}
              </div>

              <div className="settings-section">
                <div className="settings-card-head">{t("opt_developer_section")}</div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div><div className="row-label">{t("opt_debug_label")}</div><div className="row-desc">{t("opt_debug_desc")}</div></div>
                  </div>
                  <label className="toggle-wrap">
                    <input type="checkbox" className="toggle-input" checked={settings.debug_mode}
                      onChange={(e) => update({ debug_mode: e.target.checked })} />
                    <span className="toggle-track"><span className="toggle-thumb" /></span>
                  </label>
                </div>
              </div>

              <UpdateSection />

              <div className="settings-section">
                <div className="settings-card-head">{t("opt_about_section")}</div>
                <div className="settings-row">
                  <div className="settings-row-left"><div><div className="row-label">{t("opt_version_label")}</div></div></div>
                  <span className="mono-value">{APP_VERSION}</span>
                </div>
                <div className="settings-row">
                  <div className="settings-row-left">
                    <div><div className="row-label">{t("opt_source_label")}</div><div className="row-desc">{t("opt_source_desc")}</div></div>
                  </div>
                  {FORK_LINKS.repository ? (
                    <a href={FORK_LINKS.repository} target="_blank" rel="noreferrer" className="link-external">
                      <Github size={12} /> GitHub <ExternalLink size={10} />
                    </a>
                  ) : (
                    <span className="mono-value">{t("opt_source_bundled")}</span>
                  )}
                </div>
              </div>

            </div>
          )}

        </div>

        {/* ONE bar, and a direct child of the scroller rather than of the sheet. A sticky
            element cannot be painted below its containing block, so while this lived inside
            .section-wrap it could never reach the bottom of the window: the sheet's own
            bottom padding sat under it and page content showed through the gap. On a desktop
            the page fitted, so the bar was at its natural position and this never showed.

            Which tabs get one is a fact about the tab, not something each tab remembers to
            render, so it lives here instead of being called in four places. */}
        {/* Never disabled on a passphrase mismatch. save() already refuses and says exactly
            why, and the bar shows that error on every tab — whereas a disabled Save is a dead
            button whose cause can be on a tab you are not looking at. Same rule as the unsaved
            check: a misleading disable costs more than a redundant click. */}
        {SAVEABLE_TABS.has(activeNav) && saveRow()}
      </main>
    </div>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────

const STYLES = `
  /* No external font fetch — a privacy-first extension shouldn't ping Google
     Fonts on every open. Falls back to the system UI font. */
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

  /* Color/type/shape tokens live in src/theme.css (imported by main.tsx),
     shared with the onboarding wizard. */

  html, body, #root { height: 100%; background: var(--bg); }
  /* Always reserve the vertical scrollbar gutter so switching between a short tab
     (no scrollbar) and a tall one (scrollbar) doesn't shift the centered layout. */
  html { scrollbar-gutter: stable; }
  .settings-root { --sheet-pad: var(--sp-xl); display: flex; flex-direction: column; height: 100vh; font-family: var(--font); font-size: var(--fs-sm); color: var(--text-primary); background: var(--bg); -webkit-font-smoothing: antialiased; }

  /* Top horizontal tab bar (Proton Pass settings pattern): brand at the left,
     horizontal tabs that scroll on narrow widths, active tab underlined in accent. */
  .topbar { position: sticky; top: 0; z-index: 10; display: flex; justify-content: center; align-items: center; height: var(--control-h); padding: 0; background: var(--bg-sidebar); border-bottom: 1px solid var(--border); }
  /* The same column as the content, so the brand and tabs line up with the sheet's
     left edge instead of floating at their own natural width. The bar itself still
     spans the window; only this block is constrained. A too-narrow window scrolls the
     tabbar (overflow-x:auto below). */
  .topbar-inner { display: flex; align-items: center; justify-content: flex-start; gap: var(--sp-xl); width: 100%; max-width: var(--content-max); height: 100%; padding: 0 var(--sp-xl); }
  .topbar-brand { display: flex; align-items: center; gap: var(--sp-ms); flex-shrink: 0; }
  .topbar-logo { width: 24px; height: 24px; background: var(--brand-tile); border-radius: var(--r-sm); display: flex; align-items: center; justify-content: center; color: white; flex-shrink: 0; }
  .topbar-title { font-size: var(--fs-md); font-weight: 600; color: var(--text-primary); }
  .tabbar { display: flex; align-items: stretch; height: 100%; gap: var(--sp-3xs); overflow-x: auto; scrollbar-width: none; }
  .tabbar::-webkit-scrollbar { display: none; }
  .tab-item { display: flex; align-items: center; padding: 0 var(--sp-md); border: none; background: transparent; color: var(--text-secondary); font-family: var(--font); font-size: var(--fs-sm); cursor: pointer; white-space: nowrap; position: relative; border-bottom: 2px solid transparent; transition: color .1s, border-color .1s; }
  .tab-item:hover { color: var(--text-primary); }
  .tab-item.active { color: var(--nav-active-text); font-weight: 500; border-bottom-color: var(--nav-active-bar); }

  /* The document itself no longer scrolls: .content does. That is what makes the sticky
     topbar actually stick, and it is what lets the Activity log claim the leftover
     height instead of pushing the page taller than the window.

     NOT a flex container, and that matters. As display:flex with the default
     align-items:stretch, a scrolling container sizes its child to the VISIBLE height
     rather than to the content, so the sheet's background stopped at the fold while the
     rows kept going, and the last section and the Save button sat outside it on the bare
     page. Plain block flow plus margin auto centres the column without lying about its
     height. min-height:100% is what still fills the window when a tab is short. */
  .content { flex: 1; min-height: 0; overflow-y: auto; padding: 0; }

  /* The column is a SHEET, not just a width constraint. Cards sitting directly on the
     page had nothing holding them together; this is the layer that says "these belong
     to each other". Cards keep their own surface, so the depth reads page → sheet → card. */
    /* The inset is a VARIABLE because the sticky action bar has to bleed out to the
     sheet's edges by exactly this much. Hardcoding it in two places is how the two
     drift apart the next time one of them is tuned. */
  .content-inner { width: 100%; max-width: var(--content-max); min-height: 100%; margin: 0 auto; background: var(--bg-sheet); padding: var(--sheet-pad); }
  .section-wrap { padding-bottom: var(--sp-lg); }
  .page-title { font-size: var(--fs-lg); font-weight: 400; color: var(--text-primary); margin-bottom: var(--sp-2xs); }
  .page-subtitle { font-size: var(--fs-sm); color: var(--text-secondary); margin-bottom: var(--sp-xl); line-height: 1.5; }
  /* Card header lives INSIDE the section so the whole group reads as one titled
     card (a single shadow/ring — no seam from stacking two shadowed elements). */
  .settings-card-head { padding: var(--sp-xl); border-bottom: 1px solid var(--border); font-size: var(--fs-sm); font-weight: 600; color: var(--text-primary); background: var(--bg); }
  .settings-card-head .head-sub { display: block; font-size: var(--fs-xs); font-weight: 400; color: var(--text-secondary); margin-top: var(--sp-3xs); line-height: 1.45; }

  .settings-section { background: transparent; border: 1px solid var(--border); border-radius: var(--r-sm); overflow: hidden; margin-bottom: var(--sp-lg); }
  /* A row wraps when its control cannot fit beside 14rem of text: a switch stays beside its
     label on a phone, a wide button such as Copy log goes under the description instead of
     squeezing it into a column (QA AN, Hungarian at 375 px). */
  .settings-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--sp-lg); padding: var(--sp-xl); border-bottom: 1px solid var(--border); min-height: 52px; background: transparent; transition: background .1s; }
  .settings-row:last-child { border-bottom: none; }
  .settings-row:hover:not(.row-disabled) { background: var(--bg-hover); }
  .settings-row.radio-row { cursor: pointer; }
  .settings-row.row-disabled { opacity: .45; pointer-events: none; }
  /* Not "disabled": there is nothing left to disable, the switch itself is gone. Only the
     LABEL dims — the sentence explaining why is the entire content of the row and has to
     stay properly readable, which is exactly what a blanket opacity would ruin. */
  .settings-row.is-unavailable .row-label { color: var(--text-secondary); }
  .settings-row-left { display: flex; align-items: flex-start; gap: var(--sp-md); flex: 1 1 14rem; min-width: 0; }
  .row-icon { color: var(--text-secondary); margin-top: 1px; flex-shrink: 0; }
  .row-label { font-size: var(--fs-sm); color: var(--text-primary); }
  .row-desc { font-size: var(--fs-xs); color: var(--text-secondary); margin-top: var(--sp-3xs); line-height: 1.45; }
  /* Names the value below it so a pending action on the right cannot be mistaken for
     the current state (Settings → This device, bookmark baseline card). */
  .row-caption { font-size: var(--fs-xs); color: var(--text-secondary); margin-bottom: var(--sp-3xs); line-height: 1.3; }

  /* Storage providers: tiles in a grid, the selected one's settings in a panel spanning the
     row under it. The column count is mirrored in script (PROVIDER_GRID_ONE_COL), which
     places the panel, so change both together. */
  .provider-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--sp-md); margin-bottom: var(--sp-lg); }
  @media (max-width: 479px) { .provider-grid { grid-template-columns: minmax(0, 1fr); } }
  .provider-tile { display: flex; align-items: center; gap: var(--sp-ms); min-width: 0; padding: var(--sp-md) var(--sp-md) var(--sp-md) var(--sp-lg); border: 1px solid var(--border); border-radius: var(--r-md); background: var(--bg-card); color: var(--text-secondary); cursor: pointer; transition: background .1s, border-color .1s; }
  .provider-tile:hover { background: var(--bg-hover); }
  .provider-tile.selected { background: var(--bg-card-sel); border-color: var(--accent); color: var(--text-primary); }
  .provider-tile > svg { flex-shrink: 0; }
  .provider-tile-text { flex: 1; min-width: 0; }
  .provider-tile-name { font-size: var(--fs-sm); font-weight: 500; color: var(--text-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .provider-tile-hint { font-size: var(--fs-xs); color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .provider-panel { grid-column: 1 / -1; padding: var(--sp-xl); border-radius: var(--r-md); background: var(--bg-card-sel); }
  .provider-panel-head { margin-bottom: var(--sp-2xs); }
  .provider-panel-name { font-size: var(--fs-md); font-weight: 600; color: var(--text-primary); margin-bottom: var(--sp-3xs); }
  .provider-panel-head + .backend-config { margin-top: var(--sp-sm); padding-top: 0; border-top: none; }
  .backend-desc { font-size: var(--fs-xs); color: var(--text-secondary); line-height: 1.4; }
  .badge-active { font-size: var(--fs-2xs); font-weight: 600; text-transform: uppercase; letter-spacing: .05em; background: var(--accent-solid); color: var(--on-accent); padding: var(--sp-3xs) var(--sp-xs); border-radius: var(--r-xs); }
  /* The inactive device mark. Calm on purpose: an outline in the secondary text colour, not
     the danger red, because nothing is wrong and nothing will happen to that device. */
  .badge-quiet { font-size: var(--fs-2xs); font-weight: 600; text-transform: uppercase; letter-spacing: .05em; color: var(--text-secondary); border: 1px solid var(--border-input); padding: 0 var(--sp-xs); border-radius: var(--r-xs); margin-left: var(--sp-sm); white-space: nowrap; }
  .device-browser { font-size: var(--fs-xs); color: var(--text-secondary); margin-left: var(--sp-sm); }
  /* The 8-char device id, monospaced so it lines up with the tail of a restore point's
     name ("Bookmark restore point · Macbook · 451dbeb9"). */
  .device-short-id { font-family: 'JetBrains Mono', ui-monospace, monospace; font-size: var(--fs-xs); color: var(--text-secondary); margin-left: var(--sp-sm); }
  .radio-circle { width: 16px; height: 16px; border-radius: 50%; border: 2px solid var(--border-input); flex-shrink: 0; margin-top: var(--sp-2xs); background: var(--bg-card); transition: border-color .15s; }
  .radio-circle.checked { border-color: var(--accent); background: radial-gradient(circle at center, var(--accent) 38%, transparent 42%); }

  .backend-config { margin-top: var(--sp-md); padding-top: var(--sp-md); border-top: 1px solid var(--border); }
  /* Stack fields vertically everywhere — side-by-side inputs overflowed the popup
     and narrow (mobile/Orion) widths. The per-field flex:1/flex:2 inline styles are
     inert on block children; field-group's own margin-top keeps the 10px rhythm. */
  .field-row-2 { display: block; }
  .field-group { margin-top: var(--sp-ms); }
  /* A switch among a storage card's fields (S3's path-style addressing): the label and its
     description on the left, the toggle on the right, like a settings row without its frame. */
  .field-switch { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-lg); margin-top: var(--sp-ms); }
  .field-label { display: block; font-size: var(--fs-xs); color: var(--text-secondary); margin-bottom: var(--sp-2xs); }
  .field-label .optional { opacity: .7; }
  .field-input { width: 100%; padding: var(--sp-sm) var(--sp-md); background: var(--bg-input); border: 1px solid var(--border-input); border-radius: var(--r-md); font-family: var(--font); font-size: var(--fs-sm); color: var(--text-primary); outline: none; transition: border-color .15s, box-shadow .15s; }
  .field-input.mono { font-family: var(--font-mono); font-size: var(--fs-xs); }
  .field-input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-ring); }
  .field-input-inline { padding: var(--sp-sm) var(--sp-ms); width: 180px; background: var(--bg-input); border: 1px solid var(--border-input); border-radius: var(--r-md); font-family: var(--font); font-size: var(--fs-sm); color: var(--text-primary); outline: none; }
  .field-input-inline:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-ring); }

  .input-pw-wrap { position: relative; }
  .input-pw-wrap /* Not spacing: room for the icon buttons that sit INSIDE the field (three of them on
     the password field). Derived from the control sizes, so rounding these to the spacing
     scale would slide the icons over the text. */
  .field-input { padding-right: 36px; }
  .input-pw-wrap-2 .field-input { padding-right: 86px; }
  .btn-eye { position: absolute; right: 8px; top: 50%; transform: translateY(-50%); background: none; border: none; cursor: pointer; color: var(--text-secondary); padding: var(--sp-3xs); display: flex; align-items: center; }
  .btn-eye:hover { color: var(--text-primary); }
  .btn-eye-group { position: absolute; right: 8px; top: 50%; transform: translateY(-50%); display: flex; align-items: center; gap: var(--sp-3xs); }
  .btn-eye-group .btn-eye { position: static; transform: none; }

  .verify-row { display: flex; align-items: center; gap: var(--sp-2xs); font-size: var(--fs-xs); color: var(--text-secondary); margin-top: var(--sp-2xs); }
  .verify-row.ok { color: var(--success); }

  .account-row { display: flex; align-items: center; gap: var(--sp-ms); padding: var(--sp-3xs) 0; }
  .account-avatar { width: 28px; height: 28px; background: var(--bg-hover); border: 1px solid var(--border); border-radius: 50%; display: flex; align-items: center; justify-content: center; color: var(--text-secondary); flex-shrink: 0; }
  .account-info { flex: 1; }
  .account-name { font-size: var(--fs-sm); font-weight: 500; color: var(--text-primary); }
  .account-email { font-size: var(--fs-xs); color: var(--text-secondary); }

  .btn-connect-google { display: flex; align-items: center; justify-content: center; gap: var(--sp-sm); width: 100%; height: var(--control-h); padding: 0 var(--sp-lg); background: var(--bg-card); border: 1px solid var(--border-input); border-radius: var(--r-md); cursor: pointer; font-family: var(--font); font-size: var(--fs-sm); font-weight: 500; color: var(--text-primary); transition: background .1s, border-color .1s; }
  .btn-connect-google:hover { background: var(--bg-hover); border-color: var(--accent); }
  .btn-connect-google:disabled { opacity: .55; cursor: not-allowed; }
  .btn-disconnect { display: flex; align-items: center; gap: var(--sp-2xs); padding: var(--sp-xs) var(--sp-md); border-radius: var(--r-md); border: 1px solid var(--border-input); background: var(--bg-card); cursor: pointer; font-family: var(--font); font-size: var(--fs-xs); color: var(--text-secondary); transition: color .1s, border-color .1s, background .1s; white-space: nowrap; }
  .btn-disconnect:hover { color: var(--danger); border-color: var(--danger); }
  .config-hint { display: flex; align-items: flex-start; gap: var(--sp-ms); font-size: var(--fs-xs); color: var(--info-text); background: var(--info-bg); border: 1px solid var(--info-border); border-radius: var(--r-sm); padding: var(--sp-xl); margin-top: var(--sp-sm); line-height: 1.4; }
  .config-hint svg { margin-top: 1px; flex-shrink: 0; color: var(--info-border); }
  .config-hint code { font-family: var(--font-mono); font-size: var(--fs-xs); background: var(--bg-hover); padding: var(--sp-3xs) var(--sp-2xs); border-radius: var(--sp-3xs); }
  .error-row { display: flex; align-items: center; gap: var(--sp-2xs); font-size: var(--fs-xs); color: var(--danger); margin-top: var(--sp-sm); }
  .link-external { display: inline-flex; align-items: center; gap: var(--sp-2xs); font-size: var(--fs-xs); color: var(--text-link); text-decoration: none; margin-top: var(--sp-ms); }
  .link-external:hover { text-decoration: underline; }

  /* STICKY, not fixed, and the difference is the whole requirement. Sticky keeps its
     place in the flow: it rides the bottom of the scroller while its natural position is
     still below the fold, and once you reach that position it settles into the page. So at
     the bottom of a tab it covers nothing, with no compensating padding to maintain. Fixed
     leaves the flow entirely, which means it sits on top of the last row forever unless
     something reserves space for it by hand.
     Bleeds to the sheet's edges via --sheet-pad so it reads as a bar rather than a floating
     button, and carries the sheet's own background so the rows don't show through. */
  /* Sticky, not fixed, and the difference is the requirement: sticky keeps its place in
     the flow, so it rides the bottom of the scroller while its natural position is still
     below the fold and settles into the page once reached. At the end of a tab it therefore
     covers nothing, with no reserved padding to keep in sync. Fixed leaves the flow, and
     then sits on the last row forever unless something compensates by hand.
     Same width as the sheet, centred the same way, so it reads as the sheet's own footer. */
  .action-row { position: sticky; bottom: 0; z-index: 5; width: 100%; max-width: var(--content-max); margin: 0 auto; display: flex; align-items: center; gap: var(--sp-lg); padding: var(--sp-md) var(--sheet-pad); background: var(--bg-sheet); border-top: 1px solid var(--border); }
  /* Primary first, secondary beside it. They wrap as a PAIR when there isn't room,
     rather than being separated by whatever message happens to be showing. */
  .action-buttons { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sp-md); }
  /* Beside the buttons, not under them. This was a column because the row used to hold a
     variable number of children with space-between, so a message arriving rearranged
     everything; the messages have their own container now, which makes a row stable. */
  .action-messages { display: flex; flex-direction: column; gap: var(--sp-2xs); min-width: 0; }
  .unsaved-note { display: flex; align-items: center; gap: var(--sp-2xs); font-size: var(--fs-xs); color: var(--warn-text); }
  /* A ring rather than a different fill: the button keeps reading as the primary action,
     it just gains something to notice. */
  .btn-save.pending { box-shadow: 0 0 0 3px var(--warn-bg); }
  /* Sits under the fields, separated by the same hairline the rows use. Wraps so the result
     drops below the button instead of squeezing it on a phone. */
  .card-test { display: flex; align-items: center; flex-wrap: wrap; gap: var(--sp-md); margin-top: var(--sp-lg); padding-top: var(--sp-lg); border-top: 1px solid var(--border); }
  /* Wraps freely now that it has a line to itself; it used to be nowrap because it was
     competing with the buttons for the same row. */
  .test-result { display: flex; align-items: center; gap: var(--sp-2xs); font-size: var(--fs-xs); }
  .test-result.ok { color: var(--success); }
  .test-result.fail { color: var(--danger); }

  .toggle-wrap { position: relative; display: inline-flex; align-items: center; cursor: pointer; flex-shrink: 0; }
  .toggle-input { position: absolute; opacity: 0; width: 0; height: 0; }
  .toggle-track { width: 34px; height: 18px; background: var(--toggle-off); border-radius: var(--r-md); position: relative; transition: background .2s; }
  .toggle-input:checked ~ .toggle-track { background: var(--toggle-on); }
  .toggle-input:disabled ~ .toggle-track { opacity: .4; cursor: not-allowed; }
  .toggle-thumb { position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; background: var(--toggle-thumb); border-radius: 50%; transition: transform .18s; box-shadow: 0 1px 2px rgba(0,0,0,.2); }
  .toggle-input:checked ~ .toggle-track .toggle-thumb { transform: translateX(16px); }
  /* Visually hidden, not display:none — display:none would take it out of the tab order
     and out of the accessibility tree, which is the whole reason it is still here. */
  .radio-input { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
  .radio-input:checked + .radio-circle { border-color: var(--accent); background: radial-gradient(circle at center, var(--accent) 38%, transparent 42%); }
  .radio-input:focus-visible + .radio-circle { box-shadow: 0 0 0 3px var(--accent-light); }
  /* The card version nudges down to line up with a two-line block; these rows centre. */
  .radio-row .radio-circle { margin-top: 0; }
  .slider-wrap { display: flex; align-items: center; gap: var(--sp-sm); }
  .slider { width: 110px; accent-color: var(--accent); cursor: pointer; -webkit-appearance: none; height: 4px; background: var(--border); border-radius: var(--sp-3xs); outline: none; }
  .slider::-webkit-slider-thumb { -webkit-appearance: none; width: 14px; height: 14px; background: var(--accent); border-radius: 50%; }
  .slider-val { font-size: var(--fs-xs); font-family: var(--font-mono); color: var(--text-secondary); min-width: 30px; text-align: right; }
  .mono-value { font-family: var(--font-mono); font-size: var(--fs-xs); color: var(--text-secondary); }

  /* Sized by padding, like .btn-install, instead of a fixed control height. Ben wanted
     the Activity and Advanced actions to match the Install buttons next to them. */
  /* Height from the token, not from the padding: without it this was the one standalone
     button style with no stated height, so it came out around 36px on its own and 48 next
     to the icon-only Restore-point button, which shares a stretch row with it. */
  .btn-secondary { display: inline-flex; align-items: center; justify-content: center; gap: var(--sp-xs); height: var(--control-h-sm); padding: 0 var(--sp-xl); border-radius: var(--r-md); border: 1px solid var(--border-input); background: var(--bg-card); cursor: pointer; font-family: var(--font); font-size: var(--fs-sm); color: var(--text-secondary); transition: background .1s, border-color .1s, color .1s; white-space: nowrap; }
  .btn-secondary:hover { background: var(--bg-hover); color: var(--text-primary); border-color: var(--accent); }
  .btn-secondary:disabled { opacity: .5; cursor: not-allowed; }
  /* Long translated labels (German "Schreibgeschützte Seite veröffentlichen") can exceed a
     narrow card. Let these shrink and wrap their text instead of overflowing the row; the
     fixed .btn-secondary height would clip a second line, so height becomes a minimum. */
  .btn-wrap { white-space: normal; min-width: 0; height: auto; min-height: var(--control-h-sm); padding-top: var(--sp-2xs); padding-bottom: var(--sp-2xs); }
  /* Icon-only: square by construction — one token drives both width and height, and
     flex-basis is pinned so a tight row can't squash it into a rectangle. A
     destructive action stays quiet until hover, so it's never the easiest hit. */
  .btn-icon { display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; width: var(--control-h-sm); height: var(--control-h-sm); padding: 0; border-radius: var(--r-md); border: 1px solid var(--border-input); background: var(--bg-card); cursor: pointer; color: var(--text-secondary); transition: background .1s, border-color .1s, color .1s; }
  .btn-icon:hover { background: var(--bg-hover); color: var(--danger); border-color: var(--danger); }
  .btn-icon:disabled { opacity: .5; cursor: not-allowed; }
  /* Borderless, so padding alone left it 2px shorter than the bordered Test
     Connection button beside it. Height comes from the shared token instead. */
  .btn-save { display: inline-flex; align-items: center; justify-content: center; gap: var(--sp-sm); height: var(--control-h); padding: 0 var(--sp-2xl); border-radius: var(--r-md); border: none; background: var(--accent-solid); color: var(--on-accent); font-family: var(--font); font-size: var(--fs-sm); font-weight: 500; cursor: pointer; transition: background .15s; white-space: nowrap; }
  .btn-save:hover { background: var(--accent-solid-hover); }
  .btn-save.saved { background: var(--accent-solid); }
  .btn-save:disabled { opacity: .6; cursor: not-allowed; }
  .btn-install { display: inline-flex; align-items: center; padding: var(--sp-sm) var(--sp-xl); border-radius: var(--r-md); background: var(--accent-solid); color: var(--on-accent); font-size: var(--fs-xs); font-weight: 500; text-decoration: none; flex-shrink: 0; transition: background .1s; }
  .btn-install:hover { background: var(--accent-solid-hover); }

  .notice-warn { display: flex; align-items: flex-start; gap: var(--sp-ms); padding: var(--sp-md) 14px; margin-top: 14px; background: var(--warn-bg); border: 1px solid var(--warn-border); border-radius: var(--r-md); font-size: var(--fs-xs); color: var(--warn-text); line-height: 1.5; }
  .notice-warn svg { margin-top: 1px; flex-shrink: 0; color: var(--warn-border); }
  .notice-warn a { color: var(--text-link); }

  select.field-input { cursor: pointer; }

  /* Segmented toggle (pCloud EU/US region). */
  .seg-group { display: inline-flex; border: 1px solid var(--border-input); border-radius: var(--r-md); overflow: hidden; }
  .seg-btn { padding: 7px var(--sp-lg); border: none; background: var(--bg-input); color: var(--text-secondary); font-family: var(--font); font-size: var(--fs-sm); cursor: pointer; transition: background .1s, color .1s; }
  .seg-btn + .seg-btn { border-left: 1px solid var(--border-input); }
  .seg-btn.on { background: var(--accent-solid); color: var(--on-accent); font-weight: 600; }

  .setup-card { margin-bottom: var(--sp-xl); padding: var(--sp-lg); background: var(--accent-light); border: 1px solid var(--accent); border-radius: var(--r-md); }
  .setup-card-head { display: flex; align-items: flex-start; gap: var(--sp-md); }
  .setup-card-mark { width: 30px; height: 30px; border-radius: var(--r-sm); background: var(--brand-tile); color: #fff; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
  .setup-card-title { font-size: var(--fs-md); font-weight: 600; color: var(--text-primary); margin-bottom: var(--sp-3xs); }
  .setup-card-sub { font-size: var(--fs-xs); color: var(--text-secondary); line-height: 1.5; }
  .setup-steps { list-style: none; margin: 14px 0 0; padding: 0; display: flex; flex-direction: column; gap: var(--sp-sm); }
  .setup-steps li { display: flex; align-items: center; gap: var(--sp-ms); padding: var(--sp-sm) var(--sp-ms); background: var(--bg-card); border: 1px solid var(--border); border-radius: var(--r-md); font-size: var(--fs-sm); color: var(--text-primary); }
  .setup-steps li.done .step-text { color: var(--text-secondary); }
  .step-badge { width: 20px; height: 20px; border-radius: 50%; background: var(--bg-hover); color: var(--text-secondary); display: flex; align-items: center; justify-content: center; font-size: var(--fs-xs); font-weight: 600; flex-shrink: 0; }
  .setup-steps li.done .step-badge { background: transparent; color: var(--success); }
  .step-text { flex: 1; }
  .step-action { display: inline-flex; align-items: center; gap: var(--sp-2xs); padding: var(--sp-2xs) var(--sp-ms); border-radius: var(--r-sm); border: 1px solid var(--accent); background: var(--bg-card); color: var(--text-link); font-family: var(--font); font-size: var(--fs-xs); font-weight: 500; cursor: pointer; white-space: nowrap; }
  .step-action:hover { background: var(--accent-light); }

  /* Audit log rows. Denser than a settings-row (a log is scanned, not read), with the
     timestamp right-aligned and tabular so the column stays straight. */
  /* Bounded, and the page scrolls around it. It used to claim the whole leftover height,
     which only worked while the log was the ONLY thing on this tab. Now that the sync
     numbers sit above it that premise is gone, and a height that depends on how much wraps
     above it is a height that collapses on a narrow window. */
  .audit-list { min-height: 12rem; max-height: 60vh; overflow-y: auto; }

  /* Long result lists (expanded receipt history, cleanup rows, autosaved sessions, restore
     points) scroll inside their card: the page's height must not depend on how much a scan
     or a ring happens to hold. */
  .list-scroll { max-height: 60vh; overflow-y: auto; }
  .tab-scroll { max-height: 280px; overflow-y: auto; }

  /* ─── Scroll fades ────────────────────────────────────────────────────────
     A MASK rather than a gradient overlay, for two reasons: an overlay has to know the
     colour it fades into (so it lies the moment a surface colour changes), and it sits on
     top of the content, so it needs pointer-events:none or it swallows clicks. A mask
     fades the content itself. -webkit- goes with it for WebKit, i.e. Orion.

     ONE declaration covers all four states, because a zero-length fade is no fade: with
     --fade-start at 0 the gradient is transparent at 0 and opaque at 0, which is simply
     opaque. So the classes only have to set a length, and useScrollEdges only has to say
     which edges are live. No combinatorial CSS. */
  .scroll-fade { --fade-start: 0px; --fade-end: 0px; }
  .scroll-fade.fade-start { --fade-start: var(--sp-2xl); }
  .scroll-fade.fade-end   { --fade-end: var(--sp-2xl); }
  .audit-list.scroll-fade {
    -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 var(--fade-start), #000 calc(100% - var(--fade-end)), transparent 100%);
    mask-image: linear-gradient(to bottom, transparent 0, #000 var(--fade-start), #000 calc(100% - var(--fade-end)), transparent 100%);
  }
  .tabbar.scroll-fade {
    /* Shorter than the vertical fade: the strip is one row tall, and eating 24px of a tab
       label is worse than the hint is worth. */
    --fade-start: 0px; --fade-end: 0px;
    -webkit-mask-image: linear-gradient(to right, transparent 0, #000 var(--fade-start), #000 calc(100% - var(--fade-end)), transparent 100%);
    mask-image: linear-gradient(to right, transparent 0, #000 var(--fade-start), #000 calc(100% - var(--fade-end)), transparent 100%);
  }
  .tabbar.scroll-fade.fade-start { --fade-start: var(--sp-lg); }
  .tabbar.scroll-fade.fade-end   { --fade-end: var(--sp-lg); }
  .audit-row { display: flex; align-items: flex-start; gap: var(--sp-ms); padding: var(--sp-sm) var(--sp-xl); border-bottom: 1px solid var(--border); }
  .audit-row:last-child { border-bottom: none; }
  .audit-icon { flex-shrink: 0; margin-top: var(--sp-3xs); }
  .audit-icon.ok { color: var(--success); }
  .audit-icon.fail { color: var(--danger); }
  /* A deliberate skip is not a failure. Warnings used to render in --danger, which is
     why a routine import read as 176 errors out of 188. */
  .audit-icon.notice { color: var(--warn-border); }
  .audit-main { flex: 1; min-width: 0; }
  .audit-action { font-size: var(--fs-sm); color: var(--text-primary); }
  .audit-detail { font-size: var(--fs-xs); color: var(--text-secondary); margin-top: 1px; word-break: break-word; }
  .audit-time { flex-shrink: 0; font-family: var(--font-mono); font-size: var(--fs-xs); color: var(--text-secondary); font-variant-numeric: tabular-nums; padding-top: 1px; }
  .audit-time time { display: block; }
  .audit-count { margin-left: var(--sp-xs); font-family: var(--font-mono); font-size: var(--fs-xs); color: var(--text-secondary); font-variant-numeric: tabular-nums; }

  /* Stat tiles: a hairline grid inside a titled card (the card clips the 1px gaps). */
  .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(128px, 1fr)); gap: 1px; background: var(--border); }
  .stat-tile { background: var(--bg-card); padding: var(--sp-lg); display: flex; flex-direction: column; gap: var(--sp-2xs); }
  .stat-value { font-size: var(--fs-lg); font-weight: 600; color: var(--text-primary); line-height: 1.15; word-break: break-word; }
  .stat-value-sm { font-size: var(--fs-md); }
  .stat-label { font-size: var(--fs-xs); color: var(--text-secondary); }

  /* ─── Sync status bar ──────────────────────────────────────────────────────
     Above the numbers, because "is it working" is read before "how much moved".
     Same colour language as the popup's dot: accent while it runs, accent on
     success, red on failure, amber on a question left waiting. */
  .sync-bar { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--sp-lg); padding: var(--sp-xl); }
  .sync-bar-main { display: flex; align-items: flex-start; gap: var(--sp-md); min-width: 0; }
  /* Nudged off the cap height so the dot reads level with the first line of the title,
     not with the top of the line box. */
  .sync-bar-dot { margin-top: 6px; width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; background: var(--text-secondary); }
  .sync-bar-dot.ok { background: var(--success); }
  .sync-bar-dot.busy { background: var(--accent); }
  .sync-bar-dot.bad { background: var(--danger); }
  .sync-bar-dot.warn { background: var(--warn-border); }
  .sync-bar-text { min-width: 0; }
  .sync-bar-title { font-size: var(--fs-md); font-weight: 600; color: var(--text-primary); }
  /* Backend errors are sentences built from a URL and a status code, with no spaces to
     break on: anywhere is the only wrapping that keeps them inside the card. */
  .sync-bar-error { margin-top: var(--sp-3xs); font-size: var(--fs-xs); color: var(--danger); line-height: 1.45; overflow-wrap: anywhere; }
  .sync-bar-facts { display: flex; flex-wrap: wrap; gap: var(--sp-xl); }
  .sync-fact-label { font-family: var(--font-mono); font-size: var(--fs-xs); text-transform: uppercase; letter-spacing: .06em; color: var(--text-secondary); }
  .sync-fact-value { margin-top: var(--sp-3xs); font-size: var(--fs-sm); color: var(--text-primary); font-variant-numeric: tabular-nums; }

  .sync-types { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-sm); padding: 0 var(--sp-xl) var(--sp-xl); }
  .sync-types-label { font-family: var(--font-mono); font-size: var(--fs-xs); text-transform: uppercase; letter-spacing: .06em; color: var(--text-secondary); margin-right: var(--sp-2xs); }
  .sync-type { display: inline-flex; align-items: baseline; gap: var(--sp-xs); padding: 3px var(--sp-ms); border: 1px solid var(--border); border-radius: 999px; font-size: var(--fs-xs); color: var(--text-secondary); }
  .sync-type b { font-weight: 600; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  /* A type that is switched off still shows its (frozen) total: dimmed says "this is why
     it never moves", which a hidden chip would leave unexplained. */
  .sync-type.off { opacity: .45; }

  /* The group's bookmark baseline, under the per-type chips. */
  .sync-baseline { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--sp-sm); padding: 0 var(--sp-xl) var(--sp-md); }
  .sync-baseline-value { font-size: var(--fs-sm); color: var(--text-primary); overflow-wrap: anywhere; }
  .sync-baseline-note { margin-left: var(--sp-sm); font-size: var(--fs-xs); color: var(--text-secondary); }

  /* The bar and the chips sit between the card head and the tiles, so the tiles need the
     divider back — their 1px gaps only separate them from each other. */
  .settings-section > .stat-grid { border-top: 1px solid var(--border); }

  .spin { animation: spin .8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Narrow widths (small windows, mobile/Orion, or the page opened in a popup-sized
     tab): let the save/test row wrap instead of pushing content off-screen, and tuck
     the horizontal padding in. The connection-status text no longer forces overflow. */
  @media (max-width: 560px) {
    .content { padding: var(--sp-md) var(--sp-sm) var(--sp-5xl); }
    /* The sheet goes nearly edge to edge on a phone. Its 20px inset plus the page
       padding ate a third of the width on an iPhone, which is real: Kesonode runs on
       Orion on iOS today, with a WebDAV backend. */
    .settings-root { --sheet-pad: var(--sp-md); }
    /* auto-fit still fits two 128px columns on a phone, which leaves the numbers and
       their labels fighting for about 60px each. One per row. */
    .stat-grid { grid-template-columns: 1fr; }
    /* Under the buttons on a phone: there is no room for a sentence beside them. */
    .action-row { flex-direction: column; align-items: flex-start; gap: var(--sp-md); }
  }

`;
