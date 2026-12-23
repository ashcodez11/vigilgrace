/**
 * Public (login-free) routes.
 *
 * Emergency help must be reachable by someone who has no account: a woman in
 * danger, a bystander, or a person who just installed the app. The root layout's
 * session guard sends every other route to the login screen, so the exemption is
 * a single explicit list instead of scattered checks.
 *
 * Keep this list minimal. Anything added here is reachable without a session and
 * must therefore read no personal data from the backend.
 */

/** Route segments (as reported by expo-router's `useSegments`) that stay public. */
export const PUBLIC_ROUTE_SEGMENTS: readonly string[] = Object.freeze(['support', 'help']);

/**
 * True when the current route may render without a session.
 *
 * Segments include groups, e.g. `['(app)', '(tabs)', 'help']`, so any segment
 * match is enough — the group prefix is a routing detail, not a permission.
 */
export function isPublicRoute(segments: readonly string[]): boolean {
  return segments.some((segment) => PUBLIC_ROUTE_SEGMENTS.includes(segment));
}
