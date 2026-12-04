# Getting started with Kesonode

Kesonode syncs your browser data (bookmarks, open tabs, history, and your
installed-extension list) to storage **you** own (Google Drive, Dropbox, GitHub, Gitea /
Forgejo, S3-compatible storage, or WebDAV).
No Kesonode account, no Kesonode server. This guide walks you through your first setup and
adding a second device.

- [Install](#install)
- [First run (onboarding)](#first-run-onboarding)
- [Connecting a backend](#connecting-a-backend)
  - [Google Drive](#google-drive)
  - [Dropbox](#dropbox)
  - [GitHub](#github)
  - [Gitea / Forgejo](#gitea--forgejo)
  - [S3-compatible storage](#s3-compatible-storage)
  - [WebDAV](#webdav)
- [Choosing what to sync](#choosing-what-to-sync)
- [End-to-end encryption](#end-to-end-encryption)
- [Adding a second device](#adding-a-second-device)
- [How syncing works](#how-syncing-works)

## Install

Kesonode is distributed as a local package, not through any extension store. Pick a
version folder under [`插件版本/`](插件版本/) and follow its
[中文安装说明](插件版本/安装说明.md). You can also build and load Kesonode yourself;
see **Build from source** in the [README](README.md). Source builds need your own Google
OAuth client for Drive sync (and a Dropbox app for Dropbox sync), while GitHub, Gitea, S3
and WebDAV need no extra setup.

Kesonode opens its setup wizard in a new tab as soon as it's installed, so there's nothing to
go looking for. Afterwards, click the Kesonode icon for the popup, or open the options page to
change anything.

## First run (onboarding)

On install Kesonode opens a short setup wizard:

1. **Choose where your data goes**: a card each for Google Drive, Dropbox, Nextcloud /
   ownCloud, pCloud, Koofr, Fastmail, Nutstore (坚果云), GitHub, Gitea / Forgejo, S3, and
   WebDAV (other), details below. With Kesonode in Simplified Chinese, Nutstore comes first.
2. **Sign in / enter your credentials** for that backend.
3. **Choose what to sync**: bookmarks are on by default; history, open tabs, and the
   extension list are opt-in.
4. **Choose encryption**: decide, consciously, whether to turn on end-to-end
   encryption. It's off by default; nothing is uploaded until you've made this choice.
5. **Finish**: Kesonode does its first sync and you're done.

You can change any of this later in the options page.

## Connecting a backend

You only connect **one** backend. All your devices must use the **same** backend (and,
if you enable encryption, the **same passphrase**) to sync together.

### Google Drive

1. Select **Google Drive** and click **Connect**.
2. Sign in to your Google account and approve access.
3. That's it. Kesonode uses the `drive.file` scope, so it can only see and touch the
   files it creates, never the rest of your Drive. It writes a small set of JSON files
   to a sync folder — `Konode` by default, `Kesonode` in **Fully separate** mode
   (see [Which folder?](README.md#which-folder-three-compatibility-modes)).

> Works on any Chromium browser (Chrome, Brave, Helium, ungoogled-chromium) and on
> Firefox. The sign-in uses a browser-agnostic flow, not Chrome-only Google
> integration.

### Dropbox

1. Select **Dropbox** and click **Sign in with Dropbox**.
2. Approve access. There is nothing else to fill in: no address, no token.
3. Kesonode's files go to `Apps/Kesonode` in your Dropbox, and its access token can reach
   nothing outside that folder. Deleting the app's access from Dropbox's own settings is
   the other way to disconnect it.

> Like Drive, Dropbox signs in through the browser's auth window, so it needs a browser
> that has one (Firefox for Android has no `identity` API). A source build needs its own
> Dropbox app: **App folder** access, with the "Scoped app" option and
> `files.content.read` / `files.content.write` permissions.

### GitHub

1. Create a **fine-grained personal access token**:
   [github.com/settings/tokens](https://github.com/settings/tokens?type=beta) → **Generate new token**.
2. Scope it to **a single private repository** (create an empty private repo for this,
   e.g. `kesonode-sync`), and grant **Repository permissions → Contents: Read and write**.
3. In Kesonode, select **GitHub**, paste the token and the repository (`owner/repo`, or
   paste the full repo URL; Kesonode normalizes it). This card is GitHub itself
   (api.github.com). For your own server, use the **Gitea / Forgejo** card below — a token
   typed there is never sent to GitHub, and vice versa.
4. Kesonode refuses a **public** repository: your sync data should live in a private one.

### Gitea / Forgejo

1. On your server, create an access token under **Settings → Applications**, with the
   repository permission set to **Read and write**.
2. In Kesonode, select **Gitea / Forgejo** and enter the instance address
   (`git.example.com`; a subdirectory install keeps its path), the token, and the
   repository (`owner/repo`). Create the repository first, and make it private.
3. Plain `http://` is rejected for security (except `http://localhost`), because the token
   travels with every request. The card links straight to your instance's token page once
   the address is one Kesonode would connect to.

### S3-compatible storage

Amazon S3, MinIO, RustFS, Cloudflare R2, Backblaze B2, Wasabi, and anything else that
speaks the S3 API.

1. Create the bucket first — Kesonode doesn't create one — and give the access key
   permission to list, read, write and delete inside it.
2. Select **S3**, then fill in the endpoint (empty means Amazon S3; otherwise
   `s3.example.com`), the bucket, and both keys. **Region** can stay empty: it follows the
   endpoint. The folder inside the bucket defaults to the sync folder name and is under
   **Path prefix**.
3. Self-hosted servers such as MinIO and RustFS are reached at `server/bucket` rather than
   `bucket.server`; **Path-style addressing** is on for a custom endpoint and off for
   Amazon, which is what each expects.

### WebDAV

1. Pick your provider: **Nextcloud / ownCloud**, **pCloud**, **Koofr**, **Fastmail**,
   **Nutstore (坚果云)**, or **WebDAV (other)** for anything else (Synology, kDrive, and so
   on).
2. The presets know the address, so you type less. Nextcloud and ownCloud ask for your
   server's host and Kesonode builds the rest of the path from it and your username; pCloud
   asks whether your account lives in the EU or the US (and needs a paid plan); Koofr,
   Fastmail and Nutstore need no address at all. **WebDAV (other)** takes the full URL,
   which must be `https://`.
3. Enter your **username** and **password**. Use an app password where your provider
   offers one: Nextcloud under Settings → Security, a Koofr app password with your Koofr
   email, a Fastmail app password with Files (WebDAV) access and your full Fastmail
   address, or a Nutstore third-party app password (第三方应用密码, in Nutstore's account
   security settings) with your Nutstore email. A free Nutstore account allows 600
   requests every 30 minutes, so with three or more devices raise **Sync interval** to 120
   seconds under Settings → This device; the card says so too.
4. Plain `http://` is rejected for security (except `http://localhost`). Kesonode creates a
   sync folder for its files: `konode/` by default, `kesonode/` in **Fully separate**
   mode (see [Which folder?](README.md#which-folder-three-compatibility-modes)).

## Choosing what to sync

- **Bookmarks**: on by default. Two-way sync with folders preserved; deletions
  propagate (no old bookmarks quietly coming back). **Exclude bookmarks from sync**, under
  Bookmarks in setup and in Settings → Synced content, lets you tick folders and bookmarks this
  device keeps to itself. Excluding deletes nothing: copies your other devices already have
  stay there, and so do their files in your storage.
- **Open tabs / sessions**, **History**, **Installed-extension list**: opt-in. When
  you turn one on, the browser asks for the matching permission at that moment. If you
  never enable it, Kesonode never holds that permission. Open tabs carry their tab groups;
  the groups' names and colours need one more permission, asked along with Open tabs and
  switchable on its own in Settings.

## End-to-end encryption

Optional, and a conscious choice. It's **off by default**.

- Turn it on in onboarding, or later in **Settings → Cloud & encryption**, in the **Encryption** card
  next to the provider it protects you from. Type a passphrase of at least 12 characters
  (you'll confirm it by re-typing) or **generate a strong key**, which is the safer choice.
- With encryption on, your data is encrypted on your device (AES-256-GCM) **before**
  upload, so your storage provider can't read it.
- **Every device must use the same passphrase.** Kesonode warns you loudly on a mismatch
  rather than silently forking your data.
- **If you lose the passphrase, the encrypted data can't be recovered**. Save it
  somewhere safe (a password manager).

## Adding a second device

1. Install Kesonode on the second browser/device.
2. In onboarding, choose the **same backend** and sign in to the **same account**.
3. If you use encryption, enter the **same passphrase**.
4. The first sync **merges** the two devices non-destructively: your existing local
   bookmarks are kept and combined with what's on the backend.

## How syncing works

- Each device writes one file per data type to your backend. Every sync pulls in each
  other device's file, merges it, and pushes the result back. Both the folder name and
  the file prefix come from the compatibility mode under Settings → Tools & diagnostics:
  `konode/` + `konode_<type>_<device_id>.json` in **Upstream** (the default, so existing
  data stays compatible), `konode/` + `kesonode_*` in **Own file names**, and
  `kesonode/` + `kesonode_*` in **Fully separate**. Every device in one sync group must
  pick the same mode, and switching does not move files that are already there —
  see [Which folder?](README.md#which-folder-three-compatibility-modes).
- **Edit a bookmark and this device uploads in about a second.** Other devices pick it up
  on their next scheduled pull, every 60 seconds by default (adjustable from 30 to 600
  under Settings → This device; 30s is the browser's minimum for a background check). History,
  open tabs and the extension list have no instant path, so they travel on that interval.
- **There's a pull because there's no push.** Every backend is ordinary file storage — a
  Drive folder, a Dropbox app folder, a Git repository, an S3 prefix, a WebDAV folder —
  with no way to tell your other devices that something changed, so each one goes and
  looks on a schedule. That's also why the interval has a floor: 30 seconds is the
  fastest a browser will run an extension's background timer.
- History restore depends on the browser. **Firefox** keeps each page's original visit
  date. **Chromium** browsers give an extension no way to set it, so on Chrome, Brave and
  the rest an arriving page is stamped with the moment it reached you. Visit counts can't
  be restored on either. Treat history as a synced list, not a faithful timeline.

Stuck on something? See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) and the
[中文安装说明](插件版本/安装说明.md).
