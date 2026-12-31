/** Types for scripts/ci-changes.mjs (plain Node, run by CI before `npm ci`). */
export interface CiPlan {
  run: boolean;
  matrix: { include: { os: string; node: number }[] };
}
export declare const PLATFORM_SENSITIVE: RegExp[];
export declare function isPlatformSensitive(file: string): boolean;
export declare function classify(files: string[], options?: { full?: boolean }): CiPlan;
