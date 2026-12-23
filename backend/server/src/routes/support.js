/**
 * Public safety-support page (GET /support).
 *
 * WHY THE BACKEND RENDERS THIS
 * Emergency numbers must be reachable by anyone — no app install, no account,
 * no JavaScript. Server-rendered HTML is the smallest thing that satisfies
 * that, and it keeps a single dataset shared with the app.
 *
 * DELIBERATE OMISSIONS
 *  - No scripts, fonts, images, analytics or cookies. The CSP allows inline
 *    styles only, so there is nothing to load and nothing to leak.
 *  - No fabricated claims of partnership, government affiliation or coverage.
 *    Where hours could not be verified from an official source, the page says so.
 *
 * The safety exit is an ordinary link: it navigates this tab to a neutral site.
 * The page states plainly that this does not erase browser history.
 */

import { loadSupportResources } from '../content/support-resources.js';

const ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

function link(url, label, className = '') {
  return `<a href="${escapeHtml(url)}"${className ? ` class="${escapeHtml(className)}"` : ''} rel="noopener noreferrer">${escapeHtml(
    label,
  )}</a>`;
}

function renderLine(line) {
  const meta = [line.operator, line.coverage, line.hours].filter(Boolean).map(escapeHtml).join(' · ');
  return `
        <li class="entry" id="${escapeHtml(line.id)}">
          <a class="dial" href="tel:${escapeHtml(line.tel)}" aria-label="Call ${escapeHtml(line.name)} on ${escapeHtml(
            line.number,
          )}">
            <span class="dial-number">${escapeHtml(line.number)}</span>
            <span class="dial-hint">Tap to call</span>
          </a>
          <div class="entry-body">
            <h3>${escapeHtml(line.name)}</h3>
            <p class="meta">${meta}</p>
            ${line.note ? `<p class="note">${escapeHtml(line.note)}</p>` : ''}
            <p class="source">Source: ${link(line.sourceUrl, line.sourceLabel)}</p>
          </div>
        </li>`;
}

function renderRegion(region) {
  const lines = [...region.lines].sort((a, b) => {
    if (a.priority === b.priority) return 0;
    return a.priority === 'emergency' ? -1 : 1;
  });
  return `
      <section class="region" aria-labelledby="region-${escapeHtml(region.id)}">
        <h2 id="region-${escapeHtml(region.id)}">${escapeHtml(region.name)}</h2>
        <ul class="entries">
${lines.map(renderLine).join('\n')}
        </ul>
      </section>`;
}

