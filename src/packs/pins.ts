/**
 * The first-party packs Agent Hangar loads, each pinned by npm package, exact version and the sha512 integrity
 * of its tarball (docs/architecture.md, section 9; L11). This file is the one place they are pinned: nothing
 * resolves "latest", a range or a tag at runtime.
 *
 * Hangar Crew and Agent Hangar are released together. Until a pack's tarball is published, its integrity is
 * null and Hangar says the pack isn't released yet (a development folder still works). The release (delivery
 * step 10) fills in each integrity from the published tarball (`npm view <package>@<version> dist.integrity`).
 */

export interface PackPin {
  /** The npm package holding the pack's source (its folder in hangar-crew's packs/). */
  package: string;
  version: string;
  /** `sha512-…` of the tarball, or null until it is published. */
  integrity: string | null;
  /** Hangar Crew's own pack: once verified, it may ship skill scripts (section 9). Trust is the pin's, not the loader's. */
  firstParty: true;
}

/** Every first-party pack, by name: hangar-crew's packs/ (crew-core, the language packs that require it, and crew-usage-litellm). */
export const PACK_PINS: Readonly<Record<string, PackPin>> = Object.freeze({
  'crew-core': { package: '@myszon01/crew-core', version: '0.1.0', integrity: null, firstParty: true },
  'crew-java': { package: '@myszon01/crew-java', version: '0.1.0', integrity: null, firstParty: true },
  'crew-terraform': { package: '@myszon01/crew-terraform', version: '0.1.0', integrity: null, firstParty: true },
  'crew-typescript': { package: '@myszon01/crew-typescript', version: '0.1.0', integrity: null, firstParty: true },
  'crew-usage-litellm': { package: '@myszon01/crew-usage-litellm', version: '0.1.0', integrity: null, firstParty: true },
});
