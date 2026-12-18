export type TuyaProtocolVersion = '3.1' | '3.2' | '3.3' | '3.4' | '3.5';

export const DEFAULT_PROTOCOL_VERSION: TuyaProtocolVersion = '3.4';
export const TUYA_LOCAL_KEY_LENGTH = 16;

const PROTOCOL_VERSIONS = new Set<string>(['3.1', '3.2', '3.3', '3.4', '3.5']);

export interface FanConfiguration {
  id: string;
  key: string;
  name: string;
  ip: string;
  light?: boolean;
  toggles?: boolean;
  speedButtons?: boolean;
  // A number is accepted for hand-written config.json files (`"version": 3.4`);
  // it is normalised to a string before reaching the accessory.
  version?: TuyaProtocolVersion | number;
}

export interface NormalizedFanConfiguration extends FanConfiguration {
  version: TuyaProtocolVersion;
}

export type FanConfigValidationResult =
  | { ok: true; fan: NormalizedFanConfiguration; warning?: string }
  | { ok: false; error: string };

/**
 * Users editing config.json by hand often write `"version": 3.4` (a number).
 * tuyapi compares the version as a string, so normalise it here.
 * Returns undefined for anything that is not a known protocol version.
 */
export const normalizeProtocolVersion = (version: unknown): TuyaProtocolVersion | undefined => {
  if (typeof version === 'number') {
    if (!Number.isFinite(version)) {
      return undefined;
    }
    const text = String(version);
    return PROTOCOL_VERSIONS.has(text) ? text as TuyaProtocolVersion : undefined;
  }
  if (typeof version === 'string') {
    const text = version.trim();
    return PROTOCOL_VERSIONS.has(text) ? text as TuyaProtocolVersion : undefined;
  }
  return undefined;
};

/** Device ids that appear more than once in the config (trimmed). */
export const findDuplicateIds = (ids: readonly unknown[]): string[] => {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string') {
      continue;
    }
    const trimmed = id.trim();
    if (trimmed === '') {
      continue;
    }
    if (seen.has(trimmed)) {
      duplicates.add(trimmed);
    }
    seen.add(trimmed);
  }
  return [...duplicates];
};

/**
 * Validates and normalises a single fan entry from config.json before it reaches
 * TuyAPI (which throws synchronously on invalid keys and would otherwise abort
 * discovery for the remaining fans).
 */
export const validateFanConfig = (raw: unknown): FanConfigValidationResult => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Skipping invalid fan entry in config (expected an object).' };
  }

  const candidate = raw as Record<string, unknown>;
  const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  const ip = typeof candidate.ip === 'string' ? candidate.ip.trim() : '';
  const key = typeof candidate.key === 'string' ? candidate.key : '';
  const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
  const label = name || id || 'unknown';

  const missing: string[] = [];
  if (!id) {
    missing.push('id');
  }
  if (key.trim() === '') {
    missing.push('key');
  }
  if (!ip) {
    missing.push('ip');
  }
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Skipping fan "${label}" — missing required config field(s): ${missing.join(', ')}. `
        + 'Since v2.1.0 a static "ip" is required (UDP discovery was removed). '
        + 'Add the missing field(s) in the plugin config and restart Homebridge.',
    };
  }

  if (key.length !== TUYA_LOCAL_KEY_LENGTH) {
    const whitespaceHint = key.trim().length === TUYA_LOCAL_KEY_LENGTH
      ? ' (looks like extra leading or trailing whitespace)'
      : '';
    return {
      ok: false,
      error: `Skipping fan "${label}" — invalid Tuya local key length (${key.length} characters, expected ${TUYA_LOCAL_KEY_LENGTH})${whitespaceHint}. `
        + 'Check the "key" field in the plugin config and restart Homebridge.',
    };
  }

  const rawVersion = candidate.version;
  const version = normalizeProtocolVersion(rawVersion);
  let warning: string | undefined;
  if (rawVersion !== undefined && rawVersion !== null && rawVersion !== '' && version === undefined) {
    warning = `Fan "${label}": unknown protocol version "${String(rawVersion)}", using ${DEFAULT_PROTOCOL_VERSION}.`;
  }

  const fan: NormalizedFanConfiguration = {
    ...(candidate as unknown as FanConfiguration),
    id,
    key,
    ip,
    name: name || id,
    version: version ?? DEFAULT_PROTOCOL_VERSION,
  };

  return { ok: true, fan, warning };
};
