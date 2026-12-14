/**
 * Helpers for the "paste YouTube cookies" setting.
 *
 * Users copy cookies in a few different shapes (a raw `Cookie:` header, a
 * Netscape `cookies.txt` export, or a JSON array from a browser extension).
 * These helpers normalise any of them into a single `name=value; ...` header
 * and tell the caller whether the result actually looks authenticated.
 */

/** Cookies that only exist on a signed-in YouTube/Google session. */
const AUTH_COOKIE_NAMES = [
    "SAPISID",
    "APISID",
    "SID",
    "HSID",
    "SSID",
    "LOGIN_INFO",
    "__Secure-3PSID",
    "__Secure-1PSID",
    "__Secure-3PAPISID",
    "__Secure-1PAPISID",
] as const;

/** `Set-Cookie` attributes that must not be forwarded as cookies. */
const ATTRIBUTE_NAMES = new Set([
    "path",
    "domain",
    "expires",
    "max-age",
    "secure",
    "httponly",
    "samesite",
    "priority",
]);

const YT_DOMAIN = /(^|\.)(youtube\.com|youtube-nocookie\.com|google\.com)$/i;

export interface NormalizedCookies {
    /** Normalised `name=value; ...` header (empty when nothing parseable). */
    header: string;
    /** Number of distinct cookies kept. */
    count: number;
    /** Recognised cookie names, in insertion order. */
    names: string[];
    /** True when at least one signed-in cookie is present. */
    hasAuth: boolean;
}

function isAuthName(name: string): boolean {
    return (AUTH_COOKIE_NAMES as readonly string[]).includes(name);
}

function parseNetscapeLine(line: string): [string, string] | null {
    const parts = line.split("\t");
    if (parts.length < 7) return null;
    const domain = parts[0].replace(/^\./, "").trim();
    const name = parts[5]?.trim() ?? "";
    const value = parts[6]?.trim() ?? "";
    if (!name || !value) return null;
    if (domain && !YT_DOMAIN.test(domain)) return null;
    return [name, value];
}

function parsePair(token: string): [string, string] | null {
    const idx = token.indexOf("=");
    if (idx <= 0) return null;
    const name = token.slice(0, idx).trim();
    const value = token.slice(idx + 1).trim();
    if (!name || !value) return null;
    if (ATTRIBUTE_NAMES.has(name.toLowerCase())) return null;
    return [name, value];
}

function parseJsonArray(text: string): [string, string][] {
    const out: [string, string][] = [];
    try {
        const arr = JSON.parse(text);
        if (!Array.isArray(arr)) return out;
        for (const entry of arr) {
            if (!entry || typeof entry !== "object") continue;
            const name = typeof entry.name === "string" ? entry.name.trim() : "";
            const value = typeof entry.value === "string" ? entry.value.trim() : "";
            if (!name || !value) continue;
            const domain = typeof entry.domain === "string" ? entry.domain.replace(/^\./, "").trim() : "";
            if (domain && !YT_DOMAIN.test(domain)) continue;
            out.push([name, value]);
        }
    } catch {
        // Not JSON; caller falls back to header parsing.
    }
    return out;
}

function parseHeaderText(text: string): [string, string][] {
    const out: [string, string][] = [];
    const stripped = text.replace(/^cookie:\s*/i, "");
    for (const line of stripped.split(/\r?\n/)) {
        const netscape = parseNetscapeLine(line);
        if (netscape) {
            out.push(netscape);
            continue;
        }
        for (const token of line.split(";")) {
            const pair = parsePair(token.trim());
            if (pair) out.push(pair);
        }
    }
    return out;
}

export function normalizeYtCookies(raw: string): NormalizedCookies {
    const text = (raw ?? "").trim();
    const pairs = text.startsWith("[") ? parseJsonArray(text) : [];
    if (pairs.length === 0) pairs.push(...parseHeaderText(text));

    const map = new Map<string, string>();
    for (const [name, value] of pairs) map.set(name, value);

    const names = [...map.keys()];
    const header = names.map((name) => `${name}=${map.get(name)}`).join("; ");
    const hasAuth = names.some((name) => isAuthName(name));
    return { header, count: names.length, names, hasAuth };
}

/** True when the stored cookies contain something that can authenticate. */
export function hasAuthenticatedCookies(raw: string): boolean {
    return normalizeYtCookies(raw).hasAuth;
}
