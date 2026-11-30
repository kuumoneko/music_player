import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { GoogleAuth } from "../../../../src/bun/auth/google.ts";
import "../../../../tests/helpers/preload.ts";

type FetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

let fetchRestore: FetchFn | null = null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stubFetch(url: string, body: any, init?: ResponseInit) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis.fetch as any) = async (input: any) => {
        const urlStr = typeof input === "string" ? input : String(input.url);
        if (urlStr.includes(url)) {
            return Response.json(body, {
                status: init?.status ?? 200,
                headers: { "content-type": "application/json" },
            });
        }
        return (fetchRestore!)(input);
    };
}

function seedTokens(auth: GoogleAuth) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (auth as any).tokens = {
        access_token: "initial",
        refresh_token: "r1",
        expiry_date: Date.now() + 60_000,
        scope: "https://www.googleapis.com/auth/youtube.readonly openid email profile",
        token_type: "Bearer",
    };
}

beforeEach(() => {
    fetchRestore = globalThis.fetch as FetchFn;
});

afterEach(() => {
    if (fetchRestore) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis.fetch as any) = fetchRestore;
    }
});

// ---------------------------------------------------------------------------
// 4.1 PKCE authorization URL
// ---------------------------------------------------------------------------

describe("getAuthUrl", () => {
    test("returns a Google accounts URL", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        const url = await auth.getAuthUrl(49152);
        const parsed = new URL(url);
        expect(parsed.hostname).toBe("accounts.google.com");
        expect(parsed.pathname).toBe("/o/oauth2/v2/auth");
    });

    test("includes required PKCE and OAuth params", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        const url = await auth.getAuthUrl(49152);
        const parsed = new URL(url);
        const params = parsed.searchParams;
        expect(params.get("response_type")).toBe("code");
        expect(params.get("access_type")).toBe("offline");
        expect(params.get("prompt")).toBe("consent");
        expect(params.get("code_challenge_method")).toBe("S256");
        expect(params.get("client_id")).toBe("test-client-id");
        expect(params.get("redirect_uri")).toBe("http://localhost:49152/");
        expect(params.get("scope")).toContain("youtube.readonly");
        expect(params.get("scope")).toContain("openid");
        expect(params.get("code_challenge")).toBeTruthy();
    });

    test("produces different code_challenges on consecutive calls", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        const url1 = await auth.getAuthUrl(49152);
        const url2 = await auth.getAuthUrl(49152);
        const parsed1 = new URL(url1);
        const parsed2 = new URL(url2);
        expect(parsed1.searchParams.get("code_challenge")).not.toBe(
            parsed2.searchParams.get("code_challenge"),
        );
    });
});

// ---------------------------------------------------------------------------
// 4.2 tryRefresh: preserves refresh_token and classifies failures
// ---------------------------------------------------------------------------

describe("tryRefresh", () => {
    test("preserves refresh_token when the server omits it", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        seedTokens(auth);

        // Refresh response WITHOUT refresh_token
        stubFetch(
            "oauth2.googleapis.com/token",
            { access_token: "new-access", expires_in: 3600 },
        );
        await auth.tryRefresh();

        expect(auth.authState.isSignedIn).toBe(true);
        expect(auth.getAccessToken()).toBe("new-access");

        // Reload from DB to prove refresh_token persisted
        const fresh = new GoogleAuth();
        await fresh.saveCredentials("test-client-id", "test-client-secret");
        await fresh.loadCredentials();
        await fresh.loadTokens();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((fresh as any).tokens?.refresh_token).toBe("r1");
    });

    test("classifies invalid_grant as revoked and signs out", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        seedTokens(auth);

        // Stub a 400 response with invalid_grant
        stubFetch(
            "oauth2.googleapis.com/token",
            { error: "invalid_grant", error_description: "Token has been expired" },
        );
        // Adjust the stub to return 400 status
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        const origFetch = globalThis.fetch;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (globalThis.fetch as any) = async (input: any) => {
            const urlStr = typeof input === "string" ? input : String(input.url);
            if (urlStr.includes("oauth2.googleapis.com/token")) {
                return new Response(
                    JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired" }),
                    { status: 400, headers: { "content-type": "application/json" } },
                );
            }
            return origFetch(input);
        };

        const result = await auth.tryRefresh();
        expect(result).toBe(false);
        expect(auth.authState.isSignedIn).toBe(false);
        expect(auth.authState.reason).toBe("revoked");
        expect(auth.getAccessToken()).toBe(null);
    });
});

// ---------------------------------------------------------------------------
// 4.3 Expiry buffer / shouldRefresh
// ---------------------------------------------------------------------------

describe("expiry buffer", () => {
    test("returns false for hasValidToken and true for shouldRefresh within 120s", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        // Set tokens expiring in 60s (inside 120s buffer)
        seedTokens(auth);

        expect(auth.hasValidToken).toBe(false);
        expect(auth.shouldRefresh).toBe(true);
    });

    test("hasValidToken is true and shouldRefresh is false for a long-lived token", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (auth as any).tokens = {
            access_token: "a2",
            refresh_token: "r2",
            expiry_date: Date.now() + 3600_000,
            scope: "scope",
            token_type: "Bearer",
        };

        expect(auth.hasValidToken).toBe(true);
        expect(auth.shouldRefresh).toBe(false);
    });

    test("both are false when there are no tokens", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        await auth.loadTokens(); // loads null

        expect(auth.hasValidToken).toBe(false);
        expect(auth.shouldRefresh).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// 4.4 signOut: clears persisted tokens, email, reports reason
// ---------------------------------------------------------------------------

describe("signOut", () => {
    test("clears tokens, email, and sets reason on manual sign-out", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        seedTokens(auth);

        auth.signOut("manual");

        expect(auth.hasTokens).toBe(false);
        expect(auth.getAccessToken()).toBe(null);
        expect(auth.authState.isSignedIn).toBe(false);
        expect(auth.authState.reason).toBe("manual");
        // getUserData returns null for missing keys
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        expect(auth.authState.email).toBe(undefined);
    });

    test("persists cleared state: fresh instance does not resurrect tokens", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        seedTokens(auth);

        auth.signOut("manual");

        const fresh = new GoogleAuth();
        await fresh.saveCredentials("test-client-id", "test-client-secret");
        await fresh.loadCredentials();
        await fresh.loadTokens();
        expect(fresh.hasTokens).toBe(false);
        expect(fresh.getAccessToken()).toBe(null);
    });

    test("calling signOut twice is safe", async () => {
        const auth = new GoogleAuth();
        await auth.saveCredentials("test-client-id", "test-client-secret");
        await auth.loadCredentials();
        seedTokens(auth);

        auth.signOut("manual");
        auth.signOut("manual");

        expect(auth.hasTokens).toBe(false);
        expect(auth.authState.reason).toBe("manual");
    });
});
