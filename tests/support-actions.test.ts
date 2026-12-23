/**
 * Emergency Help actions.
 *
 * What these pin:
 *  - an emergency number never dials on the first tap (112 needs confirmation),
 *    and no code path dials without a user tap at all;
 *  - a malformed number is refused instead of handing garbage to the dialler;
 *  - a dialler/website failure produces an honest message rather than an
 *    unhandled rejection or a false "opened" claim;
 *  - only https and gov.in sources count as official.
 *
 * `Linking.openURL` is never called here: the opener is a stub.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  DIAL_FAILED_NOTE,
  LINK_FAILED_NOTE,
  decideCall,
  dialUrl,
  isGovernmentUrl,
  isSafeWebUrl,
  openSafely,
  type DialLine,
} from '@/core/support/actions';

const EMERGENCY: DialLine = {
  id: 'in-112',
  number: '112',
  tel: '112',
  priority: 'emergency',
  name: 'Emergency Response Support System (ERSS)',
};

const SUPPORT: DialLine = {
  id: 'in-14490',
  number: '14490',
  tel: '14490',
  priority: 'support',
  name: 'NCW 24×7 Women Helpline',
};

describe('decideCall', () => {
  it('asks for confirmation before dialling an emergency number', () => {
    const decision = decideCall(EMERGENCY, null);
    expect(decision.kind).toBe('confirm');
    if (decision.kind === 'confirm') {
      expect(decision.prompt).toContain('112');
      expect(decision.prompt).toMatch(/emergency call/i);
    }
  });

  it('dials only after the same line has been confirmed', () => {
    expect(decideCall(EMERGENCY, 'in-112')).toEqual({
      kind: 'dial',
      lineId: 'in-112',
      url: 'tel:112',
    });
  });

  it('dials a support line on the first explicit tap', () => {
    expect(decideCall(SUPPORT, null)).toEqual({
      kind: 'dial',
      lineId: 'in-14490',
      url: 'tel:14490',
    });
  });

  it('refuses a number that is not dialable and says nothing was opened', () => {
    const decision = decideCall({ ...SUPPORT, tel: '12x' }, null);
    expect(decision.kind).toBe('invalid');
    if (decision.kind === 'invalid') {
      expect(decision.message).toMatch(/nothing was opened/i);
    }
  });

  it('never returns a tel: URL for a malformed number', () => {
    expect(dialUrl('')).toBeNull();
    expect(dialUrl('112')).toBe('tel:112');
    // A scheme or letters in the data field is a data error, not something to
    // strip into a different number.
    expect(dialUrl('tel:112')).toBeNull();
    expect(dialUrl('1123456789012')).toBeNull();
  });
});

describe('openSafely', () => {
  it('reports success without claiming a call was made', async () => {
    const open = vi.fn(async () => true);
    const result = await openSafely('tel:112', open, DIAL_FAILED_NOTE);
    expect(open).toHaveBeenCalledWith('tel:112');
    expect(result).toEqual({ ok: true, message: null });
  });

  it('turns a dialler failure into an honest message', async () => {
    const open = vi.fn(async () => {
      throw new Error('no dialer');
    });
    const result = await openSafely('tel:112', open, DIAL_FAILED_NOTE);
    expect(result.ok).toBe(false);
    expect(result.message).toBe(DIAL_FAILED_NOTE);
    expect(result.message).toMatch(/no call was placed/i);
  });

  it('turns an offline website open into an honest message', async () => {
    const open = vi.fn(async () => {
      throw new Error('offline');
    });
    const result = await openSafely('https://112.gov.in/', open, LINK_FAILED_NOTE);
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/offline/i);
    expect(result.message).toMatch(/phone numbers .* still work/i);
  });
});

describe('URL safety', () => {
  it('accepts only https addresses', () => {
    expect(isSafeWebUrl('https://112.gov.in/')).toBe(true);
    expect(isSafeWebUrl('http://112.gov.in/')).toBe(false);
    expect(isSafeWebUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeWebUrl('intent://x')).toBe(false);
  });

  it('calls only gov.in domains official', () => {
    expect(isGovernmentUrl('https://www.wcd.gov.in/page')).toBe(true);
    expect(isGovernmentUrl('https://cybercrime.gov.in/')).toBe(true);
    expect(isGovernmentUrl('https://gov.in.example.com/')).toBe(false);
    expect(isGovernmentUrl('https://example.com/')).toBe(false);
  });
});
