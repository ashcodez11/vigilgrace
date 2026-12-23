/**
 * Opening-hours evaluation from OSM `opening_hours` syntax.
 *
 * WHY A PARSER AND NOT A BOOLEAN
 * `opening_hours` is free text written by volunteers. The only defensible
 * outputs are "this rule set says open at that local time", "it says closed", or
 * "we could not read it". Guessing the last case as open (or closed) is how a
 * safety app sends someone to a shop that shut three hours ago, so anything this
 * module cannot parse is `unknown`, and the UI must render it grey rather than
 * green or red.
 *
 * SCOPE (deliberately small, and stated so nobody over-trusts it)
 * Supported: `24/7`, day ranges (`Mo-Fr`), day lists (`Mo,We,Fr`), multiple
 * time spans per day (`09:00-13:00,15:00-18:00`), overnight spans
 * (`Fr 22:00-02:00`), `off`, and `Mo-Su` style full weeks.
 * NOT supported — reported as `unknown`, never guessed:
 *  - sunrise/sunset/dawn/dusk offsets (needs solar geometry),
 *  - `PH` / public-holiday rules (needs a holiday calendar for the region),
 *  - week numbers (`week 20-30`), month rules, `open "comment"`, variable times.
 * A rule set that mixes supported and unsupported parts is only trusted when a
 * supported rule already decides the answer for the queried moment; otherwise
 * the result is `unknown` with the reason.
 *
 * TIMEZONE
 * OSM opening hours carry no timezone. Callers pass the zone the hours should be
 * interpreted in (usually the region the place is in). This module never assumes
 * UTC: evaluating "09:00-17:00" in UTC for a place in India would report the
 * wrong answer for a third of the day.
 */

const DAYS = Object.freeze({
  su: 0,
  mo: 1,
  tu: 2,
  we: 3,
  th: 4,
  fr: 5,
  sa: 6,
});

const DAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Tokens that change the meaning of a rule we cannot evaluate faithfully. */
const UNSUPPORTED_MARKERS = /\b(sunrise|sunset|dawn|dusk|PH|week|month|easter|open\s+"|closed\s+")/i;

export class OpeningHoursError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OpeningHoursError';
  }
}

/** Validate an IANA zone name without throwing. */
export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || !timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Wall-clock parts for an instant in a zone.
 * @returns {{weekday:number, minutes:number, iso:string}}
 */
