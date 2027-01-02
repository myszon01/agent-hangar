// Types for the public library API of @myszon01/agentic-bundle 0.3.3 (`lib/index.js`), the parts
// src/packs/bundle-adapter.ts uses. The package ships no types of its own.

declare module '@myszon01/agentic-bundle' {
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
  /** Every entry `render` returns: a file, `path` relative to the session folder. */
  export interface Entry {
    type: 'file';
    path: string;
    content: string | Buffer;
    executable?: boolean;
  }
  export function loadBundle(dir: string): Promise<Bundle>;
  export function validateBundle(bundle: Bundle): { errors: string[]; warnings: string[] };
  export function render(
    bundle: Bundle,
    target: string,
    options: { dir: string; instructions?: 'include' | 'omit'; warn?: (message: string) => void },
  ): { entries: Entry[]; instructions: string };
  export const SESSION_TARGETS: readonly string[];
}

declare module '@myszon01/agentic-bundle/lib/frontmatter.js' {
  export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string };
  export function stringifyFrontmatter(data: Record<string, unknown>, body: string): string;
}
