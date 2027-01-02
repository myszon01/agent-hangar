/**
 * Settings defaults and layers (docs/architecture.md, section 8.3): defaults → user config → CLI flags.
 * Security-relevant settings (bind address and port) come only from user config or flags, never from the
 * dashboard. Auth is always on and is not a setting. Browser, remote access and the MCP gateway are not
 * available in v0.1, so they have no settings either.
 */

import { isRecord } from './json.ts';

export interface Settings {
  bind: { host: '127.0.0.1' | '::1'; port: number };
  terminal: { writable: boolean };
  ringBufferBytes: number;
  maxSessions: number;
  /**
   * A folder of pack folders to load instead of the pinned packs, for developing packs (section 9), e.g. a
   * hangar-crew checkout's `packs/`. Absolute. Packs from it are labelled "development, not verified". Only from
   * the user config, never from the dashboard.
   */
  developmentPacks: string | null;
  /**
   * Whether packs from `developmentPacks` may have skill scripts, which the agent may then run: the person's own
   * code, not verified by Hangar. Off by default; a development pack with scripts is refused until it is on.
   * Pinned first-party packs need no setting. Only from the user config.
   */
  runUnverifiedDevelopmentScripts: boolean;
}

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  bind: Object.freeze({ host: '127.0.0.1', port: 4317 }),
  terminal: Object.freeze({ writable: true }),
  ringBufferBytes: 2 * 1024 * 1024,
  maxSessions: 50,
  developmentPacks: null,
  runUnverifiedDevelopmentScripts: false,
}) as Settings;

export const SETTINGS_LIMITS = {
  ringBufferBytes: { min: 64 * 1024, max: 64 * 1024 * 1024 },
  maxSessions: { min: 1, max: 200 },
} as const;

/** A partial settings layer, as read from config/settings.json or built from CLI flags. */
export interface SettingsLayer {
  bind?: { host?: Settings['bind']['host']; port?: number };
  terminal?: { writable?: boolean };
  ringBufferBytes?: number;
  maxSessions?: number;
  developmentPacks?: string;
  runUnverifiedDevelopmentScripts?: boolean;
}

/** An absolute path, bounded: `/…` or `C:\…`; a network path (`\\server\share`, `//server/share`) is refused. */
function isAbsolutePath(value: unknown): value is string {
  // eslint-disable-next-line no-control-regex
  return typeof value === 'string' && value.length <= 4096 && !/[\u0000-\u001f]/.test(value) && ((value.startsWith('/') && !value.startsWith('//')) || /^[A-Za-z]:[\\/]/.test(value));
}

function isPort(value: unknown): value is number {
  // 0 asks the OS for a free port; privileged ports are refused.
  return typeof value === 'number' && Number.isInteger(value) && (value === 0 || (value >= 1024 && value <= 65535));
}

function intIn(value: unknown, range: { min: number; max: number }): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= range.min && value <= range.max;
}

/**
 * Keeps only known keys with valid values. In v0.1 the bind host is loopback only: anything else is dropped
 * (remote access is v0.2 and needs its own auth design, section 11.5).
 */
export function sanitizeSettingsLayer(raw: unknown): SettingsLayer {
  const out: SettingsLayer = {};
  if (!isRecord(raw)) return out;
  if (isRecord(raw.bind)) {
    const bind: NonNullable<SettingsLayer['bind']> = {};
    if (raw.bind.host === '127.0.0.1' || raw.bind.host === '::1') bind.host = raw.bind.host;
    if (isPort(raw.bind.port)) bind.port = raw.bind.port;
    if (Object.keys(bind).length > 0) out.bind = bind;
  }
  if (isRecord(raw.terminal) && typeof raw.terminal.writable === 'boolean') out.terminal = { writable: raw.terminal.writable };
  if (intIn(raw.ringBufferBytes, SETTINGS_LIMITS.ringBufferBytes)) out.ringBufferBytes = raw.ringBufferBytes;
  if (intIn(raw.maxSessions, SETTINGS_LIMITS.maxSessions)) out.maxSessions = raw.maxSessions;
  if (isAbsolutePath(raw.developmentPacks)) out.developmentPacks = raw.developmentPacks;
  if (typeof raw.runUnverifiedDevelopmentScripts === 'boolean') out.runUnverifiedDevelopmentScripts = raw.runUnverifiedDevelopmentScripts;
  return out;
}

/** Defaults → user config → flags. Each layer is sanitised first, so an invalid value falls through. */
export function resolveSettings(user: unknown, flags: unknown = {}): Settings {
  const layers = [sanitizeSettingsLayer(user), sanitizeSettingsLayer(flags)];
  const result: Settings = {
    bind: { ...DEFAULT_SETTINGS.bind },
    terminal: { ...DEFAULT_SETTINGS.terminal },
    ringBufferBytes: DEFAULT_SETTINGS.ringBufferBytes,
    maxSessions: DEFAULT_SETTINGS.maxSessions,
    developmentPacks: DEFAULT_SETTINGS.developmentPacks,
    runUnverifiedDevelopmentScripts: DEFAULT_SETTINGS.runUnverifiedDevelopmentScripts,
  };
  for (const layer of layers) {
    if (layer.bind?.host !== undefined) result.bind.host = layer.bind.host;
    if (layer.bind?.port !== undefined) result.bind.port = layer.bind.port;
    if (layer.terminal?.writable !== undefined) result.terminal.writable = layer.terminal.writable;
    if (layer.ringBufferBytes !== undefined) result.ringBufferBytes = layer.ringBufferBytes;
    if (layer.maxSessions !== undefined) result.maxSessions = layer.maxSessions;
    if (layer.developmentPacks !== undefined) result.developmentPacks = layer.developmentPacks;
    if (layer.runUnverifiedDevelopmentScripts !== undefined) result.runUnverifiedDevelopmentScripts = layer.runUnverifiedDevelopmentScripts;
  }
  return result;
}

/** What `PATCH /api/settings` may change from the dashboard. */
export interface DashboardSettingsPatch {
  terminal?: { writable?: boolean };
}

export type PatchResult = { ok: true; patch: DashboardSettingsPatch } | { ok: false; error: 'not_object' | 'not_editable' | 'bad_value' };

/** Strict: any key outside the dashboard-editable set is refused, rather than ignored, so a UI bug is visible. */
export function parseDashboardSettingsPatch(raw: unknown): PatchResult {
  if (!isRecord(raw)) return { ok: false, error: 'not_object' };
  for (const key of Object.keys(raw)) if (key !== 'terminal') return { ok: false, error: 'not_editable' };
  if (raw.terminal === undefined) return { ok: true, patch: {} };
  if (!isRecord(raw.terminal)) return { ok: false, error: 'bad_value' };
  for (const key of Object.keys(raw.terminal)) if (key !== 'writable') return { ok: false, error: 'not_editable' };
  if (raw.terminal.writable === undefined) return { ok: true, patch: { terminal: {} } };
  if (typeof raw.terminal.writable !== 'boolean') return { ok: false, error: 'bad_value' };
  return { ok: true, patch: { terminal: { writable: raw.terminal.writable } } };
}