export function zonedParts(at, timeZone) {
  const date = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(date.getTime())) throw new OpeningHoursError('Invalid date.');
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
  const parts = fmt.formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const weekdayName = String(get('weekday') || '').slice(0, 2).toLowerCase();
  const weekday = DAYS[weekdayName];
  let hour = Number(get('hour'));
  // `hour12: false` can render midnight as 24 in some ICU versions.
  if (hour === 24) hour = 0;
  const minute = Number(get('minute'));
  if (!Number.isFinite(weekday) || !Number.isFinite(hour) || !Number.isFinite(minute)) {
    throw new OpeningHoursError('Could not resolve the local day/time for that time zone.');
  }
  return {
    weekday,
    minutes: hour * 60 + minute,
    iso: `${DAY_LABELS[weekday]} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

function parseClock(token) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(token.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours === 24 && minutes === 0) return 1440;
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/**
 * Parse a day expression into a set of weekday numbers.
 * Returns null when the expression is not understood.
 */
function parseDaySet(expr) {
  const out = new Set();
  for (const rawPart of expr.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const range = /^([A-Za-z]{2})-([A-Za-z]{2})$/.exec(part);
    if (range) {
      const from = DAYS[range[1].toLowerCase()];
      const to = DAYS[range[2].toLowerCase()];
      if (from === undefined || to === undefined) return null;
      let day = from;
      // A wrapping range (Fr-Mo) is legal syntax; walk forward until `to`.
      for (let guard = 0; guard < 8; guard += 1) {
        out.add(day);
        if (day === to) break;
        day = (day + 1) % 7;
      }
      continue;
    }
    const single = DAYS[part.toLowerCase()];
    if (single === undefined) return null;
    out.add(single);
  }
  return out.size > 0 ? out : null;
}

/**
 * Parse the whole value.
 *
 * @returns {{kind:'always'}|{kind:'rules', rules:Array, unsupported:boolean, unsupportedReason:string|null}|{kind:'unknown', reason:string}}
 */
export function parseOpeningHours(spec) {
  if (typeof spec !== 'string' || spec.trim() === '') {
    return { kind: 'unknown', reason: 'No opening hours are published for this place.' };
  }
  const text = spec.trim();
  if (text === '24/7') return { kind: 'always' };

  const unsupported = UNSUPPORTED_MARKERS.test(text);
  const unsupportedReason = unsupported
    ? 'The published hours use rules this app cannot evaluate (holidays, sunrise/sunset, week numbers or free text).'
    : null;

  // A rule-level `||` means "fallback if the previous rule is unknown"; treating
  // it as a separator would silently pick one branch, so refuse it.
  if (text.includes('||')) {
    return { kind: 'unknown', reason: 'The published hours use fallback rules that cannot be evaluated safely.' };
  }

  const rules = [];
  for (const rawRule of text.split(';')) {
    const rule = rawRule.trim();
    if (!rule) continue;

    // `off` / `closed` with no day prefix applies to every day.
    if (/^(off|closed)$/i.test(rule)) {
      rules.push({ days: new Set([0, 1, 2, 3, 4, 5, 6]), spans: [], off: true, raw: rule });
      continue;
    }

    // Day prefix must be recognised explicitly: a lazy character class would
    // swallow the time span instead of the day expression, turning every
    // `Mo-Fr 09:00-17:00` into "unreadable".
    const dayToken = '(?:Mo|Tu|We|Th|Fr|Sa|Su)';
    const dayPrefix = new RegExp(
      `^(${dayToken}(?:\\s*-\\s*${dayToken})?(?:\\s*,\\s*${dayToken}(?:\\s*-\\s*${dayToken})?)*)\\s+(.*)$`,
      'i',
    );
    const match = dayPrefix.exec(rule);
    let dayExpr = match ? match[1].trim() : '';
    let rest = match ? match[2].trim() : rule;

    // A value like `09:00-17:00` has no day prefix: it applies to every day.
    if (!dayExpr) dayExpr = 'Mo-Su';
    // A value like `Mo-Fr off` (day prefix followed by `off`).
    if (/^off$/i.test(rest) || /^closed$/i.test(rest)) {
      const days = parseDaySet(dayExpr);
      if (!days) return { kind: 'unknown', reason: `Unreadable day expression: "${dayExpr}".` };
      rules.push({ days, spans: [], off: true, raw: rule });
      continue;
    }

    const days = parseDaySet(dayExpr);
    if (!days) {
      // Not a day expression: the entire rule may be a bare time span we already
      // defaulted above, so this is genuinely unreadable.
      return { kind: 'unknown', reason: `Unreadable opening-hours rule: "${rule}".` };
    }

    const spans = [];
    if (rest) {
      for (const rawSpan of rest.split(',')) {
        const span = rawSpan.trim();
        if (!span) continue;
        const range = /^(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/.exec(span);
        if (!range) {
          return { kind: 'unknown', reason: `Unsupported time span "${span}" in "${rule}".` };
        }
        const start = parseClock(range[1]);
        const end = parseClock(range[2]);
        if (start === null || end === null || start === end) {
          return { kind: 'unknown', reason: `Invalid time span "${span}" in "${rule}".` };
        }
        spans.push([start, end]);
      }
    }
    if (spans.length === 0) {
      return { kind: 'unknown', reason: `No opening times in "${rule}".` };
    }
    rules.push({ days, spans, off: false, raw: rule });
  }

  if (rules.length === 0) {
    return { kind: 'unknown', reason: 'The published hours are empty.' };
  }
  return { kind: 'rules', rules, unsupported, unsupportedReason };
}

/**
 * Default window for "closing soon".
 *
 * 30 minutes is long enough to matter for a walk that is about to arrive or a
 * shop someone is deciding to detour to, and short enough that it does not label
 * most of the evening "closing soon". The value is configurable per deployment
 * and is echoed in the API so the UI can state which window it used.
 */
export const DEFAULT_CLOSING_SOON_MINUTES = 30;

/** A place is "reported open" while it is open now or about to close. */
export function isReportedOpen(state) {
  return state === 'open' || state === 'closing-soon';
}

/** HH:MM for a minute-of-day value, wrapping past midnight. */
function clockLabel(minutesOfDay) {
  const minutes = ((minutesOfDay % 1440) + 1440) % 1440;
  const h = String(Math.floor(minutes / 60)).padStart(2, '0');
  const m = String(minutes % 60).padStart(2, '0');
  return `${h}:${m}`;
}

/**
 * Evaluate opening hours for one instant.
 *
 * @param {string|null|undefined} spec  raw `opening_hours` value
 * @param {{at?: Date|number|string, timeZone?: string, closingSoonMinutes?: number}} options
 * @returns {{state:'open'|'closing-soon'|'closed'|'unknown', reason:string,
 *            confidence:'tagged'|'unknown', timeZone:string, localTime:string|null,
 *            spec:string|null, minutesUntilClose:number|null, closesAt:string|null}}
 */
export function evaluateOpeningHours(
  spec,
  { at = new Date(), timeZone = 'Asia/Kolkata', closingSoonMinutes = DEFAULT_CLOSING_SOON_MINUTES } = {},
) {
  const soonWindow =
    Number.isFinite(Number(closingSoonMinutes)) && Number(closingSoonMinutes) >= 0
      ? Number(closingSoonMinutes)
      : DEFAULT_CLOSING_SOON_MINUTES;
  const zone = isValidTimeZone(timeZone) ? timeZone : null;
  if (!zone) {
    return {
      state: 'unknown',
      reason: `Unknown time zone "${timeZone}", so opening hours cannot be evaluated.`,
      confidence: 'unknown',
      timeZone: String(timeZone),
      localTime: null,
      spec: typeof spec === 'string' ? spec : null,
      minutesUntilClose: null,
      closesAt: null,
    };
  }

  const parsed = parseOpeningHours(spec);
  const local = zonedParts(at, zone);
  const base = {
    confidence: parsed.kind === 'unknown' ? 'unknown' : 'tagged',
    timeZone: zone,
    localTime: local.iso,
    spec: typeof spec === 'string' ? spec : null,
  };

  if (parsed.kind === 'unknown') {
    return {
      ...base,
      state: 'unknown',
      reason: parsed.reason,
      minutesUntilClose: null,
      closesAt: null,
    };
  }
  if (parsed.kind === 'always') {
    return {
      ...base,
      state: 'open',
      reason: 'Published as open 24/7.',
      minutesUntilClose: null,
      closesAt: null,
    };
  }

  const { rules, unsupported, unsupportedReason } = parsed;
  const today = local.weekday;
  const yesterday = (today + 6) % 7;
  const nowMin = local.minutes;

  let openRule = null;
  let openUntil = null;
  let todayRuleExists = false;

  for (const rule of rules) {
    const appliesToday = rule.days.has(today);
    if (appliesToday) todayRuleExists = true;
    if (rule.off) continue;

    for (const [start, end] of rule.spans) {
      if (start < end) {
        // Same-day span.
        if (appliesToday && nowMin >= start && nowMin < end) {
          openRule = rule;
          openUntil = end;
        }
      } else {
        // Overnight span, e.g. 22:00-02:00: it belongs to the day it starts on.
        if (appliesToday && nowMin >= start) {
          openRule = rule;
          openUntil = end + 1440;
        }
        // ...and still covers the early hours of the following day.
        if (rule.days.has(yesterday) && nowMin < end) {
          openRule = rule;
          openUntil = end;
        }
      }
    }
  }

  if (openRule) {
    const minutesUntilClose = openUntil === null ? null : openUntil - nowMin;
    const closingSoon =
      minutesUntilClose !== null && minutesUntilClose <= soonWindow && minutesUntilClose >= 0;
    return {
      ...base,
      state: closingSoon ? 'closing-soon' : 'open',
      reason: closingSoon
        ? `Published hours "${openRule.raw}" close at ${clockLabel(openUntil)} ${zone} — about ${minutesUntilClose} min from the evaluated time.`
        : `Published hours "${openRule.raw}" cover ${local.iso} in ${zone}.`,
      minutesUntilClose,
      closesAt: openUntil === null ? null : clockLabel(openUntil),
    };
  }
  if (unsupported) {
    return {
      ...base,
      state: 'unknown',
      reason: unsupportedReason,
      minutesUntilClose: null,
      closesAt: null,
    };
  }
  if (!todayRuleExists) {
    return {
      ...base,
      state: 'closed',
      reason: `No published opening rule covers ${DAY_LABELS[today]} in ${zone}.`,
      minutesUntilClose: null,
      closesAt: null,
    };
  }
  return {
    ...base,
    state: 'closed',
    reason: `Published hours do not cover ${local.iso} in ${zone}.`,
    minutesUntilClose: null,
    closesAt: null,
  };
}

/** One-line label for a UI legend. Never says "open" without a rule behind it. */
export function openingHoursLabel(evaluation) {
  if (!evaluation) return 'Hours unknown';
  if (evaluation.state === 'closing-soon' && evaluation.minutesUntilClose !== null) {
    return `Reported open · closes in ${evaluation.minutesUntilClose} min`;
  }
  if (evaluation.state === 'open') return `Reported open · ${evaluation.localTime} ${evaluation.timeZone}`;
  if (evaluation.state === 'closed') return `Reported closed · ${evaluation.localTime} ${evaluation.timeZone}`;
  return 'Opening hours unknown';
}
