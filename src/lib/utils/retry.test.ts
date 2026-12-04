import { describe, it, expect, vi, afterEach } from "vitest";
import { withRetry, HttpError, timedFetch, ResponseTimeoutError, RESPONSE_TIMEOUT_MS } from "@/lib/utils/retry";

describe("withRetry", () => {
  it("returns immediately on success", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    expect(await withRetry(fn)).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries a transient 5xx then succeeds", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new HttpError(503))
      .mockResolvedValue("ok");
    expect(await withRetry(fn, { baseDelayMs: 1, jitter: false })).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry a terminal 4xx", async () => {
    const fn = vi.fn().mockRejectedValue(new HttpError(404));
    await expect(withRetry(fn, { baseDelayMs: 1 })).rejects.toBeInstanceOf(HttpError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries a 423, because a WebDAV lock is a wait rather than a refusal", async () => {
    // Koofr locks a file while a write to it is in flight and answers the next one 423.
    // A burst of Keep local resolutions hit it and the user was shown "WebDAV PUT failed:
    // 423" for a file that was about to be writable again.
    const fn = vi.fn()
      .mockRejectedValueOnce(new HttpError(423))
      .mockResolvedValue("ok");
    await expect(withRetry(fn, { baseDelayMs: 1 })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("retries network errors (TypeError)", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue("ok");
    await withRetry(fn, { baseDelayMs: 1, jitter: false });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does NOT retry a non-network TypeError (a programming bug, not a fetch failure)", async () => {
    const fn = vi.fn().mockRejectedValue(new TypeError("x is not a function"));
    await expect(
      withRetry(fn, { maxAttempts: 3, baseDelayMs: 1, jitter: false })
    ).rejects.toBeInstanceOf(TypeError);
    expect(fn).toHaveBeenCalledTimes(1); // terminal → no wasted backoff
  });

  it("gives up after maxAttempts", async () => {
    const fn = vi.fn().mockRejectedValue(new HttpError(500));
    await expect(
      withRetry(fn, { maxAttempts: 3, baseDelayMs: 1, jitter: false })
    ).rejects.toBeInstanceOf(HttpError);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("retries a 409 only when shouldRetry opts in (GitHub stale-SHA conflict)", async () => {
    // Default: a 409 is terminal.
    const terminal = vi.fn().mockRejectedValue(new HttpError(409));
    await expect(withRetry(terminal, { baseDelayMs: 1 })).rejects.toBeInstanceOf(HttpError);
    expect(terminal).toHaveBeenCalledTimes(1);

    // Opted in (as the GitHub upload does): the 409 is retried, then succeeds.
    const recovering = vi
      .fn()
      .mockRejectedValueOnce(new HttpError(409))
      .mockResolvedValue("ok");
    const out = await withRetry(recovering, {
      baseDelayMs: 1,
      jitter: false,
      shouldRetry: (e) => e instanceof HttpError && e.status === 409,
    });
    expect(out).toBe("ok");
    expect(recovering).toHaveBeenCalledTimes(2);
  });
});

// A server that took the request and never answered held the sync, and every later tick
// that saw "Already syncing", for as long as the worker lived.
describe("timedFetch", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  function hangingFetch() {
    return vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
  }

  it("gives up on a server that never answers, and names it", async () => {
    vi.stubGlobal("fetch", hangingFetch());
    const err = await timedFetch("https://dav.example.com/Kesonode/", {}, 20).catch((e) => e);
    expect(err).toBeInstanceOf(ResponseTimeoutError);
    expect(err.message).toMatch(/^dav\.example\.com did not answer within/);
  });

  it("stays under the 30 seconds after which Chrome stops the worker", () => {
    expect(RESPONSE_TIMEOUT_MS).toBeLessThan(30_000);
  });

  it("is not retried: the next sync asks again", async () => {
    const f = hangingFetch();
    vi.stubGlobal("fetch", f);
    await expect(withRetry(() => timedFetch("https://dav.example.com/", {}, 20), { baseDelayMs: 1 }))
      .rejects.toBeInstanceOf(ResponseTimeoutError);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("hands back a response that arrives in time, with the caller's options", async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => new Response("ok", { status: 207 }));
    vi.stubGlobal("fetch", f);
    const res = await timedFetch("https://dav.example.com/", { method: "PROPFIND" }, 20);
    expect(res.status).toBe(207);
    expect(f.mock.calls[0][1]).toMatchObject({ method: "PROPFIND" });
  });

  it("passes a network failure through, so withRetry still retries it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    await expect(timedFetch("https://dav.example.com/", {}, 1000)).rejects.toThrow(TypeError);
  });
});
