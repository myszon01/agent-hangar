// Types for the parts of @myszon01/agentic-bundle 0.2.2 that src/packs/bundle-adapter.ts uses. It has no
// documented library API yet, so these are its lib/ modules as they are at 0.2.2 (the same ones hangar-crew uses).

declare module '@myszon01/agentic-bundle/lib/bundle.js' {
  export interface BundleFile {
    rel: string;
    content: Buffer;
    mode: number;
  }
  export interface BundleItem {
    name: string;
    meta: Record<string, unknown>;
    body?: string;
    files?: BundleFile[];
  }
  export interface Bundle {
    root: string;
    manifest: Record<string, unknown>;
    name: string;
    version: string;
    instructions: string | null;
    skills: BundleItem[];
    commands: BundleItem[];
    agents: BundleItem[];
    mcp: Record<string, unknown>[];
    misplaced: string[];
  }
  export function loadBundle(dir: string): Promise<Bundle>;
  export function validateBundle(bundle: Bundle): { errors: string[]; warnings: string[] };
}

declare module '@myszon01/agentic-bundle/lib/targets/index.js' {
  import type { Bundle } from '@myszon01/agentic-bundle/lib/bundle.js';
  export type Entry =
    | { type: 'file'; path: string; content: string | Buffer; executable?: boolean }
    | { type: 'block'; path: string; content: string; syntax?: string }
    | { type: 'json'; path: string; value: unknown; owns?: string[][] };
  export interface Target {
    id: string;
    label: string;
    supports: Record<string, boolean | string>;
    install(bundle: Bundle, ctx: { scope: 'user' | 'project'; dir: string; warn?: (message: string) => void }): { root: string; entries: Entry[] } | { root: string; entries: Entry[] }[];
    package(bundle: Bundle, ctx?: { warn?: (message: string) => void }): { entries: Entry[] };
  }
  export const TARGETS: Record<string, Target>;
}
