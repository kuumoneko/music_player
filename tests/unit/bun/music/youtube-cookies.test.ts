import { describe, expect, test } from "bun:test";
import { hasAuthenticatedCookies, normalizeYtCookies } from "../../../../src/bun/music/youtube/cookies.ts";

describe("normalizeYtCookies", () => {
    test("normalises a raw Cookie header and detects a signed-in session", () => {
        const result = normalizeYtCookies("SAPISID=abc; __Secure-3PSID=def; YSC=ghi");
        expect(result.header).toBe("SAPISID=abc; __Secure-3PSID=def; YSC=ghi");
        expect(result.count).toBe(3);
        expect(result.names).toEqual(["SAPISID", "__Secure-3PSID", "YSC"]);
        expect(result.hasAuth).toBe(true);
    });

    test("strips a leading `Cookie:` label and duplicate separators", () => {
        const result = normalizeYtCookies("Cookie: SAPISID=abc;;  YSC=ghi ;");
        expect(result.header).toBe("SAPISID=abc; YSC=ghi");
        expect(result.count).toBe(2);
    });

    test("parses a Netscape cookies.txt export and skips other domains", () => {
        const text = [
            "# Netscape HTTP Cookie File",
            ".youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\tabc",
            ".example.com\tTRUE\t/\tFALSE\t0\tOTHER\txyz",
            ".google.com\tTRUE\t/\tTRUE\t0\tSID\tdef",
        ].join("\n");
        const result = normalizeYtCookies(text);
        expect(result.names).toEqual(["SAPISID", "SID"]);
        expect(result.hasAuth).toBe(true);
    });

    test("parses a JSON array export and ignores non-YouTube domains", () => {
        const text = JSON.stringify([
            { name: "SAPISID", value: "abc", domain: ".youtube.com" },
            { name: "OTHER", value: "xyz", domain: ".example.com" },
            { name: "LOGIN_INFO", value: "def", domain: ".google.com" },
        ]);
        const result = normalizeYtCookies(text);
        expect(result.names).toEqual(["SAPISID", "LOGIN_INFO"]);
        expect(result.hasAuth).toBe(true);
    });

    test("last value wins when a name repeats", () => {
        const result = normalizeYtCookies("SAPISID=old; SAPISID=new");
        expect(result.header).toBe("SAPISID=new");
        expect(result.count).toBe(1);
    });

    test("reports anonymous cookies as not authenticated", () => {
        const result = normalizeYtCookies("VISITOR_INFO1_LIVE=abc; YSC=def");
        expect(result.count).toBe(2);
        expect(result.hasAuth).toBe(false);
        expect(hasAuthenticatedCookies("VISITOR_INFO1_LIVE=abc")).toBe(false);
    });

    test("ignores Set-Cookie attributes and empty input", () => {
        expect(normalizeYtCookies("").header).toBe("");
        expect(normalizeYtCookies("Path=/; Domain=.youtube.com; Secure").count).toBe(0);
    });
});
