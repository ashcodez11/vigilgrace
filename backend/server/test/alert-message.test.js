/**
 * Alert message construction: the location line.
 *
 * The bug these pin: a shake-triggered SOS could carry a cached OS fix that was
 * minutes old, and the SMS presented it as `Location: <link>` with no timestamp
 * and no indication it was stale. A responder would be sent to where the user
 * had been. The message must now state the coordinates in text, the accuracy, and
 * whether the fix is current or last-known (with its age).
 *
 * No provider is contacted; this is pure string construction.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { alertMessage } from '../src/delivery/providers.js';

const NOW = Date.UTC(2026, 9, 23, 12, 0, 0);

function fix(overrides = {}) {
  return {
    latitude: 22.572645,
    longitude: 88.363892,
    accuracyMeters: 18,
    altitudeMeters: null,
    timestamp: NOW - 4_000,
    source: 'fresh',
    ...overrides,
  };
}

describe('alertMessage location', () => {
  it('states coordinates, accuracy and a map link for a fresh fix', () => {
    const text = alertMessage({ userName: 'Asha', trigger: 'shake', location: fix(), now: NOW });

    assert.match(text, /^VigilGrace SOS: Asha triggered an emergency alert \(shake\)\./);
    assert.match(text, /Location \(current\): 22\.572645, 88\.363892 \(±18 m\)\./);
    assert.match(text, /Map: https:\/\/maps\.google\.com\/\?q=22\.572645,88\.363892/);
    assert.doesNotMatch(text, /last known/);
  });

  it('labels a cached fix as last-known with its age', () => {
    const text = alertMessage({
      userName: 'Asha',
      trigger: 'shake',
      location: fix({ source: 'last-known', timestamp: NOW - 7 * 60_000 }),
      now: NOW,
    });

    assert.match(text, /Location \(last known 7 min ago\): 22\.572645, 88\.363892/);
    assert.match(text, /Map:/);
  });

  it('treats an old fix as stale even when it is not labelled', () => {
    const text = alertMessage({
      userName: 'Asha',
      trigger: 'manual',
      // An older client may not send `source`; the age must still be disclosed.
      location: fix({ source: undefined, timestamp: NOW - 3 * 60 * 60_000 }),
      now: NOW,
    });

    assert.match(text, /last known 3 h ago/);
  });

  it('says the location is unavailable rather than guessing one', () => {
    const text = alertMessage({ userName: 'Asha', trigger: 'manual', location: null, now: NOW });
    assert.match(text, /Location: not available\./);
    assert.doesNotMatch(text, /maps\.google\.com/);
  });

  it('never includes a phone number or a code in the body', () => {
    const text = alertMessage({ userName: 'Asha', trigger: 'shake', location: fix(), now: NOW });
    assert.doesNotMatch(text, /\+\d{7,}/);
  });
});
