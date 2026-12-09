/**
 * Opening-hours regression tests.
 *
 * The safety-relevant contract: a place is never reported open because we could
 * not read its hours. Anything unsupported (sunrise, public holidays, free text)
 * must be `unknown`, and `closed` must be correct across midnight because an
 * overnight restaurant is exactly the kind of place someone walks to at 23:30.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  evaluateOpeningHours,
  isReportedOpen,
  isValidTimeZone,
  openingHoursLabel,
  parseOpeningHours,
  zonedParts,
} from '../src/geo/opening-hours.js';

const IST = 'Asia/Kolkata';
const at = (iso) => new Date(iso);

describe('parseOpeningHours', () => {
  it('recognises 24/7', () => {
    assert.deepEqual(parseOpeningHours('24/7'), { kind: 'always' });
  });

  it('parses day ranges and time spans', () => {
    const parsed = parseOpeningHours('Mo-Fr 09:00-17:00');
    assert.equal(parsed.kind, 'rules');
    assert.equal(parsed.rules.length, 1);
    assert.deepEqual([...parsed.rules[0].days].sort(), [1, 2, 3, 4, 5]);
    assert.deepEqual(parsed.rules[0].spans, [[540, 1020]]);
  });

  it('parses day lists and several spans in one rule', () => {
    const parsed = parseOpeningHours('Mo,We,Fr 09:00-13:00,15:00-18:00');
    assert.equal(parsed.kind, 'rules');
    assert.deepEqual([...parsed.rules[0].days].sort(), [1, 3, 5]);
    assert.deepEqual(parsed.rules[0].spans, [
      [540, 780],
      [900, 1080],
    ]);
  });

  it('treats a bare time span as every day', () => {
    const parsed = parseOpeningHours('09:00-17:00');
    assert.equal(parsed.kind, 'rules');
    assert.equal(parsed.rules[0].days.size, 7);
  });

  it('handles a wrapping day range', () => {
    const parsed = parseOpeningHours('Fr-Mo 10:00-12:00');
    assert.equal(parsed.kind, 'rules');
    assert.deepEqual([...parsed.rules[0].days].sort(), [0, 1, 5, 6]);
  });

  it('refuses holiday, solar and fallback rules instead of guessing', () => {
    for (const spec of [
      'Mo-Fr 09:00-17:00; PH off',
      'sunrise-sunset',
      'Mo-Fr 09:00-17:00 || "by appointment"',
      'week 20-30 Mo-Fr 09:00-17:00',
    ]) {
      const parsed = parseOpeningHours(spec);
      if (parsed.kind === 'rules') {
        assert.equal(parsed.unsupported, true, spec);
      } else {
        assert.equal(parsed.kind, 'unknown', spec);
      }
    }
  });

  it('rejects nonsense', () => {
    assert.equal(parseOpeningHours('').kind, 'unknown');
    assert.equal(parseOpeningHours('always open').kind, 'unknown');
    assert.equal(parseOpeningHours('Mo-Fr 09:00').kind, 'unknown');
    assert.equal(parseOpeningHours('Mo-Fr 25:00-26:00').kind, 'unknown');
  });
});

describe('zonedParts', () => {
  it('resolves the local weekday and time, not UTC', () => {
    const parts = zonedParts(at('2026-10-21T04:30:00Z'), IST);
    assert.equal(parts.weekday, 3); // Wednesday
    assert.equal(parts.minutes, 10 * 60);
  });

  it('handles midnight without producing hour 24', () => {
    const parts = zonedParts(at('2026-10-21T18:30:00Z'), IST);
    assert.equal(parts.minutes, 0);
  });

  it('rejects an invalid zone', () => {
    assert.equal(isValidTimeZone('Not/AZone'), false);
    assert.equal(isValidTimeZone(''), false);
    assert.equal(isValidTimeZone('Europe/Berlin'), true);
  });
});

describe('evaluateOpeningHours', () => {
  it('is open all day for 24/7', () => {
    const verdict = evaluateOpeningHours('24/7', { at: at('2026-10-21T00:00:00Z'), timeZone: IST });
    assert.equal(verdict.state, 'open');
    assert.equal(verdict.confidence, 'tagged');
  });

  it('opens inside the window and closes outside it', () => {
    const open = evaluateOpeningHours('Mo-Fr 09:00-17:00', {
      at: at('2026-10-21T05:00:00Z'), // Wed 10:30 IST
      timeZone: IST,
    });
    assert.equal(open.state, 'open');

    const closed = evaluateOpeningHours('Mo-Fr 09:00-17:00', {
      at: at('2026-10-21T12:30:00Z'), // Wed 18:00 IST
      timeZone: IST,
    });
    assert.equal(closed.state, 'closed');
  });

  it('closes on a day the rule does not cover', () => {
    const verdict = evaluateOpeningHours('Mo-Fr 09:00-17:00', {
      at: at('2026-10-25T05:00:00Z'), // Sunday 10:30 IST
      timeZone: IST,
    });
    assert.equal(verdict.state, 'closed');
    assert.match(verdict.reason, /Sunday/);
  });

  it('treats the window as half-open at the closing minute', () => {
    const verdict = evaluateOpeningHours('Mo-Fr 09:00-17:00', {
      at: at('2026-10-21T11:30:00Z'), // Wed 17:00 IST exactly
      timeZone: IST,
    });
    assert.equal(verdict.state, 'closed');
  });

  it('evaluates overnight spans the next morning', () => {
    const spec = 'Fr 22:00-02:00';
    assert.equal(evaluateOpeningHours(spec, { at: at('2026-10-23T18:00:00Z'), timeZone: IST }).state, 'open'); // Fri 23:30
    assert.equal(evaluateOpeningHours(spec, { at: at('2026-10-23T19:30:00Z'), timeZone: IST }).state, 'open'); // Sat 01:00
    assert.equal(evaluateOpeningHours(spec, { at: at('2026-10-23T16:29:00Z'), timeZone: IST }).state, 'closed'); // Fri 21:59
    assert.equal(evaluateOpeningHours(spec, { at: at('2026-10-24T06:30:00Z'), timeZone: IST }).state, 'closed'); // Sat 12:00
  });

  it('uses the supplied timezone, not UTC', () => {
    const spec = '09:00-17:00';
    const instant = at('2026-10-21T05:00:00Z');
    assert.equal(evaluateOpeningHours(spec, { at: instant, timeZone: IST }).state, 'open');
    assert.equal(evaluateOpeningHours(spec, { at: instant, timeZone: 'UTC' }).state, 'closed');
  });

  it('honours an explicit off rule', () => {
    const verdict = evaluateOpeningHours('Mo-Sa 09:00-18:00; Su off', {
      at: at('2026-10-25T05:00:00Z'), // Sunday
      timeZone: IST,
    });
    assert.equal(verdict.state, 'closed');
  });

  it('returns unknown — never open — for unsupported or missing hours', () => {
    for (const spec of [null, undefined, '', 'PH off', 'sunrise-sunset', 'by appointment']) {
      const verdict = evaluateOpeningHours(spec, { at: at('2026-10-21T05:00:00Z'), timeZone: IST });
      assert.equal(verdict.state, 'unknown', String(spec));
      assert.equal(verdict.confidence, 'unknown', String(spec));
    }
  });

  it('returns unknown for an invalid timezone', () => {
    const verdict = evaluateOpeningHours('24/7', { at: at('2026-10-21T05:00:00Z'), timeZone: 'Mars/Olympus' });
    assert.equal(verdict.state, 'unknown');
  });

  it('labels each state without overclaiming', () => {
    const open = evaluateOpeningHours('24/7', { at: at('2026-10-21T05:00:00Z'), timeZone: IST });
    assert.match(openingHoursLabel(open), /^Reported open/);
    const unknown = evaluateOpeningHours(null, { at: at('2026-10-21T05:00:00Z'), timeZone: IST });
    assert.equal(openingHoursLabel(unknown), 'Opening hours unknown');
  });
});

describe('closing-soon state', () => {
  // 12:00 IST on 2026-10-21 (a Wednesday).
  const noon = at('2026-10-21T06:30:00Z');

  it('reports a place closing inside the default 30 min window as closing-soon', () => {
    const verdict = evaluateOpeningHours('Mo-Su 09:00-12:20', { at: noon, timeZone: IST });
    assert.equal(verdict.state, 'closing-soon');
    assert.equal(verdict.minutesUntilClose, 20);
    assert.equal(verdict.closesAt, '12:20');
    assert.equal(isReportedOpen(verdict.state), true, 'closing-soon is still open now');
    assert.match(openingHoursLabel(verdict), /closes in 20 min/);
  });

  it('keeps a place open when it closes beyond the window', () => {
    const verdict = evaluateOpeningHours('Mo-Su 09:00-14:00', { at: noon, timeZone: IST });
    assert.equal(verdict.state, 'open');
    assert.equal(verdict.minutesUntilClose, 120);
  });

  it('honours a custom window', () => {
    const verdict = evaluateOpeningHours('Mo-Su 09:00-14:00', {
      at: noon,
      timeZone: IST,
      closingSoonMinutes: 180,
    });
    assert.equal(verdict.state, 'closing-soon');
  });

  it('computes the close of an overnight span past midnight', () => {
    // 23:50 IST: an 18:00-00:20 span closes in 30 min, not 23 h.
    const verdict = evaluateOpeningHours('Mo-Su 18:00-00:20', {
      at: at('2026-10-21T18:20:00Z'),
      timeZone: IST,
    });
    assert.equal(verdict.state, 'closing-soon');
    assert.equal(verdict.minutesUntilClose, 30);
    assert.equal(verdict.closesAt, '00:20');
  });

  it('never labels unknown or closed hours as closing-soon', () => {
    const unknown = evaluateOpeningHours(null, { at: noon, timeZone: IST, closingSoonMinutes: 600 });
    assert.equal(unknown.state, 'unknown');
    assert.equal(unknown.minutesUntilClose, null);

    const closed = evaluateOpeningHours('Mo-Su 01:00-02:00', { at: noon, timeZone: IST, closingSoonMinutes: 600 });
    assert.equal(closed.state, 'closed');
  });

  it('falls back to the default window for an invalid configuration', () => {
    const verdict = evaluateOpeningHours('Mo-Su 09:00-12:20', {
      at: noon,
      timeZone: IST,
      closingSoonMinutes: -5,
    });
    assert.equal(verdict.state, 'closing-soon');
  });
});
