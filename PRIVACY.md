# Kesonode Privacy Policy

_Last updated: November 13, 2026_

## The short version

Kesonode is a browser extension that syncs your own browser data to storage **you
control**. We do not run any servers, we do not have a database, and we never
receive your data. Everything you sync goes directly from your browser to the
storage backend **you** choose and sign in to (Google Drive, Dropbox, GitHub, your own
Gitea / Forgejo server, S3-compatible storage, or a WebDAV server). We don't track you, show ads, or use analytics.

In plain terms: **your data stays yours.** Kesonode is the pipe, not the destination.

**One opt-in exception.** The optional AI assistant is OFF unless you enable it and enter
your own API address, key and model. When you ask it a question, a reduced bookmark list
is sent to that address — to a service **you** chose and pay for, never to us. See
[Optional AI assistant](#optional-ai-assistant) for exactly what leaves the device.

## Who this policy covers

This policy applies to the **Kesonode** browser extension ("Kesonode", "we", "us"),
distributed as a local package from this source tree. It explains what data the extension
touches, where that data goes, and what we do (and don't do) with it.

## What data Kesonode accesses

Kesonode only accesses the data types **you turn on**. Nothing is read or synced
unless you enable it and grant the matching browser permission. Depending on your
choices, Kesonode may read:

- **Bookmarks**: your bookmark tree (folders, titles, URLs), so it can be synced.
- **Browsing history**: visited URLs and titles, plus each page's last-visit time and
  visit count, if you enable history sync. Kesonode reads a recent window rather than your
  whole history: 30 days by default, adjustable in Settings, and at most 5,000 pages per
  sync. Local files (`file://`) and browser-internal pages are never included, and neither
  are addresses that carry a sign-in token.
- **Open tabs / sessions**: the URLs and titles of your open tabs, if you enable
  session sync, and which of them share a tab group. Where you allow it, the group's
  name and colour go with it too; without that permission a group travels unnamed.
- **Installed-extension list**: the names, IDs, versions, descriptions, homepage links,
  store links, whether each one is a theme, and whether it is currently enabled, if you
  enable extension-list sync (this surfaces which extensions are "missing on this
  device"). Kesonode reads this list only; it **cannot install, remove, enable, or disable**
  any extension.

Kesonode reads this data **only to sync it to the storage backend you selected.** With the
AI assistant off — the default — it is not used for any other purpose. With it on, only the
reduced bookmark list described in [Optional AI assistant](#optional-ai-assistant) is
used for the question you explicitly asked.

The browser permissions for the more sensitive types (**history**, **open tabs**,
and the **extension list**) are **requested when you turn that type on**, not at
install time. If you never enable them, Kesonode never holds those permissions and
never reads that data. Open tabs asks for the **tab groups** permission in the same
request, where your browser has it, so group names and colours can travel; you can
switch that part off in Settings and keep syncing the tabs.

## Optional AI assistant

Kesonode ships an optional natural-language helper for bookmarks. It is **off by default**,
has **no built-in endpoint or key**, and does nothing at all until all three of these are
true: you turned it on in Settings → AI assistant, you entered an API base URL, an API key
and a model name yourself, and you pressed a button that asks a question. There is no
background call, no automatic classification and no telemetry.

**What is sent, and where.** A single non-streaming HTTPS request goes to the address you
entered, using an OpenAI-compatible `/chat/completions` shape. The request body contains
your question and a **reduced bookmark list**: each entry's title, hostname and folder
path, at most 400 entries. Before the list is built, bookmarks excluded from sync are
removed, non-web URL schemes are dropped, and URLs carrying a token or key in the query
or fragment are skipped. **Never sent:** full URLs (including query strings and fragments),
browsing history, open tabs, extension lists, your storage backend address, sync files,
device identifiers, or any credential other than the API key in the request's
Authorization header. Explaining a sync receipt or pending conflicts sends **only counts,
data-type names and boolean flags** — the receipt's bookmark samples and the parked
conflict payloads (which contain titles and URLs) stay on the device. The endpoint's host
permission is requested only when you first use the feature, and is not requested at
install time.

**Who receives it.** Only the provider whose address you entered. Kesonode operates no
server, proxy or relay, so the maintainer never receives the question, the bookmark list,
the key or the answer. That provider's own privacy policy and retention rules then apply;
choosing the provider is entirely yours, including self-hosted/local endpoints.

**What is stored.** The API base URL, key and model name live in `storage.local` on this
device only, in the same unencrypted-at-rest local store as the other credentials. The
key is never synced to your backend and is deliberately **stripped from every settings
export**, including the encrypted "include credentials" one — a backup you move between
machines must not carry an LLM key. Turning the feature off, or clearing the fields,
stops all further requests immediately; previously sent data is governed by your
provider's policy, not ours.

**What it can change.** Searching and explanations are read-only. The organisation
suggestions are a *plan*: nothing is written to your bookmarks until you tick individual
rows, review a second confirmation that lists every move (source folder → target folder)
and every duplicate group (which one is kept, which ones are removed), and confirm again.
Only then is a pinned restore point taken **before** the first edit. Target folders must
already exist; repeated folder names resolve to the first match, and no folder is created.
Moves and removals are ordinary bookmark edits, so they travel through the normal sync
like any edit you make yourself. Model output is treated as untrusted: returned bookmark
ids are checked against the ids actually sent, and text is rendered as text only.

**How the Firefox build declares this.** The Firefox package states it in the manifest
rather than leaving you to infer it: `data_collection_permissions` is `required: ["none"]`
— nothing is collected at all, by us or by Mozilla — with `optional: ["bookmarksInfo"]`,
Mozilla's category for bookmark names, websites and folder names, which is precisely
what a question sends. The switch in Settings → AI assistant is the consent in
substance: the feature is off until you turn it on, and turning it off stops every
further request immediately.

## Software update

Settings → Tools & diagnostics → Software update can look for a newer release and install it. Both
steps are things you start; neither happens on its own.

**Checking for updates** sends one request to `api.github.com` (GitHub's public API) and
reads the newest release of this repository. It carries nothing of yours: no bookmarks,
no browsing history, no open tabs, no extension list, no credentials, no device
identifier. Nothing is sent at all unless you press "Check for updates" under Advanced
options, and the button is not pressed for you. Pressing the main "Upgrade now" button
makes no network request: the package is the zip you already downloaded.

**Installing an update** (Chromium only) needs the folder Kesonode is loaded from. You
pick that folder yourself, in the browser's own folder picker, and the browser asks
whether Kesonode may write to it. That permission is for that one folder, can be revoked
at any time, and is used for nothing else. The update writes the new version's files
into the folder, deletes the files the new version does not have (Vite names its chunks
after their contents, so a release leaves chunks behind that the next one does not use),
and keeps the version it replaced in a `.kesonode-backup/` subfolder inside it. **No file
leaves your device**: the package is the one you picked on your disk, it is read from
there and written back to disk, and nothing is uploaded. Before anything is written, the
package's manifest key is compared with the installed one; an update that would change
the extension ID — and with it every setting — is refused.

**Firefox** gives extensions no way to write to a local folder, so the same page offers
a small script instead. It runs as an ordinary program on your machine, reads the zip
you downloaded, and writes it into `~/Downloads/Kesonode`; it sends nothing anywhere.

## Where your data goes

When you set up Kesonode, you choose **one** storage backend and sign in to it with
your own account:

- **Google Drive** (via Google sign-in),
- **GitHub** (via a personal access token you create), or
- a **WebDAV server** (your own, or a provider you use).

Your synced data is written **directly from your browser to that backend, under your
own account.** Kesonode operates **no servers of its own** and therefore never
receives, stores, processes, or has access to your synced data. We cannot see your
bookmarks, history, tabs, or extension list.

Each backend is operated by a third party (Google, GitHub, or your WebDAV provider).
Once your data is stored there, it is also subject to **that provider's** privacy
policy and terms. Kesonode is not affiliated with these providers.

## Your credentials

The credentials you enter (a Google OAuth token, a GitHub personal access token, or
a WebDAV username and password) are stored **only on your device**, in the browser's own
local extension storage (`storage.local`). They are used solely to
authenticate to the backend you chose. They are **never transmitted to us** (we have
no server to transmit them to) and are not shared with anyone else.

Browser extensions do not have access to the operating system's secure credential
store, so these credentials are held in standard local extension storage. They never
leave your device except as part of the authenticated request to your chosen
backend.

The **encryption passphrase** (if you enable end-to-end encryption) is held the same
way, in local extension storage on your device. It has to be available to the
extension without you present so that background sync can keep running unattended, so
it cannot be locked behind a prompt. It is never uploaded and never leaves your
device. Note that, like the browser's own stored data, it is therefore readable by
someone with full access to your device's browser profile; end-to-end encryption
protects your data on the **storage backend** (which never sees the passphrase), not
against an attacker who already controls your device.

### Settings backup

Settings → Tools & diagnostics can export your configuration as a single JSON file, so that
another browser can be set up from it without retyping anything. **The default export
contains no credentials at all**: it carries the storage providers, folders, schedules,
preferences and device ID, but not the WebDAV password, the GitHub token, the Google
refresh token or the encryption passphrase. A restore recreates the setup and then asks
you to sign in again (or, when the server and account are unchanged, keeps the
credentials this browser already holds).

If you tick **Include sign-in credentials**, Kesonode adds those secrets and encrypts
the entire contents with a password you choose (AES-256-GCM, the same construction as
the synced data). The file is only ever written in that encrypted form: choosing the
option without a password does not produce a plaintext file. The password is not stored
anywhere, so a lost password means the backup cannot be opened.

Files exported by older versions (format v1) did carry their credentials in plain text.
They remain importable, and the import still shows the risk confirmation that names
them; a checksum detects accidental damage but is not a lock.

Treat any credentials-bearing backup exactly like a password. Do not put it in cloud
storage you share, send it in a chat, or attach it to a bug report. The default export
is safe to hand to another install; the encrypted one is only as safe as its password.

## Optional end-to-end encryption

Kesonode offers **optional** end-to-end encryption (AES-256-GCM, with a key derived
from a passphrase you set). During setup you make an **explicit choice** whether to
turn it on. It is **off by default**, but nothing is uploaded until you have
consciously decided. When you enable it, your synced data is encrypted on your
device **before** it is uploaded, so the contents are unreadable to the storage
provider and to anyone who obtains the stored files. You hold the passphrase; if you
lose it, the encrypted data cannot be recovered, and every device must use the same
passphrase (Kesonode warns you on a mismatch rather than silently failing).

If you choose **not** to encrypt, your synced data (bookmarks, and any of history,
open tabs, or the extension list you enable) is stored on your chosen backend in
readable form. Choose encryption if your storage might be seen by anyone but you.

Even with encryption on, a small amount of **metadata** in each sync file is not
encrypted: the storage provider can see that Kesonode sync files exist, roughly how
many devices you sync (each has a random identifier), the **name each device goes by**
(by default your browser and operating system, for example "Brave on Windows 10/11",
which you can change in Settings), the **browser and engine** each device runs (for
example "Brave" and "Chromium", with no version), which data type each file holds, and
when it was last written, but **not its contents**. Each file also
carries a checksum of the (unencrypted) content so your devices can tell identical
data apart from changed data; it cannot be reversed into your data, but someone who
already had an exact copy of your entire data set could use it to confirm the match.

**Your passphrase is the protection.** Encrypted files sit on storage that the
provider (or anyone who obtains them) can read, which means a passphrase can be
guessed *offline*, without Kesonode being able to slow the attempts down. Kesonode uses
a deliberately slow key derivation (PBKDF2, 600,000 rounds) to make each guess
expensive, requires at least 12 characters for a new passphrase, and offers a
**generated key**, the option we recommend, as it is effectively impossible to
guess. A short or common passphrase weakens the encryption no matter how strong the
algorithm is.

## Google API services (Limited Use)

When you choose Google Drive, Kesonode uses the **`drive.file`** scope, which grants
access **only to the files Kesonode itself creates** in your Drive. It cannot see or
touch any of your other Drive files.

Kesonode's use and transfer of information received from Google APIs adheres to the
[Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
including the **Limited Use** requirements. We use this access solely to read and
write your sync files at your direction; we do not transfer or sell this data, and we
do not use it for advertising or any purpose other than providing the sync feature.

## What we do *not* do

- We do **not** run servers or databases that hold your data.
- We do **not** collect analytics, usage statistics, or telemetry.
- We do **not** use tracking, advertising, or fingerprinting.
- We do **not** sell, rent, or share your data with anyone. The opt-in AI assistant sends
  a reduced bookmark list to the provider **you** configured; we never receive it (see
  [Optional AI assistant](#optional-ai-assistant)).

## Data retention and deletion

Because Kesonode stores nothing on its own infrastructure, **you control retention**:

- **On your device:** uninstalling the extension removes its local data, including
  your stored credentials and settings. Kesonode also keeps a short **activity log**
  (recent sync events) **on your device only**. It is never uploaded and is cleared
  when you uninstall.
- **Access you granted:** uninstalling deletes Kesonode's copy of a credential but cannot
  withdraw the permission at the other end, because that lives in your provider's account.
  To finish the job, remove Kesonode's Drive access under
  [Google account permissions](https://myaccount.google.com/permissions), delete the
  GitHub token you created, or revoke the WebDAV app password.
- **On your backend:** you can delete the files Kesonode created in its sync folder at
  any time, directly through that provider. The folder is called `Konode` / `konode` in
  the two compatibility modes and `Kesonode` / `kesonode` in **Fully separate** mode;
  see [Which folder?](README.md#which-folder-three-compatibility-modes). Both folders
  may exist if you switched modes, so check for both when deleting everything.

## Children's privacy

Kesonode is a general-purpose utility and is not directed at children. It does not
knowingly collect data from children.

## Your rights (GDPR and similar)

Because your data never reaches us, **you** act as the controller of your own data:
it lives in your browser and in the storage account you chose. You can access,
export, or delete it directly through your device and your storage provider at any
time. If you have questions about how the extension handles data, contact us using
the details below.

## Changes to this policy

If we update this policy, we will revise the "Last updated" date above and ship the new
version with the source tree and the release folders under `插件版本/`.

## Contact

Kesonode is distributed locally and has no issue tracker, support address or store
listing of its own. Nothing in this extension sends data to a maintainer: credentials
stay on your device, sync data goes only to the backend you configured, and the optional
AI assistant's requests go only to the endpoint you configured — never to us.

_This policy ships with the source tree and applies to every build of Kesonode, including
the packages under `插件版本/` and builds you make yourself from source._
