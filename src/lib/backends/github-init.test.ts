import { describe, it, expect, afterEach, vi } from "vitest";
import { GitHubBackend } from "./github-backend";
import type { BackendConfig } from "@/lib/types";

// Initializing an empty repository threw away the result of the call that creates the
// first commit and set `repoInitialized = true` either way. A token without Contents:
// write failed right there — where we know exactly what went wrong — but the user saw it
// later as an unexplained upload failure, once per data type, with nothing naming the
// cause. The same eight lines also pinned that first commit to "main" while every other
// request used the configured branch.

const cfg = (branch?: string): BackendConfig => ({
  type: "github", label: "GitHub", enabled: true,
  github: { token: "t", repo: "owner/repo", ...(branch ? { branch } : {}) },
});

/** An EMPTY private repo (no default_branch), with the README PUT answering `initStatus`. */
function emptyRepo(initStatus: number): { puts: Array<Record<string, unknown>> } {
  const puts: Array<Record<string, unknown>> = [];
  vi.stubGlobal("fetch", (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "PUT") {
      puts.push(JSON.parse(init.body ?? "{}"));
      // ONLY the README (the initializing commit) answers `initStatus`. The data file that
      // follows always succeeds — otherwise a test asserting the init failure would pass
      // just because the later upload failed too, which is how it passed with the check
      // deleted.
      const isInit = String(url).includes("README.md");
      const status = isInit ? initStatus : 201;
      return Promise.resolve({
        ok: status >= 200 && status < 300, status,
        text: () => Promise.resolve(""), json: () => Promise.resolve({}),
      } as Response);
    }
    // repo metadata: private, and empty (no default_branch)
    return Promise.resolve({
      ok: true, status: 200,
      json: () => Promise.resolve({ private: true }),
    } as Response);
  });
  return { puts };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("GitHub: initializing an empty repository", () => {
  it("fails loudly when the first commit can't be written", async () => {
    emptyRepo(403); // token without Contents: write

    await expect(
      new GitHubBackend(cfg()).upload({
        version: "1.0", device_id: "d1", timestamp: "2026-07-31T10:00:00.000Z",
        data_type: "bookmarks", checksum: "a".repeat(64), encrypted: false, payload: "[]",
      })
    ).rejects.toThrow(/403/);
  });

  it("names the likely cause rather than just the status", async () => {
    emptyRepo(403);

    await expect(
      new GitHubBackend(cfg()).upload({
        version: "1.0", device_id: "d1", timestamp: "2026-07-31T10:00:00.000Z",
        data_type: "bookmarks", checksum: "a".repeat(64), encrypted: false, payload: "[]",
      })
    ).rejects.toThrow(/Contents: write/);
  });

  it("writes the first commit to the CONFIGURED branch, not always main", async () => {
    // Pinning it to main put the initial commit on a branch nothing else touched, and
    // then every upload failed against a branch that did not exist.
    const { puts } = emptyRepo(201);

    await new GitHubBackend(cfg("konode")).upload({
      version: "1.0", device_id: "d1", timestamp: "2026-07-31T10:00:00.000Z",
      data_type: "bookmarks", checksum: "a".repeat(64), encrypted: false, payload: "[]",
    });

    const readme = puts.find((p) => String(p.message).includes("initialize"));
    expect(readme?.branch).toBe("konode");
  });

  it("still defaults to main when no branch is configured", async () => {
    const { puts } = emptyRepo(201);

    await new GitHubBackend(cfg()).upload({
      version: "1.0", device_id: "d1", timestamp: "2026-07-31T10:00:00.000Z",
      data_type: "bookmarks", checksum: "a".repeat(64), encrypted: false, payload: "[]",
    });

    expect(puts.find((p) => String(p.message).includes("initialize"))?.branch).toBe("main");
  });
});

// GitHub names a default branch even on a brand-new empty repo. Reading that as "has
// commits" made Test connection fail with "Branch 'main' doesn't exist. Its default
// branch is 'main'." and skipped the first commit at sync.
describe("GitHub: an empty repository that names a default branch", () => {
  function repoWithBranches(branches: string[]): Array<{ url: string; method: string; body?: Record<string, unknown> }> {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      const c = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(c);
      const answer = (status: number, json: unknown = {}) => Promise.resolve({
        ok: status >= 200 && status < 300, status,
        json: () => Promise.resolve(json), text: () => Promise.resolve(JSON.stringify(json)),
      } as Response);
      const path = new URL(c.url).pathname;
      if (c.method !== "GET") return answer(201);
      if (path === "/user") return answer(200, { login: "owner" });
      if (path === "/repos/owner/repo") return answer(200, { private: true, full_name: "owner/repo", default_branch: "main" });
      if (path === "/repos/owner/repo/branches") return answer(200, branches.map((name) => ({ name })));
      const branch = path.match(/^\/repos\/owner\/repo\/branches\/(.+)$/);
      if (branch) return branches.includes(decodeURIComponent(branch[1])) ? answer(200, { name: branch[1] }) : answer(404);
      return answer(404);
    });
    return calls;
  }

  it("passes Test connection, saying the first sync initializes the repo", async () => {
    repoWithBranches([]);
    const r = await new GitHubBackend(cfg()).testConnection();
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/empty repo, will initialize on first sync/);
  });

  it("still names a mistyped branch when the repo has commits", async () => {
    repoWithBranches(["main"]);
    const r = await new GitHubBackend(cfg("mian")).testConnection();
    expect(r).toEqual({ ok: false, message: "Branch 'mian' doesn't exist in owner/repo. Its default branch is 'main'." });
  });

  it("makes the first commit on the configured branch at the first sync", async () => {
    const calls = repoWithBranches([]);
    await new GitHubBackend(cfg("sync")).upload({
      version: "1.0", device_id: "d1", timestamp: "2026-11-23T10:00:00.000Z",
      data_type: "bookmarks", checksum: "a".repeat(64), encrypted: false, payload: "[]",
    });
    expect(calls.some((c) => c.method === "PUT" && c.body?.branch === "sync" && String(c.body.message).includes("initialize"))).toBe(true);
  });
});
