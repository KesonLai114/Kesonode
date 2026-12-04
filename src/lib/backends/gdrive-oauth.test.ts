import { describe, it, expect, afterEach, vi } from "vitest";
import {
  isDriveAuthAvailable, interactiveSignIn, getAccessToken, clearGDriveSession, loadGDriveSession,
} from "./gdrive-oauth";
import { HttpError } from "@/lib/utils/retry";
import { KEYS } from "@/lib/utils/storage";

// `browser` resolves to the globalThis.chrome stub (test/polyfill-stub.ts), which
// ships no `identity` — so we mutate it per test to model each engine.
const chromeStub = globalThis as unknown as { chrome: { identity?: unknown } };

afterEach(() => {
  delete chromeStub.chrome.identity;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A flow that took a person's time: a cancel after it reads as a closed window, not
 *  as a browser that refused to open one at all. */
function afterAWhile<T>(flow: () => Promise<T>): () => Promise<T> {
  let now = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  return () => { now += 5000; return flow(); };
}

describe("Drive auth availability gate", () => {
  it("reports unavailable when launchWebAuthFlow is absent (e.g. an engine without chrome.identity)", () => {
    expect(isDriveAuthAvailable()).toBe(false);
  });

  it("reports available when launchWebAuthFlow exists", () => {
    chromeStub.chrome.identity = { launchWebAuthFlow: () => Promise.resolve("") };
    expect(isDriveAuthAvailable()).toBe(true);
  });

  it("interactiveSignIn fails with a friendly message when the API is missing", async () => {
    await expect(interactiveSignIn()).rejects.toThrow(/isn't available in this browser/i);
  });

  it("maps an opaque native throw (iOS WebKit/Orion) to the friendly message, not the raw error", async () => {
    chromeStub.chrome.identity = {
      getRedirectURL: () => "https://ext.example/gdrive",
      // Orion exposes the method but throws this WebKit error when invoked.
      launchWebAuthFlow: () =>
        Promise.reject(new Error("undefined is not an object (evaluating 'parameters.length')")),
    };
    await expect(interactiveSignIn()).rejects.toThrow(/isn't available in this browser/i);
  });

  // Both engines reject with cancel-shaped words whenever the window closes before a
  // redirect they recognise: a user declining, a redirect_uri_mismatch on Google's error
  // page, and a browser that navigates to the redirect instead of catching it all end
  // there. So it is reported as what it is, never as a cancel, which people who had
  // approved were told (#40).
  for (const [engine, words] of [
    ["Chromium", "The user did not approve access."],
    ["Firefox", "User cancelled or denied access."],
  ]) {
    it(`reports a closed window on ${engine} as closed, not as a cancel`, async () => {
      chromeStub.chrome.identity = {
        getRedirectURL: () => "https://ext.example/gdrive",
        launchWebAuthFlow: afterAWhile(() => Promise.reject(new Error(words))),
      };
      const err = await interactiveSignIn().catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/window closed before the sign-in came back/i);
      expect((err as Error).message).not.toMatch(/cancel|isn't available in this browser/i);
    });
  }

  it("says the window closed at once when no page could have loaded", async () => {
    chromeStub.chrome.identity = {
      getRedirectURL: () => "https://ext.example/gdrive",
      launchWebAuthFlow: () => Promise.reject(new Error("canceled")),
    };
    const err = (await interactiveSignIn().catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/closed at once/i);
    expect(err.message).toMatch(/doesn't let extensions sign in to Google/);
    expect(err.message).toMatch(/GitHub or WebDAV/);
  });

  it("says the same when the browser resolves with nothing", async () => {
    chromeStub.chrome.identity = {
      getRedirectURL: () => "https://ext.example/gdrive",
      launchWebAuthFlow: () => Promise.resolve(undefined),
    };
    await expect(interactiveSignIn()).rejects.toThrow(/window closed before the sign-in came back/i);
  });

  it("does not blame the browser for a generic flow failure", async () => {
    chromeStub.chrome.identity = {
      getRedirectURL: () => "https://ext.example/gdrive",
      launchWebAuthFlow: () => Promise.reject(new Error("Authorization page could not be loaded.")),
    };
    await expect(interactiveSignIn()).rejects.toThrow(/didn't complete/i);
    await expect(interactiveSignIn()).rejects.not.toThrow(/isn't available in this browser/i);
  });

  // The redirect has been registered since 2026-09-08. Naming it as the likely cause kept
  // #24 going for a week after it had stopped being one.
  it("names no cause it cannot check, and always the backends that need no Google", async () => {
    const endings: Array<() => Promise<string | undefined>> = [
      () => Promise.reject(new Error("The user did not approve access.")),
      () => Promise.reject(new Error("Authorization page could not be loaded.")),
      () => Promise.reject(new Error("undefined is not an object (evaluating 'parameters.length')")),
      () => Promise.resolve(undefined),
      () => Promise.resolve("https://ext.example/gdrive?error=access_denied"),
      () => Promise.resolve("https://ext.example/gdrive?error=invalid_request"),
    ];
    for (const flow of endings) {
      chromeStub.chrome.identity = { getRedirectURL: () => "https://ext.example/gdrive", launchWebAuthFlow: flow };
      const { message } = (await interactiveSignIn().catch((e: Error) => e)) as Error;
      expect(message).not.toMatch(/regist/i);
      expect(message).toMatch(/GitHub or WebDAV/);
      expect(message).not.toContain("\u2014"); // shipped copy carries no em dash
    }
  });

  it("says the user cancelled only when Google says so", async () => {
    chromeStub.chrome.identity = {
      getRedirectURL: () => "https://ext.example/gdrive",
      launchWebAuthFlow: () => Promise.resolve("https://ext.example/gdrive?error=access_denied"),
    };
    await expect(interactiveSignIn()).rejects.toThrow(/cancelled on Google's consent screen/i);
  });

  // Asking a reporter to check Settings → Activity is only useful if the line there says
  // which way it ended. Two of the exits logged, with the same words, and three did not.
  it("logs every way a sign-in ends, each under its own name, with the redirect", async () => {
    const redirect = "https://abc-123.extensions.allizom.org/gdrive";
    const endings: Array<[string, () => Promise<string | undefined>]> = [
      ["window closed", afterAWhile(() => Promise.reject(new Error("User cancelled or denied access.")))],
      ["closed at once", () => Promise.reject(new Error("User cancelled or denied access."))],
      ["flow failed", () => Promise.reject(new Error("Authorization page could not be loaded."))],
      ["browser refused", () => Promise.reject(new TypeError("undefined is not an object"))],
      ["no redirect", () => Promise.resolve(undefined)],
      ["Google answered", () => Promise.resolve(`${redirect}?error=invalid_request`)],
    ];
    for (const [branch, flow] of endings) {
      await chrome.storage.local.remove(KEYS.AUDIT_LOG);
      chromeStub.chrome.identity = { getRedirectURL: () => redirect, launchWebAuthFlow: flow };
      await expect(interactiveSignIn()).rejects.toThrow();

      await new Promise((r) => setTimeout(r, 0)); // logger.* fires appendAudit unawaited
      const log = ((await chrome.storage.local.get(KEYS.AUDIT_LOG))[KEYS.AUDIT_LOG] ?? []) as { detail?: string }[];
      expect(log.map((e) => e.detail)).toEqual([expect.stringContaining(`Sign-in ended (${branch}) for redirect ${redirect}`)]);
    }
  });

  it("mentions the redirect URL in the log so it can be registered", async () => {
    const redirect = "https://abc-123.extensions.allizom.org/gdrive";
    chromeStub.chrome.identity = {
      getRedirectURL: () => redirect,
      launchWebAuthFlow: () => Promise.reject(new Error("Authorization page could not be loaded.")),
    };
    await expect(interactiveSignIn()).rejects.toThrow();

    // logger.* fires appendAudit unawaited.
    await new Promise((r) => setTimeout(r, 0));
    const log = JSON.stringify((await chrome.storage.local.get(KEYS.AUDIT_LOG))[KEYS.AUDIT_LOG] ?? []);
    expect(log).toContain(redirect);
  });
});

// Signing in used to begin by throwing the stored session away, which is fine on the
// happy path and destructive on every other one: the refresh token was gone before the
// consent window even opened, so closing that window left a device that had been syncing
// a minute earlier with no Drive session at all — while Settings still showed the account,
// because it only drops what it displays when you press Disconnect.
describe("a Drive sign-in that does not complete leaves the existing session alone", () => {
  const SESSION = {
    access_token: "at-old",
    refresh_token: "rt-old",
    expires_at: 4_000_000_000_000,
    email: "ben@example.com",
    displayName: "Ben",
    savedAt: 1_700_000_000_000,
  };

  const seed = () => chrome.storage.local.set({ [KEYS.GDRIVE_SESSION]: SESSION });
  const stored = async (): Promise<typeof SESSION | undefined> =>
    (await chrome.storage.local.get(KEYS.GDRIVE_SESSION))[KEYS.GDRIVE_SESSION];

  /** The token endpoint and the userinfo call, the only two requests the flow makes. */
  function stubGoogle(token: Record<string, unknown>, email: string): void {
    vi.stubGlobal("fetch", (url: string) => {
      const u = String(url);
      if (u.includes("oauth2.googleapis.com/token")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(token) });
      }
      if (u.includes("drive/v3/about")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ user: { emailAddress: email, displayName: "Someone" } }),
        });
      }
      return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
    });
  }

  const identity = (flow: () => Promise<string>) => {
    chromeStub.chrome.identity = { getRedirectURL: () => "https://ext.example/gdrive", launchWebAuthFlow: flow };
  };

  it("keeps it when the user closes the consent window", async () => {
    await seed();
    identity(() => Promise.reject(new Error("The user did not approve access.")));

    await expect(interactiveSignIn()).rejects.toThrow(/window closed/i);
    expect(await stored()).toEqual(SESSION);
  });

  it("keeps it when the flow fails for any other reason", async () => {
    await seed();
    identity(() => Promise.reject(new Error("Authorization page could not be loaded.")));

    await expect(interactiveSignIn()).rejects.toThrow(/didn't complete/i);
    expect(await stored()).toEqual(SESSION);
  });

  it("keeps it when the redirect comes back without a code", async () => {
    await seed();
    identity(() => Promise.resolve("https://ext.example/gdrive?error=access_denied"));

    await expect(interactiveSignIn()).rejects.toThrow(/cancelled on Google's consent screen/i);
    expect(await stored()).toEqual(SESSION);

    identity(() => Promise.resolve("https://ext.example/gdrive?error=invalid_request"));
    await expect(interactiveSignIn()).rejects.toThrow(/invalid_request/);
    expect(await stored()).toEqual(SESSION);
  });

  it("still replaces it when the flow succeeds", async () => {
    await seed();
    identity(() => Promise.resolve("https://ext.example/gdrive?code=auth-code"));
    stubGoogle({ access_token: "at-new", refresh_token: "rt-new", expires_in: 3600 }, "someone@example.com");

    const s = await interactiveSignIn();

    expect(s.access_token).toBe("at-new");
    expect(s.refresh_token).toBe("rt-new");
    expect((await stored())?.email).toBe("someone@example.com");
  });

  it("keeps the refresh token it had when Google returns none for the same account", async () => {
    // Losing it is what forces a re-consent, and re-consenting is what just happened.
    await seed();
    identity(() => Promise.resolve("https://ext.example/gdrive?code=auth-code"));
    stubGoogle({ access_token: "at-new", expires_in: 3600 }, SESSION.email);

    const s = await interactiveSignIn();

    expect(s.access_token).toBe("at-new");
    expect(s.refresh_token).toBe("rt-old");
  });

  it("does not inherit a refresh token across accounts", async () => {
    // Renewing one account's session with another account's refresh token would sync this
    // device into the wrong Drive, silently.
    await seed();
    identity(() => Promise.resolve("https://ext.example/gdrive?code=auth-code"));
    stubGoogle({ access_token: "at-new", expires_in: 3600 }, "someone-else@example.com");

    const s = await interactiveSignIn();

    expect(s.refresh_token).toBeUndefined();
  });
});

// The token endpoint is the one call every Drive request shares when the access token
// expires: a burst of bookmark/history/session traffic used to send one refresh each,
// and Google answers a duplicate grant by revoking the family. Sharing the in-flight
// request keeps the session alive; the sign-out checks keep a late response from
// writing the session back after the user has disconnected.
describe("a Drive access token is refreshed at most once at a time", () => {
  const EXPIRED = {
    access_token: "at-old", refresh_token: "rt-old", expires_at: 1,
    email: "ben@example.com", displayName: "Ben", savedAt: 1_700_000_000_000,
  };
  const seedExpired = () => chrome.storage.local.set({ [KEYS.GDRIVE_SESSION]: EXPIRED });

  const tokenStub = (handler: () => Promise<unknown>) => {
    const calls = { token: 0 };
    vi.stubGlobal("fetch", (url: string) => {
      if (!String(url).includes("oauth2.googleapis.com/token")) {
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
      }
      calls.token++;
      return handler();
    });
    return calls;
  };

  it("shares one refresh between callers that ask at the same moment", async () => {
    await seedExpired();
    const calls = tokenStub(() => new Promise((resolve) => setTimeout(() => resolve({
      ok: true, json: () => Promise.resolve({ access_token: "at-new", expires_in: 3600 }),
    }), 5)));

    const tokens = await Promise.all([getAccessToken(), getAccessToken(), getAccessToken()]);

    expect(tokens).toEqual(["at-new", "at-new", "at-new"]);
    expect(calls.token).toBe(1);
    expect((await loadGDriveSession())?.access_token).toBe("at-new");
  });

  it("does not write a refreshed session back after the user signed out", async () => {
    await seedExpired();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    tokenStub(async () => {
      await gate;
      return { ok: true, json: () => Promise.resolve({ access_token: "at-new", expires_in: 3600 }) };
    });

    const pending = getAccessToken();
    await clearGDriveSession();
    release();

    await expect(pending).rejects.toThrow(/session changed/i);
    expect(await loadGDriveSession()).toBeNull();
  });

  it("says what to do when Google rejects the refresh token, instead of opening consent", async () => {
    await seedExpired();
    const flow = vi.fn(() => Promise.resolve("https://ext.example/gdrive?code=x"));
    chromeStub.chrome.identity = { getRedirectURL: () => "https://ext.example/gdrive", launchWebAuthFlow: flow };
    tokenStub(async () => ({
      ok: false, status: 400, statusText: "Bad Request",
      json: () => Promise.resolve({ error: "invalid_grant", error_description: "Token has been expired or revoked." }),
    }));

    const err = await getAccessToken(true).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);
    expect((err as Error).message).toMatch(/sign in again/i);
    expect(flow).not.toHaveBeenCalled();
  });
});
