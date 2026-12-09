/**
 * Public support directory tests.
 *
 * What these pin:
 *  - the page is public (no token) and is real HTML, not a JSON stub;
 *  - every helpline renders a dialable `tel:` link and a source link;
 *  - the page cannot execute anything (no scripts) and sets a strict CSP;
 *  - the packaged dataset passes validation, so an unsourced or malformed entry
 *    fails here rather than shipping;
 *  - the safety exit says what it does not do (erase history).
 */

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, describe, it } from 'node:test';

import { buildApp } from '../src/app.js';
import { checkSupportData, loadSupportResources } from '../src/content/support-resources.js';
import { escapeHtml, renderSupportPage } from '../src/routes/support.js';
import { createStore } from '../src/util/store.js';

const servers = [];

after(() => {
  for (const server of servers) server.close();
});

async function startServer() {
  const app = buildApp({ store: createStore({ file: null }), env: { VIGILGRACE_RATE_LIMIT_DISABLED: '1' } });
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return `http://127.0.0.1:${server.address().port}`;
}

describe('shared support dataset', () => {
  it('passes validation with a source for every entry', () => {
    const data = loadSupportResources();
    assert.deepEqual(checkSupportData(data), []);
    for (const region of data.regions) {
      for (const line of region.lines) {
        assert.match(line.tel, /^[0-9]{2,6}$/, `${line.id} tel must be digits only`);
        assert.match(line.sourceUrl, /^https:\/\//, `${line.id} source must be https`);
      }
    }
  });

  it('rejects an entry whose tel value is not dialable', () => {
    const data = JSON.parse(JSON.stringify(loadSupportResources()));
    data.regions[0].lines[0].tel = '+91 112';
    const problems = checkSupportData(data);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /dialable/);
  });

  it('rejects an entry with no official source', () => {
    const data = JSON.parse(JSON.stringify(loadSupportResources()));
    delete data.regions[0].lines[0].sourceUrl;
    const problems = checkSupportData(data);
    assert.ok(problems.some((p) => /source must be an https URL/.test(p)));
  });
});

describe('GET /support', () => {
  it('serves public HTML without authentication and with a strict CSP', async () => {
    const base = await startServer();
    const response = await fetch(`${base}/support`);
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    const csp = response.headers.get('content-security-policy');
    assert.ok(csp, 'a CSP header must be set');
    assert.match(csp, /default-src 'none'/);
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.match(html, /<html lang="en">/);
  });

  it('renders dialable tel links and official sources for every helpline', () => {
    const data = loadSupportResources();
    const html = renderSupportPage(data);

    for (const region of data.regions) {
      for (const line of region.lines) {
        assert.ok(html.includes(`href="tel:${line.tel}"`), `${line.id} has no tel link`);
        assert.ok(html.includes(line.sourceUrl), `${line.id} has no source link`);
        assert.ok(html.includes(escapeHtml(line.name)), `${line.id} name missing`);
      }
    }
    // Emergency lines come before support lines inside a region.
    const indiaStart = html.indexOf('id="region-in"');
    const womenHelpline = html.indexOf('id="in-181"');
    const cyber = html.indexOf('id="in-1930"');
    assert.ok(indiaStart < womenHelpline && womenHelpline < cyber);
  });

  it('contains no script, form or external resource', () => {
    const html = renderSupportPage(loadSupportResources());
    assert.ok(!/<script/i.test(html));
    assert.ok(!/<form/i.test(html));
    assert.ok(!/<img/i.test(html));
    assert.ok(!/<link\s/i.test(html));
    // Every href is a tel: link or an https source; nothing else is reachable.
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
    assert.ok(hrefs.length > 10);
    for (const href of hrefs) {
      // In-page anchors are the only non-dial, non-https targets allowed.
      assert.ok(/^(tel:\d+|https:\/\/|#[a-z-]+$)/.test(href), `unexpected href: ${href}`);
    }
  });

  it('is keyboard-accessible and responsive', () => {
    const html = renderSupportPage(loadSupportResources());
    assert.match(html, /<a class="skip" href="#helplines">/, 'skip link is required');
    assert.match(html, /:focus-visible/, 'visible focus styles are required');
    assert.match(html, /@media \(max-width: 460px\)/, 'mobile layout is required');
    assert.match(html, /prefers-reduced-motion/, 'reduced-motion support is required');
    assert.match(html, /<meta name="viewport"/, 'viewport meta is required for phones');
  });

  it('states that the safety exit does not erase browser history', () => {
    const data = loadSupportResources();
    const html = renderSupportPage(data);
    assert.match(html, /does not erase your browser history/i);
    assert.ok(html.includes(data.safetyExit.url));
  });

  it('escapes data instead of injecting it as markup', () => {
    assert.equal(escapeHtml('<b>"x" & \'y\'</b>'), '&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;');

    const data = JSON.parse(JSON.stringify(loadSupportResources()));
    data.regions[0].lines[0].name = '<script>alert(1)</script>';
    const html = renderSupportPage(data);
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });
});
