/**
 * Dashboard authentication (docs/architecture.md, section 5.6). Nothing here is ambient: no cookies.
 *
 * - Launch codes: 128 random bits, single use, valid 60 s, kept only in memory (by their SHA-256, so a lookup's
 *   timing says nothing about the code). `consume` deletes the code in the same synchronous step that finds it,
 *   so two concurrent exchanges can't both win. A code minted for a launcher page deletes that page when it is
 *   exchanged or expires.
 * - Credentials: 256 random bits, base64url. Stored only as SHA-256 hashes, in memory and in
 *   `tokens/credentials.json` (0600), so a restart doesn't log the dashboard out. Idle expiry 12 h, absolute 7 days.
 * - The control secret (`tokens/control`) mints launch codes, through the control handshake (`ControlChallenges`):
 *   it is never sent. The coordinator proves it holds the secret first, so a process squatting a stale port
 *   learns nothing; the CLI's proof is bound to a single-use server nonce, so a recorded one can't be replayed.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileBounded, writeFileAtomic } from '../platform/files.ts';
import { CONTROL_LIMITS, HTTP_LIMITS, controlProofInput } from '../protocol/http.ts';
import { isIsoTime, isRecord, parseJsonStrict } from '../protocol/json.ts';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const base64url = (bytes: Buffer) => bytes.toString('base64url');

interface PendingCode {
  expiresAt: number;
  timer: NodeJS.Timeout;
  onDone?: () => void;
}

export class LaunchCodes {
  readonly #codes = new Map<string, PendingCode>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  get size(): number {
    return this.#codes.size;
  }

  /** A new code. `onDone` runs once, when the code is exchanged or expires (it deletes the launcher page). */
  mint(onDone?: () => void): { code: string; expiresAt: number } {
    if (this.#codes.size >= HTTP_LIMITS.maxLaunchCodes) {
      // The oldest first: Map keeps insertion order.
      const [oldest] = this.#codes.keys();
      this.#finish(oldest!);
    }
    const code = base64url(randomBytes(16));
    const key = sha256(code);
    const expiresAt = this.#now() + HTTP_LIMITS.launchCodeTtlMs;
    const timer = setTimeout(() => this.#finish(key), HTTP_LIMITS.launchCodeTtlMs);
    timer.unref();
    this.#codes.set(key, { expiresAt, timer, ...(onDone !== undefined && { onDone }) });
    return { code, expiresAt };
  }

  /** Whether `code` was valid. Synchronous: found and deleted in one step. */
  consume(code: string): boolean {
    const key = sha256(code);
    const pending = this.#codes.get(key);
    if (pending === undefined) return false;
    this.#finish(key);
    return pending.expiresAt > this.#now();
  }

  /** Expires every code (on shutdown), deleting their launcher pages. */
  clear(): void {
    for (const key of [...this.#codes.keys()]) this.#finish(key);
  }

  #finish(key: string): void {
    const pending = this.#codes.get(key);
    if (pending === undefined) return;
    this.#codes.delete(key);
    clearTimeout(pending.timer);
    try {
      pending.onDone?.();
    } catch {
      // A launcher page that can't be deleted is swept on the next start.
    }
  }
}

interface StoredCredential {
  hash: string;
  createdAt: number;
  lastUsedAt: number;
}

export const CREDENTIALS_SCHEMA_VERSION = 1;

/** Persisted usage times are refreshed at most this often, so every request doesn't write the file. */
const TOUCH_PERSIST_MS = 60_000;

export class CredentialStore {
  readonly #file: string;
  readonly #now: () => number;
  readonly #credentials = new Map<string, StoredCredential>();
  readonly #revokeListeners = new Set<() => void>();
  #persisting: Promise<void> = Promise.resolve();

  constructor(file: string, now: () => number = Date.now) {
    this.#file = file;
    this.#now = now;
  }

  get size(): number {
    return this.#credentials.size;
  }

  /** Loads the persisted hashes. A damaged or oversized file is ignored: the user logs in again. */
  load(): void {
    const read = readFileBounded(this.#file, 256 * 1024);
    if (!read.ok) return;
    const parsed = parseJsonStrict(read.text);
    if (!parsed.ok || !isRecord(parsed.value) || parsed.value['schemaVersion'] !== CREDENTIALS_SCHEMA_VERSION) return;
    const list = parsed.value['credentials'];
    if (!Array.isArray(list)) return;
    for (const entry of list.slice(0, HTTP_LIMITS.maxCredentials)) {
      if (!isRecord(entry) || typeof entry['hash'] !== 'string' || !/^[0-9a-f]{64}$/.test(entry['hash'])) continue;
      if (!isIsoTime(entry['createdAt']) || !isIsoTime(entry['lastUsedAt'])) continue;
      const credential = { hash: entry['hash'], createdAt: Date.parse(entry['createdAt']), lastUsedAt: Date.parse(entry['lastUsedAt']) };
      if (!this.#expired(credential)) this.#credentials.set(credential.hash, credential);
    }
  }

  /** A new credential; only its hash is kept. */
  async issue(): Promise<{ credential: string; expiresAt: number }> {
    this.#prune();
    if (this.#credentials.size >= HTTP_LIMITS.maxCredentials) {
      const oldest = [...this.#credentials.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0]!;
      this.#credentials.delete(oldest.hash);
    }
    const credential = base64url(randomBytes(32));
    const now = this.#now();
    this.#credentials.set(sha256(credential), { hash: sha256(credential), createdAt: now, lastUsedAt: now });
    await this.#persist();
    return { credential, expiresAt: now + HTTP_LIMITS.credentialMaxAgeMs };
  }

  /** Whether `credential` is valid now; a valid one counts as used. */
  verify(credential: string): boolean {
    const stored = this.#credentials.get(sha256(credential));
    if (stored === undefined) return false;
    if (this.#expired(stored)) {
      this.#credentials.delete(stored.hash);
      void this.#persist();
      return false;
    }
    const now = this.#now();
    const persistDue = now - stored.lastUsedAt > TOUCH_PERSIST_MS;
    stored.lastUsedAt = now;
    if (persistDue) void this.#persist();
    return true;
  }

  /**
   * Whether `credential` is still valid, without counting as a use: for re-checking an open event stream, which
   * mustn't keep an otherwise idle credential alive.
   */
  isValid(credential: string): boolean {
    const stored = this.#credentials.get(sha256(credential));
    return stored !== undefined && !this.#expired(stored);
  }

  /** Runs `listener` after credentials are revoked (open streams then close). */
  onRevoke(listener: () => void): () => void {
    this.#revokeListeners.add(listener);
    return () => this.#revokeListeners.delete(listener);
  }

  async revokeAll(): Promise<void> {
    this.#credentials.clear();
    for (const listener of [...this.#revokeListeners]) listener();
    await this.#persist();
  }

  /** Resolves once pending writes are on disk. */
  flush(): Promise<void> {
    return this.#persisting;
  }

  #expired(c: StoredCredential): boolean {
    const now = this.#now();
    return now - c.lastUsedAt > HTTP_LIMITS.credentialIdleMs || now - c.createdAt > HTTP_LIMITS.credentialMaxAgeMs;
  }

  #prune(): void {
    for (const c of [...this.#credentials.values()]) if (this.#expired(c)) this.#credentials.delete(c.hash);
  }

  #persist(): Promise<void> {
    // Writes are chained so they land in order; each writes the state at the time it runs.
    this.#persisting = this.#persisting
      .then(() => {
        const credentials = [...this.#credentials.values()].map((c) => ({
          hash: c.hash,
          createdAt: new Date(c.createdAt).toISOString(),
          lastUsedAt: new Date(c.lastUsedAt).toISOString(),
        }));
        return writeFileAtomic(this.#file, `${JSON.stringify({ schemaVersion: CREDENTIALS_SCHEMA_VERSION, credentials }, null, 2)}\n`, { ensureDir: true });
      })
      .catch(() => {
        // Not fatal: the credentials still work until the coordinator restarts.
      });
    return this.#persisting;
  }
}

export function controlProof(secret: Buffer, role: 'coordinator' | 'cli', first: string, second: string, port: number): string {
  return createHmac('sha256', secret).update(controlProofInput(role, first, second, port)).digest('hex');
}

/** Constant-time comparison of two hex proofs of equal length. */
export function proofsEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && a.length === 32 && timingSafeEqual(a, b);
}

/** The coordinator's half of the control handshake (protocol/http.ts). */
export class ControlChallenges {
  readonly #secret: Buffer;
  readonly #now: () => number;
  /** serverNonce → the clientNonce it answered and when it expires. */
  readonly #open = new Map<string, { clientNonce: string; expiresAt: number }>();

  constructor(secret: Buffer, now: () => number = Date.now) {
    this.#secret = secret;
    this.#now = now;
  }

  /** Answers a challenge: a fresh server nonce and the coordinator's proof. */
  answer(clientNonce: string, port: number): { serverNonce: string; proof: string } {
    this.#prune();
    if (this.#open.size >= CONTROL_LIMITS.maxChallenges) {
      const [oldest] = this.#open.keys();
      this.#open.delete(oldest!);
    }
    const serverNonce = randomBytes(32).toString('hex');
    this.#open.set(serverNonce, { clientNonce, expiresAt: this.#now() + CONTROL_LIMITS.challengeTtlMs });
    return { serverNonce, proof: controlProof(this.#secret, 'coordinator', clientNonce, serverNonce, port) };
  }

  /**
   * Whether the CLI's proof is right for an open challenge. The server nonce is removed in the same synchronous
   * step, right or wrong, so it can't be tried twice.
   */
  accept(request: { clientNonce: string; serverNonce: string; proof: string }, port: number): boolean {
    const open = this.#open.get(request.serverNonce);
    if (open === undefined) return false;
    this.#open.delete(request.serverNonce);
    if (open.expiresAt <= this.#now() || open.clientNonce !== request.clientNonce) return false;
    return proofsEqual(request.proof, controlProof(this.#secret, 'cli', request.serverNonce, request.clientNonce, port));
  }

  get size(): number {
    return this.#open.size;
  }

  #prune(): void {
    const now = this.#now();
    for (const [nonce, open] of this.#open) if (open.expiresAt <= now) this.#open.delete(nonce);
  }
}
