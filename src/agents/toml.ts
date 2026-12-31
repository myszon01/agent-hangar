/**
 * The one piece of TOML Hangar writes: an array of strings, for Codex's `-c notify=[...]` (docs/architecture.md,
 * section 6.4). Each element is encoded with JSON.stringify, because JSON's string escapes (\" \\ \n \uXXXX ...)
 * are also TOML basic-string escapes. JSON.stringify leaves DEL (U+007F) and lone surrogates as they are, which
 * TOML rejects, and a control character in a path is a mistake anyway: those strings are refused, not encoded.
 */
import { LaunchRefusedError } from './adapter.ts';

// eslint-disable-next-line no-control-regex -- the characters TOML can't hold in a basic string
const UNENCODABLE = /[\u0000-\u001f\u007f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** `["a","b"]` as TOML; throws LaunchRefusedError for a string TOML can't hold. */
export function tomlStringArray(values: readonly string[]): string {
  for (const value of values) {
    if (UNENCODABLE.test(value)) throw new LaunchRefusedError(`the path ${JSON.stringify(value)} contains a control character or an unpaired surrogate, which Codex's configuration can't hold`);
  }
  return `[${values.map((v) => JSON.stringify(v)).join(',')}]`;
}
