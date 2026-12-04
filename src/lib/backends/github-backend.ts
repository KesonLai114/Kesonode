import type { IBackend, BackendConfig, BackendType, DataType, PeerFile, PeerPull, SyncPacket } from "@/lib/types";
import { withRetry, withPeerRetry, HttpError, defaultShouldRetry, rateLimitMessage } from "@/lib/utils/retry";
import { logger } from "@/lib/utils/logger";
import { observedFetch } from "@/lib/utils/server-clock";
import { utf8ToBase64 } from "@/lib/utils/base64";
import { folderPath, isPeerFileName, packetFileName, peerDeviceIdFromName } from "@/lib/compat/protocol";

const GITHUB_API = "https://api.github.com";

/**
 * Coerce whatever the user pasted into the Repository field to an `owner/repo`
 * slug. Accepts `owner/repo`, an `https://github.com/owner/repo` URL (with or
 * without a `.git` suffix or trailing slash), and the `git@github.com:owner/repo`
 * SSH form. The GitHub API 404s on a trailing slash or a full URL, so this keeps
 * the field forgiving instead of failing with a confusing "not found".
 */
export function normalizeRepoSlug(input: string | undefined): string {
  return (input ?? "")
    .trim()
    .replace(/^git@github\.com:/i, "")
    .replace(/^https?:\/\/(www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
}

/**
 * What a repository's own metadata says about whether it is empty: true empty, false not,
 * null when only the branch list can tell. GitHub names a default branch even for an empty
 * repository (`default_branch: "main"` with no commits), so that field alone no longer
 * answers it; Gitea and Forgejo carry `empty`.
 */
export function emptyFromMetadata(repo: { empty?: boolean; default_branch?: string | null }): boolean | null {
  if (repo.empty === true || !repo.default_branch) return true;
  if (repo.empty === false) return false;
  return null;
}

/** The settings block a git forge backend reads: GitHub's, or Gitea's minus its `url`. */
export interface ForgeSettings {
  token?: string;
  repo?: string;
  branch?: string;
  path?: string;
}

/**
 * The GitHub contents API backend, and the base of `GiteaBackend` (Gitea and Forgejo,
 * whose contents API is shaped like GitHub's). What differs per forge lives in the
 * overridable members below; everything under them is shared.
 */
export class GitHubBackend implements IBackend {
  readonly type: BackendType = "github" as const;
  /** Peer files this sync could not read; the engine surfaces these as a visible problem. */
  readonly failedPeers: string[] = [];
  /**
   * Did the GitHub API meter us during this backend's use?
   *
   * GitHub answers an exhausted quota with **403**, not 429, and says so in headers rather
   * than in the status: `x-ratelimit-remaining: 0` for the hourly limit, `retry-after` for
   * the secondary (burst) one. Read as a plain 403 it looked like a permissions problem, so
   * the cycle failed with "GitHub list failed: 403" every minute and never backed off. The
   * engine reads this after a cycle and parks automatic sync for a whole window. Per-instance
   * working state, never part of the wire format.
   */
  rateLimited = false;

  constructor(protected config: BackendConfig) {}

  /** Is this response GitHub saying "over your rate limit" rather than "not allowed"? */
  private isRateLimited(res: Response): boolean {
    if (res.status !== 403 && res.status !== 429) return false;
    if (res.status === 429) return true;
    let remaining: string | null = null;
    let retryAfter: string | null = null;
    try {
      remaining = res.headers?.get?.("x-ratelimit-remaining") ?? null;
      retryAfter = res.headers?.get?.("retry-after") ?? null;
    } catch {
      return false; // a stubbed or exotic Response without headers
    }
    return remaining === "0" || !!retryAfter;
  }

  /**
   * The error for a failed response, with a rate-limit refusal named as such and flagged so
   * the engine can park automatic sync instead of repeating it every interval.
   */
  private httpError(res: Response, message: string): HttpError {
    const limited = this.isRateLimited(res);
    if (limited) {
      this.rateLimited = true;
      return new HttpError(res.status, `${message} ${rateLimitMessage("GitHub")}`, true);
    }
    return new HttpError(res.status, message);
  }

  isConfigured(): boolean {
    const s = this.settings;
    return !!(s?.token && s?.repo);
  }

  // ── What differs per forge. GitHub's answers here; GiteaBackend overrides them. ──

  /** The name the log lines and error messages use. */
  protected get forgeName(): string { return "GitHub"; }
  /** Where `/user` and `/repos/…` live, without a trailing slash. */
  protected get api(): string { return GITHUB_API; }
  protected get settings(): ForgeSettings | undefined { return this.config.github; }
  /** May `GET /user` refuse the token while the repository still works? */
  protected get userCheckOptional(): boolean { return false; }
  /** Anything wrong with the settings before a request is made, or null. */
  protected settingsProblem(): string | null { return null; }

  /** Every public operation's first step: never let a bad address carry the token. */
  private assertSettings(): void {
    const problem = this.settingsProblem();
    if (problem) throw new Error(problem);
  }

  protected get forge(): ForgeSettings {
    const s = this.settings;
    if (!s?.token) throw new Error(`${this.forgeName} token not configured`);
    return s;
  }

  protected get branch(): string { return this.forge.branch ?? "main"; }
  protected get path(): string { return this.forge.path ?? folderPath(); }
  /** `owner/repo`, tolerant of a pasted URL / `.git` suffix / trailing slash. */
  protected get repoSlug(): string { return normalizeRepoSlug(this.forge.repo); }

  protected headers(): HeadersInit {
    return {
      Authorization: `Bearer ${this.forge.token}`,
      "Content-Type": "application/json",
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
  }

  /** The Contents API URL for one file or folder, with the branch as a query parameter.
   *
   *  Every path segment and the branch are percent-encoded. Left raw, a configured folder
   *  or branch containing a space, `#` or `%` produced a different URL than the one meant
   *  (the fragment swallowed everything after `#`), so the folder looked empty and a
   *  restore point looked absent. */
  protected contentsUrl(path: string, branch?: string): string {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const base = `${this.api}/repos/${this.repoSlug}/contents/${encoded}`;
    return branch === undefined ? base : `${base}?ref=${encodeURIComponent(branch)}`;
  }

  /** How a file's BYTES are read. GitHub answers the contents URL with them for `raw`;
   *  Gitea ignores that and needs the repo's raw endpoint instead. */
  protected rawRequest(filePath: string): { url: string; headers: Record<string, string> } {
    return {
      url: this.contentsUrl(filePath, this.branch),
      headers: { ...(this.headers() as Record<string, string>), Accept: "application/vnd.github.raw+json" },
    };
  }

  /** GitHub's contents API creates and updates with the same PUT. Gitea creates with POST. */
  protected writeMethod(_sha: string | null): "PUT" | "POST" { return "PUT"; }

  /** A write that lost a race on our own file: re-read the `sha` and try again. */
  protected isWriteConflict(status: number): boolean { return status === 409; }

  /** What a 403 on the repository usually means for this forge's tokens. */
  protected get noAccessHint(): string {
    return "For Fine-grained tokens: ensure Contents → Read & Write is enabled.";
  }

  /** The likely cause when the first commit of an empty repository is refused. */
  protected get cannotWriteHint(): string {
    return "The token likely doesn't have Contents: write on this repository.";
  }

  async connect(): Promise<void> {
    if (!this.forge.token) throw new Error("No token configured");
    if (!this.forge.repo) throw new Error("No repository configured");
    const problem = this.settingsProblem();
    if (problem) throw new Error(problem);
    logger.info(`${this.forgeName} connected`, this.forge.repo ?? "");
  }

  async disconnect(): Promise<void> {}

  async upload(packet: SyncPacket): Promise<void> {
    // Ensure repo is initialized before first upload
    await this.ensureRepoInitialized();

    const branch = this.branch;
    const filename = `${this.path}/${packetFileName(packet.data_type, packet.device_id)}`;
    // Same UTF-8-then-base64 as before, via the shared helper — the old
    // btoa(unescape(encodeURIComponent(…))) idiom is byte-identical but leans on
    // deprecated `unescape` and was duplicated per call site.
    const content = utf8ToBase64(JSON.stringify(packet, null, 2));

    await withRetry(
      async () => {
        // Re-read the SHA on every attempt. GitHub's Contents API is eventually
        // consistent, so right after a write a stale SHA can come back and cause a
        // 409 ("…does not match <sha>"); backing off and re-reading lets it settle.
        const sha = await this.getFileSHA(filename, branch);
        const body: Record<string, unknown> = {
          message: `sync: ${packet.data_type} [${packet.device_id.slice(0, 8)}]`,
          content,
          branch,
        };
        if (sha) body.sha = sha;

        const res = await observedFetch(
          this.contentsUrl(filename),
          { method: this.writeMethod(sha), headers: this.headers(), body: JSON.stringify(body) }
        );
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw this.httpError(res, `${this.forgeName} upload failed: ${res.status}. ${err.message ?? ""}`);
        }

        logger.info(`${this.forgeName}.upload`, `${packet.data_type} → ${filename}`);
      },
      {
        // A 409 here is a stale-SHA conflict on our *own* file — retry it (with
        // backoff, re-reading the SHA) on top of the default transient set. Gitea says
        // 422 for the same thing, so the predicate is per forge.
        maxAttempts: 5,
        shouldRetry: (e) =>
          defaultShouldRetry(e) || (e instanceof HttpError && this.isWriteConflict(e.status)),
      }
    );
  }

  private repoInitialized = false;

  private async ensureRepoInitialized(): Promise<void> {
    if (this.repoInitialized) return;
    // Before ANY request: a plain http:// Gitea instance would otherwise carry the token
    // on the first call, which is the one thing this check exists to prevent.
    const problem = this.settingsProblem();
    if (problem) throw new Error(problem);

    const repoRes = await observedFetch(
      `${this.api}/repos/${this.repoSlug}`,
      { headers: this.headers() }
    );

    if (!repoRes.ok) {
      throw new Error(
        repoRes.status === 404
          ? `Repository '${this.repoSlug}' not found. Create it on ${this.forgeName} first.`
          : `${this.forgeName} repo check failed: ${repoRes.status}`
      );
    }

    const repoData = await repoRes.json();

    // Refuse to sync browser data to a public repo — with E2EE off (the default)
    // it would publish bookmarks/history to the open internet.
    if (repoData.private === false) {
      throw new Error(
        `Repository '${this.repoSlug}' is public. Refusing to sync your browser data to a public repo. Make it private and retry.`
      );
    }

    // If repo is empty (no commits), initialize it. A named default branch is NOT proof
    // it has commits: GitHub gives brand-new empty repos one too.
    if (await this.isRepoEmpty(repoData)) {
      const initRes = await observedFetch(`${this.api}/repos/${this.repoSlug}/contents/README.md`, {
        method: this.writeMethod(null),
        headers: this.headers(),
        body: JSON.stringify({
          message: "chore: initialize Kesonode sync repository",
          content: btoa("# Kesonode Sync\n\nThis repository is used by the Kesonode browser extension to sync browser data.\n"),
          // The CONFIGURED branch, not a hardcoded "main". Every other request here uses
          // `this.branch`, so pinning the first commit to main meant a user who had set
          // any other branch got their initial commit on a branch nothing else ever
          // touches — and then every single upload failed against a branch that did not
          // exist. On an empty repo this call is what creates the branch.
          branch: this.branch,
        }),
      });
      // The result was thrown away, and `repoInitialized` was set regardless. A token
      // without write access fails HERE, where we know exactly what went wrong — but
      // the error surfaced later as an unexplained upload failure instead, once per data
      // type, with nothing pointing at the real cause.
      if (!initRes.ok) {
        throw this.httpError(
          initRes,
          `Couldn't initialize '${this.repoSlug}': writing the first commit failed (HTTP ${initRes.status}). ${this.cannotWriteHint}`
        );
      }
    }

    this.repoInitialized = true;
  }

  /** Empty only when the branch LIST is empty — never infer it from the configured branch. */
  private async isRepoEmpty(repo: { empty?: boolean; default_branch?: string | null }): Promise<boolean> {
    const known = emptyFromMetadata(repo);
    if (known !== null) return known;
    const res = await observedFetch(`${this.api}/repos/${this.repoSlug}/branches?per_page=1`, {
      headers: this.headers(),
      cache: "no-store",
    });
    if (!res.ok) throw new HttpError(res.status, `Branch check failed (HTTP ${res.status})`);
    const branches: unknown = await res.json();
    return Array.isArray(branches) && branches.length === 0;
  }

  private async getFileSHA(path: string, branch: string): Promise<string | null> {
    const res = await observedFetch(
      this.contentsUrl(path, branch),
      // GitHub sends `Cache-Control: max-age=60` on contents reads, so the browser
      // HTTP cache can hand back a stale SHA right after a write — which then makes
      // the next PUT 409 ("does not match"). `no-store` forces a fresh read.
      { headers: this.headers(), cache: "no-store" }
    );
    // 404 = the file doesn't exist yet → create it (no sha). Any OTHER non-ok
    // (500, 403 rate-limit, network blip) is NOT "no file" — throw so the upload's
    // withRetry can back off and re-read, instead of silently omitting the sha and
    // turning a transient read failure into a spurious 409/422 create attempt.
    if (res.status === 404) return null;
    if (!res.ok) throw this.httpError(res, `GitHub SHA read failed: ${res.status}`);
    return (await res.json()).sha ?? null;
  }

  /** The blob SHA of a named file, which GitHub will only accept back as a condition for
   *  replacing exactly that revision (a stale one gets 409). Null when the file is absent. */
  async getFileVersion(name: string): Promise<string | null> {
    return this.getFileSHA(`${this.path}/${name}`, this.branch);
  }

  /** PUT whose `sha` names the revision it replaces, so a concurrent write is refused
   *  instead of silently overwritten. Returns false on 409/422 — someone got there first,
   *  and the caller re-reads and merges again. */
  async putFileIfVersion(name: string, content: string, version: string | null): Promise<boolean> {
    this.assertSettings();
    await this.ensureRepoInitialized();
    const filename = `${this.path}/${name}`;
    const body: Record<string, unknown> = {
      message: `snapshot: ${name}`, content: utf8ToBase64(content), branch: this.branch,
    };
    if (version) body.sha = version;
    const res = await observedFetch(this.contentsUrl(filename), {
      method: this.writeMethod(version), headers: this.headers(), body: JSON.stringify(body),
    });
    // 409: the sha we named is no longer the current one. 422 with NO sha is the same
    // fact — the file exists, someone created it since we looked. A 422 WITH a sha means
    // GitHub refused for an unrelated reason (content too large, unreadable encoding),
    // which no amount of re-reading and merging can fix: surface it instead of reporting
    // a lost race after four doomed attempts.
    if (this.isWriteConflict(res.status) || (res.status === 422 && !version)) return false;
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw this.httpError(res, `${this.forgeName} putFile failed: ${res.status}. ${err.message ?? ""}`);
    }
    return true;
  }

  /** One listing and download pass, with an optional blob-sha short circuit. */
  private async pull(
    data_type: DataType, excludeDeviceId: string | undefined,
    known?: Record<string, string>,
  ): Promise<PeerPull> {
    this.assertSettings();
    return withRetry(async () => {
      const res = await observedFetch(
        this.contentsUrl(this.path, this.branch),
        { headers: this.headers(), cache: "no-store" }
      );
      // 404 = the sync folder doesn't exist yet (no peers). Any other non-OK is a
      // transient/real error — throw so withRetry retries it and a persistent failure
      // surfaces, instead of silently masquerading as "no peers" (which would hide the
      // peers' data and let this device overwrite the group with its own).
      if (res.status === 404) return { fetched: [], unchanged: [] };
      if (!res.ok) throw this.httpError(res, `GitHub list failed: ${res.status}`);
      const files: Array<{ name: string; sha?: string }> = await res.json();
      const fetched: PeerPull["fetched"] = [];
      const unchanged: PeerFile[] = [];
      for (const m of files) {
        if (!isPeerFileName(m.name, data_type)) continue;
        const deviceId = peerDeviceIdFromName(m.name, data_type);
        if (!deviceId) continue;
        if (excludeDeviceId && deviceId === excludeDeviceId) continue;
        // The git blob sha is a hash of the bytes: equal means equal content.
        const file: PeerFile = { device_id: deviceId, marker: m.sha ?? null, exact: true };
        if (known && file.marker && known[deviceId] === file.marker) {
          unchanged.push(file);
          continue;
        }
        let r: Response;
        try {
          r = await withPeerRetry(async () => {
            const raw = this.rawRequest(`${this.path}/${m.name}`);
            const res = await observedFetch(raw.url, { headers: raw.headers, cache: "no-store" });
            if (!res.ok) throw this.httpError(res, `HTTP ${res.status}`);
            return res;
          });
        } catch (err) {
          const detail = err instanceof HttpError
            ? `HTTP ${err.status}`
            : err instanceof Error ? err.message : String(err);
          this.failedPeers.push(`${m.name} (${detail})`);
          logger.warn(
            `${this.forgeName}.downloadAll`,
            `Couldn't download ${m.name} (${detail}) — that device is left out of this sync`
          );
          continue;
        }
        try {
          fetched.push({ packet: JSON.parse(await r.text()) as SyncPacket, file });
        } catch {
          this.failedPeers.push(`${m.name} (unreadable JSON)`);
          logger.warn(`${this.forgeName}.downloadAll`, `Skipping unreadable sync file: ${m.name}`);
        }
      }
      return { fetched, unchanged };
    });
  }

  async downloadAll(data_type: DataType, excludeDeviceId?: string): Promise<SyncPacket[]> {
    return (await this.pull(data_type, excludeDeviceId)).fetched.map((f) => f.packet);
  }

  /** Skip a peer whose blob sha is the one this device last read. */
  async downloadChanged(
    data_type: DataType, excludeDeviceId: string, known: Record<string, string>
  ): Promise<PeerPull> {
    return this.pull(data_type, excludeDeviceId, known);
  }

  async putFile(name: string, content: string): Promise<void> {
    await this.ensureRepoInitialized();
    const filename = `${this.path}/${name}`;
    const encoded = utf8ToBase64(content);
    await withRetry(
      async () => {
        const sha = await this.getFileSHA(filename, this.branch);
        const body: Record<string, unknown> = { message: `snapshot: ${name}`, content: encoded, branch: this.branch };
        if (sha) body.sha = sha;
        const res = await observedFetch(this.contentsUrl(filename), {
          method: this.writeMethod(sha), headers: this.headers(), body: JSON.stringify(body),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw this.httpError(res, `${this.forgeName} putFile failed: ${res.status}. ${err.message ?? ""}`);
        }
      },
      { maxAttempts: 5, shouldRetry: (e) => defaultShouldRetry(e) || (e instanceof HttpError && this.isWriteConflict(e.status)) }
    );
  }

  /** One file's bytes, or null when it is absent. */
  async getFile(name: string): Promise<string | null> {
    this.assertSettings();
    return withRetry(async () => {
      const raw = this.rawRequest(`${this.path}/${name}`);
      const res = await observedFetch(raw.url, { headers: raw.headers, cache: "no-store" });
      if (res.status === 404) return null;
      if (!res.ok) throw this.httpError(res, `GitHub getFile failed: ${res.status}`);
      return res.text();
    });
  }

  async listFiles(prefix: string): Promise<string[]> {
    this.assertSettings();
    return withRetry(async () => {
      const res = await observedFetch(
        this.contentsUrl(this.path, this.branch),
        { headers: this.headers(), cache: "no-store" }
      );
      if (res.status === 404) return [];
      if (!res.ok) throw this.httpError(res, `GitHub list failed: ${res.status}`);
      const files: Array<{ name: string }> = await res.json();
      return files.map(f => f.name).filter(n => n.startsWith(prefix));
    });
  }

  async deleteFile(name: string): Promise<void> {
    this.assertSettings();
    const filename = `${this.path}/${name}`;
    await withRetry(async () => {
      const sha = await this.getFileSHA(filename, this.branch);
      if (!sha) return; // already gone
      const res = await observedFetch(this.contentsUrl(filename), {
        method: "DELETE", headers: this.headers(),
        body: JSON.stringify({ message: `snapshot: delete ${name}`, sha, branch: this.branch }),
      });
      if (!res.ok && res.status !== 404) throw this.httpError(res, `GitHub DELETE failed: ${res.status}`);
    });
  }


  async testConnection(): Promise<{ ok: boolean; message: string }> {
    try {
      if (!this.forge.token) return { ok: false, message: "No token. Paste a Personal Access Token or Fine-grained token" };
      const settingsProblem = this.settingsProblem();
      if (settingsProblem) return { ok: false, message: settingsProblem };

      // Verify token works. `no-store` matters beyond the obvious: this response is also
      // the clock measurement's ping, and a cached Date is minutes old.
      const userRes = await observedFetch(`${this.api}/user`, { headers: this.headers(), cache: "no-store" });
      if (userRes.status === 429) return { ok: false, message: rateLimitMessage(this.forgeName) };
      // A Gitea token scoped to the repository alone is refused here and still syncs, so
      // there it only costs the name in the result.
      const userSkipped = userRes.status === 403 && this.userCheckOptional && !!this.forge.repo;
      if (!userRes.ok && !userSkipped) {
        // Gitea can refuse `/user` to a token scoped to one repository while that
        // repository works perfectly, so for a forge that says so the repo check below
        // is the real test.
        return {
          ok: false,
          message: userRes.status === 401
            ? "Invalid token. Check it hasn't expired"
            : userRes.status === 404
              ? `No ${this.forgeName} API at ${this.api}. Check the address.`
              : `Token check failed (HTTP ${userRes.status})`,
        };
      }
      const user: { login?: string } = userSkipped ? {} : await userRes.json();
      const who = user.login ? `@${user.login}` : "Token accepted";

      if (!this.forge.repo) return { ok: true, message: `${user.login ? `Signed in as @${user.login}` : who}. Set a repository below` };

      // Check repo access (also a clock measurement: never answer from the HTTP cache)
      const repoRes = await observedFetch(`${this.api}/repos/${this.repoSlug}`, { headers: this.headers(), cache: "no-store" });

      if (repoRes.status === 404) {
        return {
          ok: false,
          message: `Repository '${this.repoSlug}' not found. Create it on ${this.forgeName} (private) then retry.`,
        };
      }
      if (repoRes.status === 403) {
        return {
          ok: false,
          message: `No access to '${this.repoSlug}'. ${this.noAccessHint}`,
        };
      }
      if (!repoRes.ok) {
        return { ok: false, message: `Repo check failed (HTTP ${repoRes.status})` };
      }

      const repo = await repoRes.json();
      if (repo.private === false) {
        return {
          ok: false,
          message: `'${repo.full_name}' is a public repository. Your synced data would be visible to everyone. Use a private repo.`,
        };
      }
      let isEmpty = emptyFromMetadata(repo) === true;

      // Verify the BRANCH as well. A typo here passed this test and then 404'd on every
      // upload — and 404 isn't retried, so the sync failed permanently while the test
      // still said everything was fine. Skipped for an empty repo: it has no branches
      // yet, the first upload creates one.
      if (!isEmpty) {
        const branch = this.branch;
        const brRes = await observedFetch(
          `${this.api}/repos/${this.repoSlug}/branches/${encodeURIComponent(branch)}`,
          { headers: this.headers() }
        );
        if (brRes.status === 404) {
          // GitHub names a default branch even for an empty repo. A 404 on the configured
          // branch is only a typo if the repository actually has commits.
          isEmpty = await this.isRepoEmpty(repo);
          if (!isEmpty) {
            return {
              ok: false,
              message: `Branch '${branch}' doesn't exist in ${repo.full_name}. Its default branch is '${repo.default_branch}'.`,
            };
          }
        } else if (!brRes.ok) {
          return { ok: false, message: `Branch check failed (HTTP ${brRes.status})` };
        }
      }

      return {
        ok: true,
        message: `@${user.login || this.forgeName} → ${repo.full_name}${isEmpty ? " (empty repo, will initialize on first sync)" : ` (${this.branch})`}`,
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "Connection failed" };
    }
  }
}
