/**
 * Typed access to the shared support directory.
 *
 * The JSON file is the same one the backend renders at /support, so the app and
 * the public page cannot disagree about a number. It is bundled, which is the
 * point: emergency numbers must work with no network and no account.
 */

import dataset from '../../shared/support-resources.json';

export interface SupportLine {
  id: string;
  priority: 'emergency' | 'support';
  number: string;
  tel: string;
  name: string;
  operator: string;
  coverage: string;
  hours: string;
  sourceLabel: string;
  sourceUrl: string;
  /**
   * The service's own official page, when it has one. Separate from
   * `sourceUrl` (the document the number was taken from): one is "call this",
   * the other is "read why we believe this number".
   */
  websiteUrl?: string;
  note?: string;
}

export interface SupportRegion {
  id: string;
  name: string;
  lines: SupportLine[];
}

export interface OnlineResource {
  id: string;
  name: string;
  url: string;
  description: string;
  eligibility: string;
  operator: string;
}

export interface OfficialResource {
  id: string;
  name: string;
  url: string;
  operator: string;
}

export interface SupportDataset {
  version: string;
  reviewedAt: string;
  intro: string;
  cautions: string[];
  regions: SupportRegion[];
  onlineResources: OnlineResource[];
  /** Government portals the directory itself points at, with attribution. */
  officialResources: OfficialResource[];
  safetyExit: { label: string; url: string; explanation: string };
  privacy: string[];
  about: string[];
}

export const SUPPORT = dataset as SupportDataset;

/** India first, then the rest in declaration order. */
export const DEFAULT_REGION_ID = SUPPORT.regions[0]?.id ?? 'in';

/** Emergency numbers before support services; stable within each group. */
export function orderedLines(region: SupportRegion): SupportLine[] {
  return [...region.lines].sort((a, b) => {
    if (a.priority === b.priority) return 0;
    return a.priority === 'emergency' ? -1 : 1;
  });
}

export function regionById(id: string): SupportRegion {
  return SUPPORT.regions.find((region) => region.id === id) ?? SUPPORT.regions[0];
}

/** A `tel:` target that only ever contains dialable characters. */
export function telUrl(line: SupportLine): string {
  return `tel:${line.tel.replace(/[^0-9+*#]/g, '')}`;
}

/**
 * The number to show in the big primary action: the first emergency line of the
 * default region, so the prominent button cannot drift from the directory.
 */
export function primaryEmergencyLine(regionId: string = DEFAULT_REGION_ID): SupportLine | null {
  return orderedLines(regionById(regionId)).find((line) => line.priority === 'emergency') ?? null;
}
