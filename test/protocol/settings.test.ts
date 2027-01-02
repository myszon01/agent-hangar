import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_SETTINGS, parseDashboardSettingsPatch, resolveSettings, sanitizeSettingsLayer } from '../../src/protocol/settings.ts';

describe('settings', () => {
  it('defaults match the architecture', () => {
    assert.deepEqual(resolveSettings(undefined), {
      bind: { host: '127.0.0.1', port: 4317 },
      terminal: { writable: true },
      ringBufferBytes: 2 * 1024 * 1024,
      maxSessions: 50,
      developmentPacks: null,
      runUnverifiedDevelopmentScripts: false,
    });
    assert.ok(Object.isFrozen(DEFAULT_SETTINGS));
  });

  it('layers defaults, user config and flags', () => {
    const resolved = resolveSettings({ bind: { port: 5000 }, maxSessions: 10 }, { bind: { port: 0 }, terminal: { writable: false } });
    assert.deepEqual(resolved.bind, { host: '127.0.0.1', port: 0 });
    assert.equal(resolved.maxSessions, 10);
    assert.equal(resolved.terminal.writable, false);
  });

  it('keeps the bind address on loopback and drops invalid values', () => {
    assert.deepEqual(sanitizeSettingsLayer({ bind: { host: '0.0.0.0', port: 80 } }), {});
    assert.deepEqual(sanitizeSettingsLayer({ bind: { host: '::1' } }), { bind: { host: '::1' } });
    assert.deepEqual(sanitizeSettingsLayer({ ringBufferBytes: 1, maxSessions: 1.5, auth: false, remote: true }), {});
    assert.deepEqual(sanitizeSettingsLayer(null), {});
    assert.equal(resolveSettings({ bind: { host: '192.168.1.2' } }).bind.host, '127.0.0.1');
  });

  it('runs development packs\' scripts only when the person turns it on, with a boolean', () => {
    assert.equal(resolveSettings({}).runUnverifiedDevelopmentScripts, false);
    assert.equal(resolveSettings({ runUnverifiedDevelopmentScripts: true }).runUnverifiedDevelopmentScripts, true);
    for (const v of ['true', 1, null]) assert.equal(resolveSettings({ runUnverifiedDevelopmentScripts: v }).runUnverifiedDevelopmentScripts, false, String(v));
    assert.deepEqual(parseDashboardSettingsPatch({ runUnverifiedDevelopmentScripts: true }), { ok: false, error: 'not_editable' });
  });

  it('lets the dashboard change only the terminal switch', () => {
    assert.deepEqual(parseDashboardSettingsPatch({ terminal: { writable: false } }), { ok: true, patch: { terminal: { writable: false } } });
    assert.deepEqual(parseDashboardSettingsPatch({}), { ok: true, patch: {} });
    assert.deepEqual(parseDashboardSettingsPatch({ bind: { host: '0.0.0.0' } }), { ok: false, error: 'not_editable' });
    assert.deepEqual(parseDashboardSettingsPatch({ terminal: { writable: false, x: 1 } }), { ok: false, error: 'not_editable' });
    assert.deepEqual(parseDashboardSettingsPatch({ terminal: { writable: 'no' } }), { ok: false, error: 'bad_value' });
    assert.deepEqual(parseDashboardSettingsPatch([]), { ok: false, error: 'not_object' });
  });
});
