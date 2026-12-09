/**
 * The Android cleartext allow-list.
 *
 * `android/` is generated and gitignored, so the only durable definition of what
 * may use plain HTTP is the config plugin. This test pins the security boundary:
 * cleartext must stay off by default, and only explicitly listed local hosts may
 * be exempted.
 */
import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

const require_ = createRequire(import.meta.url);
const plugin = require_('../plugins/with-dev-network-security-config.js') as {
  buildXml: (hosts: string[]) => string;
  BASE_HOSTS: string[];
};

describe('network security config', () => {
  it('disables cleartext globally', () => {
    expect(plugin.buildXml([])).toContain(
      '<base-config cleartextTrafficPermitted="false">',
    );
  });

  it('always allows the loopback and emulator hosts', () => {
    const xml = plugin.buildXml([]);
    expect(xml).toContain('>localhost<');
    expect(xml).toContain('>127.0.0.1<');
    expect(xml).toContain('>10.0.2.2<');
  });

  it('includes extra LAN hosts passed from app config', () => {
    const xml = plugin.buildXml(['192.168.1.2']);
    expect(xml).toContain('>192.168.1.2<');
  });

  it('de-duplicates hosts so the file stays valid', () => {
    const xml = plugin.buildXml(['10.0.2.2', '10.0.2.2']);
    expect(xml.match(/>10\.0\.2\.2</g)).toHaveLength(1);
  });

  it('keeps cleartext scoped to a domain-config, never the base-config', () => {
    const xml = plugin.buildXml(['192.168.1.2']);
    const base = xml.slice(xml.indexOf('<base-config'), xml.indexOf('</base-config>'));
    expect(base).not.toContain('cleartextTrafficPermitted="true"');
    expect(xml).toContain('<domain-config cleartextTrafficPermitted="true">');
  });

  it('escapes a hostile host value instead of emitting broken XML', () => {
    const xml = plugin.buildXml(['evil"><script>']);
    expect(xml).not.toContain('<script>');
    expect(xml).toContain('&quot;&gt;&lt;script&gt;');
  });
});
