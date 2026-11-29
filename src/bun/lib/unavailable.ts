/**
 * Patterns that indicate a video will never become playable again.
 * Covers YouTube playabilityStatus.reason values and status codes.
 */
const PERMANENT_PATTERN =
    /removed|unavailable|private|no longer|deleted|copyright|invalid|not available|does not exist|terminated|disabled|^ERROR$|LOGIN_REQUIRED|INTEGRATION_ONLY|SCHEDULED_VIDEO|CONTENT_CHECK_FAILED/i;
/**
 * Patterns that indicate a temporary / session-level problem worth retrying.
 * These are checked first so they always short-circuit to transient.
 */
const TRANSIENT_PATTERN =
    /bot|cookie|sign in|confirm|login|quota|too many requests|network|timeout|temporar|resolver|no streaming data/i;

export function isPermanentUnavailable(reason: string | null | undefined): boolean {
    if (!reason) return false;
    // Check permanent patterns first so explicit status codes like LOGIN_REQUIRED
    // are not accidentally caught by the broader transient "login" pattern.
    if (PERMANENT_PATTERN.test(reason)) return true;
    if (TRANSIENT_PATTERN.test(reason)) return false;
    return false;
}
