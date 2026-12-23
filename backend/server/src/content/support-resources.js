/**
 * The single source of truth for the support directory.
 *
 * The same JSON is bundled into the app (so emergency numbers work offline) and
 * rendered by the public /support page. Keeping one file prevents the app and
 * the website from drifting apart on a number that matters.
 *
 * Every entry must carry the official source it came from. `checkSupportData`
 * is what enforces that — and the test suite runs it, so an unsourced number or
 * a `tel:` value that is not actually dialable fails the build rather than
 * shipping.
 */

import fs from 'node:fs';

const RESOURCE_URL = new URL('../../../../shared/support-resources.json', import.meta.url);

const PRIORITIES = new Set(['emergency', 'support']);
const TEL = /^[0-9]{2,6}$/;

let cached = null;

/**
 * Validate the dataset without throwing on the first problem, so the test can
 * report all of them. Returns an array of human-readable problems (empty = ok).
 */
export function checkSupportData(data) {
  const problems = [];
  if (!data || typeof data !== 'object') return ['The support dataset is not an object.'];
  if (typeof data.version !== 'string' || !data.version) problems.push('Missing dataset version.');
  if (typeof data.reviewedAt !== 'string' || Number.isNaN(Date.parse(data.reviewedAt))) {
    problems.push('Missing or invalid reviewedAt date.');
  }
  if (!Array.isArray(data.regions) || data.regions.length === 0) problems.push('No regions defined.');

  const seenIds = new Set();
  const checkLine = (line, where) => {
    if (!line || typeof line !== 'object') {
      problems.push(`${where}: entry is not an object.`);
      return;
    }
    if (typeof line.id !== 'string' || !line.id) problems.push(`${where}: missing id.`);
    else if (seenIds.has(line.id)) problems.push(`${where}: duplicate id ${line.id}.`);
    else seenIds.add(line.id);

    if (!PRIORITIES.has(line.priority)) problems.push(`${where}: invalid priority "${line.priority}".`);
    if (typeof line.number !== 'string' || !line.number.trim()) problems.push(`${where}: missing number.`);
    if (typeof line.tel !== 'string' || !TEL.test(line.tel)) {
      problems.push(`${where}: tel "${line.tel}" is not a dialable digit string.`);
    }
    if (typeof line.name !== 'string' || !line.name.trim()) problems.push(`${where}: missing name.`);
    if (typeof line.operator !== 'string' || !line.operator.trim()) problems.push(`${where}: missing operator.`);
    if (typeof line.coverage !== 'string' || !line.coverage.trim()) problems.push(`${where}: missing coverage.`);
    if (typeof line.hours !== 'string' || !line.hours.trim()) problems.push(`${where}: missing hours.`);
    if (typeof line.sourceLabel !== 'string' || !line.sourceLabel.trim()) {
      problems.push(`${where}: missing source label.`);
    }
    if (typeof line.sourceUrl !== 'string' || !/^https:\/\//.test(line.sourceUrl)) {
      problems.push(`${where}: source must be an https URL.`);
    }
    // Optional, but if present it is what the app's "Official website" button
    // opens, so it has the same https requirement as the source.
    if (line.websiteUrl !== undefined) {
      if (typeof line.websiteUrl !== 'string' || !/^https:\/\//.test(line.websiteUrl)) {
        problems.push(`${where}: websiteUrl must be an https URL.`);
      }
    }
  };

  for (const region of data.regions ?? []) {
    if (!region?.id || !region?.name) problems.push('A region is missing its id or name.');
    if (!Array.isArray(region?.lines) || region.lines.length === 0) {
      problems.push(`Region ${region?.id ?? '?'} has no helplines.`);
      continue;
    }
    for (const line of region.lines) checkLine(line, `${region.id}/${line?.id ?? '?'}`);
  }

  for (const resource of data.onlineResources ?? []) {
    if (!resource?.id || !resource?.name) problems.push('An online resource is missing its id or name.');
    if (typeof resource?.url !== 'string' || !/^https:\/\//.test(resource.url)) {
      problems.push(`Online resource ${resource?.id ?? '?'} must use an https URL.`);
    }
    if (typeof resource?.description !== 'string' || !resource.description.trim()) {
      problems.push(`Online resource ${resource?.id ?? '?'} is missing a description.`);
    }
  }

  for (const resource of data.officialResources ?? []) {
    if (!resource?.id || !resource?.name) problems.push('An official resource is missing its id or name.');
    if (typeof resource?.url !== 'string' || !/^https:\/\//.test(resource.url)) {
      problems.push(`Official resource ${resource?.id ?? '?'} must use an https URL.`);
    }
    if (typeof resource?.operator !== 'string' || !resource.operator.trim()) {
      problems.push(`Official resource ${resource?.id ?? '?'} is missing its operator.`);
    }
  }

  if (typeof data.safetyExit?.url !== 'string' || !/^https:\/\//.test(data.safetyExit.url)) {
    problems.push('The safety exit needs an https URL.');
  }
  if (typeof data.safetyExit?.explanation !== 'string' || !data.safetyExit.explanation.trim()) {
    problems.push('The safety exit must explain that it does not erase history.');
  }
  if (!Array.isArray(data.privacy) || data.privacy.length === 0) problems.push('Missing privacy notice.');

  return problems;
}

export function loadSupportResources() {
  if (cached) return cached;
  let raw;
  try {
    raw = fs.readFileSync(RESOURCE_URL, 'utf8');
  } catch {
    // Deployments must ship the shared/ directory next to the server; refusing
    // loudly beats serving a page with no helplines on it.
    throw new Error(
      'shared/support-resources.json is missing. Deploy the repository\'s `shared/` directory with the backend.',
    );
  }
  const data = JSON.parse(raw);
  const problems = checkSupportData(data);
  if (problems.length > 0) {
    throw new Error(`shared/support-resources.json is invalid: ${problems.join(' ')}`);
  }
  cached = data;
  return data;
}
