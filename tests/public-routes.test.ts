/**
 * The session guard must not hide emergency help.
 *
 * The defect: the root layout redirected every route outside `(auth)` to login
 * when signed out, so /support — the screen holding 112 — was reachable only by
 * people who already had an account. `isPublicRoute` is the exemption list and
 * this test keeps it honest in both directions.
 */
import { describe, expect, it } from 'vitest';

import { PUBLIC_ROUTE_SEGMENTS, isPublicRoute } from '@/core/navigation/public-routes';

describe('isPublicRoute', () => {
  it('keeps the emergency-help screen reachable while signed out', () => {
    expect(isPublicRoute(['(app)', 'support'])).toBe(true);
    expect(isPublicRoute(['(app)', '(tabs)', 'help'])).toBe(true);
  });

  it('leaves personal screens behind the session guard', () => {
    expect(isPublicRoute(['(app)', '(tabs)'])).toBe(false);
    expect(isPublicRoute(['(app)', '(tabs)', 'contacts'])).toBe(false);
    expect(isPublicRoute(['(app)', '(tabs)', 'history'])).toBe(false);
    expect(isPublicRoute(['(app)', '(tabs)', 'settings'])).toBe(false);
    expect(isPublicRoute(['(app)', 'safe-routes'])).toBe(false);
    expect(isPublicRoute(['(auth)', 'login'])).toBe(false);
  });

  it('has a small, explicit exemption list', () => {
    expect([...PUBLIC_ROUTE_SEGMENTS].sort()).toEqual(['help', 'support']);
  });
});