export function renderSupportPage(data) {
  const resources = (data.onlineResources ?? [])
    .map(
      (resource) => `
        <li class="resource">
          <h3>${link(resource.url, resource.name)}</h3>
          <p>${escapeHtml(resource.description)}</p>
          <p class="meta">${escapeHtml(resource.operator ?? '')}${
            resource.eligibility ? ` · ${escapeHtml(resource.eligibility)}` : ''
          }</p>
        </li>`,
    )
    .join('\n');

  const privacy = (data.privacy ?? []).map((line) => `<li>${escapeHtml(line)}</li>`).join('\n');
  const about = (data.about ?? []).map((line) => `<p>${escapeHtml(line)}</p>`).join('\n');
  const cautions = (data.cautions ?? []).map((line) => `<li>${escapeHtml(line)}</li>`).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>VigilGrace Support — emergency numbers and helplines</title>
<meta name="description" content="Emergency numbers and support services, each linked to its official source. No account or app install required.">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f8fb;
    --surface: #ffffff;
    --text: #10151c;
    --muted: #4c5a6b;
    --border: #cfd8e3;
    --accent: #1b4fbf;
    --accent-text: #ffffff;
    --emergency: #a3160f;
    --focus: #0b63d6;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0b0f14;
      --surface: #151b23;
      --text: #f2f5f8;
      --muted: #a9b6c4;
      --border: #2a3644;
      --accent: #8fb4ff;
      --accent-text: #08111f;
      --emergency: #ff8a7d;
      --focus: #8fb4ff;
    }
  }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 16px/1.55 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  }
  a { color: var(--accent); text-underline-offset: 2px; }
  a:focus-visible, .dial:focus-visible {
    outline: 3px solid var(--focus);
    outline-offset: 2px;
    border-radius: 6px;
  }
  .skip {
    position: absolute; left: -9999px; top: 0; background: var(--surface);
    padding: 10px 14px; border: 2px solid var(--focus); z-index: 10;
  }
  .skip:focus { left: 8px; top: 8px; }
  header, main, footer { padding-left: 16px; padding-right: 16px; }
  .wrap { max-width: 760px; margin: 0 auto; }
  header { padding-top: 28px; padding-bottom: 8px; }
  h1 { font-size: 1.65rem; line-height: 1.2; margin: 0 0 8px; letter-spacing: -0.01em; }
  h2 { font-size: 1.15rem; margin: 28px 0 10px; }
  h3 { font-size: 1rem; margin: 0 0 4px; }
  p { margin: 0 0 8px; }
  .lede { color: var(--muted); max-width: 60ch; }
  .exit {
    display: inline-block; margin: 12px 0 4px; padding: 10px 14px;
    border: 2px solid var(--border); border-radius: 10px; font-weight: 700;
    text-decoration: none; min-height: 44px;
  }
  .exit-note { color: var(--muted); font-size: 0.85rem; max-width: 62ch; }
  .cautions {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 12px; padding: 12px 16px; margin: 16px 0 8px;
  }
  .cautions ul { margin: 0; padding-left: 20px; }
  .cautions li { color: var(--muted); font-size: 0.88rem; margin: 4px 0; }
  .region { margin-top: 20px; }
  .entries { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
  .entry {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px;
    padding: 12px; display: grid; grid-template-columns: 108px 1fr; gap: 12px;
    align-items: start;
  }
  .dial {
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    background: var(--emergency); color: #ffffff; text-decoration: none;
    border-radius: 10px; padding: 10px 8px; min-height: 64px; text-align: center;
  }
  .dial-number { font-size: 1.25rem; font-weight: 800; letter-spacing: 0.02em; }
  .dial-hint { font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.06em; opacity: 0.9; }
  .meta { color: var(--muted); font-size: 0.82rem; }
  .note { font-size: 0.88rem; }
  .source { font-size: 0.78rem; color: var(--muted); }
  .resources { list-style: none; margin: 0; padding: 0; display: grid; gap: 12px; }
  .resource {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 12px; padding: 12px 14px;
  }
  .resource p { font-size: 0.9rem; }
  .panel {
    background: var(--surface); border: 1px solid var(--border);
    border-radius: 12px; padding: 14px 18px; margin-top: 18px;
  }
  .panel ul { margin: 0; padding-left: 20px; }
  .panel li { font-size: 0.9rem; color: var(--muted); margin: 6px 0; }
  footer { padding: 24px 16px 48px; color: var(--muted); font-size: 0.8rem; }
  footer .wrap { display: grid; gap: 6px; }
  @media (max-width: 460px) {
    .entry { grid-template-columns: 1fr; }
    .dial { flex-direction: row; gap: 10px; min-height: 52px; }
    .dial-hint { font-size: 0.72rem; }
  }
  @media (prefers-reduced-motion: reduce) {
    * { animation: none !important; transition: none !important; }
  }
</style>
</head>
<body>
<a class="skip" href="#helplines">Skip to helplines</a>

<header>
  <div class="wrap">
    <h1>VigilGrace Support</h1>
    <p class="lede">${escapeHtml(data.intro)}</p>
    <a class="exit" href="${escapeHtml(data.safetyExit.url)}" rel="noreferrer">${escapeHtml(
      data.safetyExit.label ?? 'Safety exit',
    )} →</a>
    <p class="exit-note">${escapeHtml(data.safetyExit.explanation)}</p>
    <div class="cautions" role="note">
      <ul>${cautions}</ul>
    </div>
  </div>
</header>

<main class="wrap" id="helplines">
${(data.regions ?? []).map(renderRegion).join('\n')}

  <section aria-labelledby="online-help">
    <h2 id="online-help">Image-based abuse and online complaints</h2>
    <p class="lede">These services run on their own sites. VigilGrace never asks for, uploads or stores intimate images.</p>
    <ul class="resources">
${resources}
    </ul>
  </section>

  <section class="panel" aria-labelledby="privacy">
    <h2 id="privacy" style="margin-top:0">Privacy on this page</h2>
    <ul>${privacy}</ul>
  </section>
</main>

<footer>
  <div class="wrap">
    ${about}
    <p>Data version ${escapeHtml(data.version)} · last reviewed ${escapeHtml(data.reviewedAt)}</p>
    <p>Numbers and hours are taken from the official sources linked above. If a detail differs, the official source is authoritative.</p>
  </div>
</footer>
</body>
</html>`;
}

export function registerSupportRoutes(router) {
  router.add('GET', '/support', async (req, res) => {
    let data;
    try {
      data = loadSupportResources();
    } catch (error) {
      // No helpline page at all is better than a page with invented numbers.
      console.error(`[support] ${error?.message || 'support data unavailable'}`);
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('The support directory is temporarily unavailable.');
      return;
    }

    const html = renderSupportPage(data);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      // No scripts, no external resources, no forms: the page cannot call out.
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=300',
    });
    res.end(html);
  });
}
