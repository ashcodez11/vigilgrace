/**
 * The helpline directory is bundled into the app so it works offline. These
 * tests keep it honest: every entry must be dialable, sourced, and free of
 * placeholder numbers, and emergency lines must sort first.
 */

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_REGION_ID,
  SUPPORT,
  orderedLines,
  regionById,
  telUrl,
  type SupportLine,
} from '@/content/support-resources';

describe('bundled support directory', () => {
  it('has India as the default region and at least one line per region', () => {
    expect(DEFAULT_REGION_ID).toBe('in');
    expect(SUPPORT.regions.length).toBeGreaterThan(0);
    for (const region of SUPPORT.regions) {
      expect(region.lines.length, region.id).toBeGreaterThan(0);
    }
  });

  it('only contains dialable tel values and https sources', () => {
    for (const region of SUPPORT.regions) {
      for (const line of region.lines) {
        expect(line.tel, line.id).toMatch(/^[0-9]{2,6}$/);
        expect(line.sourceUrl, line.id).toMatch(/^https:\/\//);
        expect(line.sourceLabel.trim(), line.id).not.toBe('');
        expect(line.hours.trim(), line.id).not.toBe('');
      }
    }
  });

  it('contains no placeholder or obviously fake numbers', () => {
    const banned = ['0000000', '12345', '555', '99999999'];
    for (const region of SUPPORT.regions) {
      for (const line of region.lines) {
        expect(banned.includes(line.tel), `${line.id} uses ${line.tel}`).toBe(false);
      }
    }
  });

  it('includes the verified Indian emergency and women’s helplines', () => {
    const india = regionById('in');
    const numbers = india.lines.map((line) => line.number);
    expect(numbers).toContain('112');
    expect(numbers).toContain('181');
    expect(numbers).toContain('1098');
    expect(numbers).toContain('14490');
    expect(numbers).toContain('1930');
  });

  it('sorts emergency numbers before support services', () => {
    const india = regionById('in');
    const sorted = orderedLines(india);
    const lastEmergency = sorted.map((l) => l.priority).lastIndexOf('emergency');
    const firstSupport = sorted.map((l) => l.priority).indexOf('support');
    if (lastEmergency !== -1 && firstSupport !== -1) {
      expect(lastEmergency).toBeLessThan(firstSupport);
    }
  });

  it('builds a tel: URL that contains only dialable characters', () => {
    const line: SupportLine = regionById('in').lines[0];
    expect(telUrl(line)).toBe(`tel:${line.tel}`);
    expect(telUrl({ ...line, tel: '112' })).toBe('tel:112');
  });

  it('never claims unverified hours are confirmed', () => {
    for (const region of SUPPORT.regions) {
      for (const line of region.lines) {
        if (/not confirmed/i.test(line.hours)) {
          expect(line.note ?? '').toMatch(/not confirmed|could not be confirmed|112/i);
        }
      }
    }
  });

  it('includes an image-removal resource for minors and one for adults', () => {
    const urls = SUPPORT.onlineResources.map((r) => r.url);
    expect(urls).toContain('https://takeitdown.ncmec.org/');
    expect(urls.some((url) => url.includes('stopncii.org'))).toBe(true);
  });

  it('states that the safety exit does not erase browser history', () => {
    expect(SUPPORT.safetyExit.explanation).toMatch(/does not erase your browser history/i);
    expect(SUPPORT.safetyExit.url).toMatch(/^https:\/\//);
  });

  it('carries the five required Indian helplines with their official pages', () => {
    const india = regionById('in');
    const byNumber = new Map(india.lines.map((line) => [line.number, line]));

    for (const number of ['112', '181', '1091', '1098', '1930']) {
      expect(byNumber.has(number), `missing ${number}`).toBe(true);
    }

    // The official service pages the task names explicitly.
    expect(byNumber.get('112')?.websiteUrl).toBe('https://112.gov.in/');
    expect(byNumber.get('181')?.websiteUrl).toBe(
      'https://www.wcd.gov.in/offerings/women--helpline--scheme',
    );
    expect(byNumber.get('1098')?.websiteUrl).toBe('https://www.wcd.gov.in/');
    expect(byNumber.get('1930')?.websiteUrl).toBe('https://www.cybercrime.gov.in/');
  });

  it('only points official websites at government domains', () => {
    for (const region of SUPPORT.regions) {
      for (const line of region.lines) {
        if (!line.websiteUrl) continue;
        expect(line.websiteUrl, line.id).toMatch(/^https:\/\//);
        expect(line.websiteUrl, line.id).toMatch(/^https:\/\/([a-z0-9-]+\.)*gov\.in\//i);
      }
    }
  });

  it('warns that 1091 is state-specific and names Karnataka/Bengaluru', () => {
    const line = regionById('in').lines.find((entry) => entry.number === '1091');
    expect(line).toBeTruthy();
    expect(`${line?.coverage} ${line?.note}`).toMatch(/Karnataka|Bengaluru/i);
    expect(`${line?.coverage} ${line?.note}`).toMatch(/state-specific|vary by state|not guaranteed/i);
  });

  it('lists official government portals with attribution and a review date', () => {
    expect(SUPPORT.officialResources.length).toBeGreaterThan(0);
    for (const resource of SUPPORT.officialResources) {
      expect(resource.url).toMatch(/^https:\/\/([a-z0-9-]+\.)*gov\.in\//i);
      expect(resource.operator.trim()).not.toBe('');
      expect(resource.name.trim()).not.toBe('');
    }
    expect(SUPPORT.officialResources.map((r) => r.url)).toContain('https://112.gov.in/');
    expect(Number.isNaN(Date.parse(SUPPORT.reviewedAt))).toBe(false);
  });
});
