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
 *   learns nothing; the CLI's proof is bound to a single-use, 30 s server nonce, so a recorded one can't be
 *   replayed, and the nonce is stateless, so a flood of challenges can't push a real one out.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileBounded, writeFileAtomic } from '../platform/files.ts';
import { CONTROL_LIMITS, HTTP_LIMITS, controlProofInput, spaProofInput, type ControlRole } from '../protocol/http.ts';
import { isIsoTime, isRecord, parseJsonStrict } from '../protocol/json.ts';
import { isSessionId } from '../protocol/ids.ts';
import { hookProofInput } from '../protocol/events.ts';

/** Keys the answers to challenges about credentials or sessions that don't exist; new on every start. */
const DUMMY_PROOF_KEY = randomBytes(32);

/**
 * Limits challenge answers on one route. Each key (a credential id, a session id) gets a few a second, so a
 * flood about one key can't starve the others; the total bounds the work (each answer costs an HMAC per stored
 * credential). Nothing legitimate asks more than a few times a second.
 */
export class ChallengeRate {
  readonly #perKey: number;
  readonly #total: number;
  readonly #now: () => number;
  #window = 0;
  #count = 0;
  readonly #keys = new Map<string, number>();

  constructor(perKey = 10, total = 1000, now: () => number = Date.now) {
    this.#perKey = perKey;
    this.#total = total;
    this.#now = now;
  }

  take(key: string): boolean {
    const window = Math.floor(this.#now() / 1000);
    if (window !== this.#window) {
      [this.#window, this.#count] = [window, 0];
      this.#keys.clear();
    }
    if (this.#count >= this.#total) return false;
    const used = this.#keys.get(key) ?? 0;
    if (used >= this.#perKey) return false;
    this.#count++;
    this.#keys.set(key, used + 1);
    return true;
  }
}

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
  /**
   * The port it was issued on. A browser keeps the credential per origin, and whatever serves that port next
   * owns the origin's storage: a credential works only on the port it was issued for (section 5.6).
   */
  port: number;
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

  #port: number | undefined;

  /**
   * The port this coordinator listens on. Every credential issued for another port is revoked: its origin's
   * storage may now belong to whatever took that port, and a new origin needs `agent-hangar open` anyway.
   * Returns how many were revoked.
   */
  bindPort(port: number): number {
    this.#port = port;
    let revoked = 0;
    for (const [hash, stored] of this.#credentials) {
      if (stored.port === port) continue;
      this.#credentials.delete(hash);
      revoked++;
    }
    if (revoked > 0) {
      void this.#persist();
      for (const listener of this.#revokeListeners) listener();
    }
    return revoked;
  }

  #usable(stored: StoredCredential | undefined): stored is StoredCredential {
    return stored !== undefined && stored.port === this.#port && !this.#expired(stored);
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
      // One saved without a port (an older build) can't be tied to an origin: it is dropped, and the user signs in again.
      const port = entry['port'];
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      const credential = { hash: entry['hash'], createdAt: Date.parse(entry['createdAt']), lastUsedAt: Date.parse(entry['lastUsedAt']), port };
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
    if (this.#port === undefined) throw new Error('credentials are issued only once the coordinator listens (bindPort)');
    this.#credentials.set(sha256(credential), { hash: sha256(credential), createdAt: now, lastUsedAt: now, port: this.#port });
    await this.#persist();
    return { credential, expiresAt: now + HTTP_LIMITS.credentialMaxAgeMs };
  }

  /** Whether `credential` is valid now; a valid one counts as used. */
  verify(credential: string): boolean {
    const stored = this.#credentials.get(sha256(credential));
    if (stored === undefined || stored.port !== this.#port) return false;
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
    return this.#usable(this.#credentials.get(sha256(credential)));
  }

  /**
   * The answer to the dashboard's server check (section 5.6). `id` names a credential by the hash of its stored
   * hash. For an unknown or expired one the answer is keyed by this process's secret instead: as stable as a real
   * one for the same input, so it doesn't reveal which credentials exist.
   */
  proof(id: string, nonce: string, port: number): string {
    const input = spaProofInput(id, nonce, port);
    for (const stored of this.#credentials.values()) {
      if (!this.#usable(stored) || sha256(stored.hash) !== id) continue;
      return createHmac('sha256', Buffer.from(stored.hash, 'hex')).update(input).digest('hex');
    }
    return createHmac('sha256', DUMMY_PROOF_KEY).update(input).digest('hex');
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
          port: c.port,
        }));
        return writeFileAtomic(this.#file, `${JSON.stringify({ schemaVersion: CREDENTIALS_SCHEMA_VERSION, credentials }, null, 2)}\n`, { ensureDir: true });
      })
      .catch(() => {
        // Not fatal: the credentials still work until the coordinator restarts.
      });
    return this.#persisting;
  }
}

export function controlProof(secret: Buffer, role: ControlRole, first: string, second: string, port: number): string {
  return createHmac('sha256', secret).update(controlProofInput(role, first, second, port)).digest('hex');
}

/** Constant-time comparison of two hex proofs of equal length. */
export function proofsEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && a.length === 32 && timingSafeEqual(a, b);
}

/**
 * The coordinator's half of the control handshake (protocol/http.ts). Stateless per challenge: the server nonce
 * carries its issue time and a MAC over it, the client nonce and the port, so answering a challenge stores
 * nothing and a flood of them can't push a real one out. The only state is the set of server nonces already
 * redeemed by a valid CLI proof, which only a holder of the control secret can add to, kept until they expire.
 */
export class ControlChallenges {
  readonly #secret: Buffer;
  readonly #now: () => number;
  /** Redeemed server nonce → when it would have expired. */
  readonly #used = new Map<string, number>();

  constructor(secret: Buffer, now: () => number = Date.now) {
    this.#secret = secret;
    this.#now = now;
  }

  /** Answers a challenge: a fresh server nonce and the coordinator's proof. */
  answer(clientNonce: string, port: number): { serverNonce: string; proof: string } {
    const stamp = this.#now().toString(16).padStart(12, '0').slice(-12) + randomBytes(8).toString('hex');
    const serverNonce = stamp + controlProof(this.#secret, 'nonce', stamp, clientNonce, port);
    return { serverNonce, proof: controlProof(this.#secret, 'coordinator', clientNonce, serverNonce, port) };
  }

  /**
   * Whether the CLI's proof is right, for a server nonce this coordinator issued for that client nonce and port
   * in the last 30 s, and not redeemed before. A valid proof redeems the nonce, in the same synchronous step.
   */
  accept(request: { clientNonce: string; serverNonce: string; proof: string }, port: number, role: 'cli' | 'cli-stop' = 'cli'): boolean {
    const { clientNonce, serverNonce, proof } = request;
    const stamp = serverNonce.slice(0, 28);
    const issuedAt = Number.parseInt(stamp.slice(0, 12), 16);
    const age = this.#now() - issuedAt;
    if (!(age >= 0 && age < CONTROL_LIMITS.challengeTtlMs)) return false;
    if (!proofsEqual(serverNonce.slice(28), controlProof(this.#secret, 'nonce', stamp, clientNonce, port))) return false;
    if (!proofsEqual(proof, controlProof(this.#secret, role, serverNonce, clientNonce, port))) return false;
    this.#prune();
    if (this.#used.has(serverNonce)) return false;
    this.#used.set(serverNonce, issuedAt + CONTROL_LIMITS.challengeTtlMs);
    return true;
  }

  /** Redeemed nonces still remembered. */
  get size(): number {
    return this.#used.size;
  }

  #prune(): void {
    const now = this.#now();
    for (const [nonce, expiresAt] of this.#used) if (expiresAt <= now) this.#used.delete(nonce);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Hook tokens (section 5.5)

/**
 * One random token per spawn of a session, put in the agent's environment as AGENT_HANGAR_HOOK_TOKEN. Only its
 * SHA-256 is kept, in `tokens/hooks.json` (0600), so an agent still running after a coordinator restart keeps
 * reporting. A token reaches only its own session's hook route (section 6.11).
 */
/** How long a launch token can be used: the launching tab opens the terminal at once (section 5.4). */
export const LAUNCH_TOKEN_TTL_MS = 60_000;

/**
 * One-time launch tokens (section 5.4): the launch or resume response gives one to the tab that asked, and that
 * tab's first terminal connection presents it in the auth frame, never in a URL. Single use, short-lived, bound
 * to the session; kept as hashes, in memory only (a coordinator restart ends the launch grace anyway).
 */
export class LaunchTokens {
  readonly #tokens = new Map<string, { hash: string; expires: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** A new token for the session's run just started; an earlier one for it stops working. */
  issue(sessionId: string): string {
    const token = randomBytes(32).toString('base64url');
    this.#tokens.set(sessionId, { hash: sha256(token), expires: this.#now() + LAUNCH_TOKEN_TTL_MS });
    return token;
  }

  /** Whether `token` is the session's, unused and unexpired; constant time. A token is used once, at most. */
  consume(sessionId: string, token: string): boolean {
    const stored = this.#tokens.get(sessionId);
    const presented = Buffer.from(sha256(token), 'hex');
    const expected = Buffer.from(stored?.hash ?? '0'.repeat(64), 'hex');
    const same = timingSafeEqual(presented, expected) && stored !== undefined;
    const live = stored !== undefined && this.#now() <= stored.expires;
    if (same || !live) this.#tokens.delete(sessionId);
    return same && live;
  }
}

export class HookTokens {
  readonly #file: string;
  readonly #hashes = new Map<string, string>();
  #writing: Promise<void> = Promise.resolve();

  constructor(file: string) {
    this.#file = file;
  }

  load(): void {
    const read = readFileBounded(this.#file, 1024 * 1024);
    if (!read.ok) return;
    try {
      const parsed = JSON.parse(read.text) as { hooks?: unknown };
      if (typeof parsed.hooks !== 'object' || parsed.hooks === null) return;
      for (const [id, hash] of Object.entries(parsed.hooks as Record<string, unknown>)) {
        if (isSessionId(id) && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) this.#hashes.set(id, hash);
      }
    } catch {
      // A damaged file: the running agents' hooks are refused until they are restarted.
    }
  }

  /** A new token for a session's next spawn; the previous one stops working. */
  issue(sessionId: string): string {
    const token = randomBytes(32).toString('base64url');
    this.#hashes.set(sessionId, sha256(token));
    this.#persist();
    return token;
  }

  /** Constant-time check of a presented token against the session's. */
  check(sessionId: string, token: string): boolean {
    const stored = this.#hashes.get(sessionId);
    const presented = Buffer.from(sha256(token), 'hex');
    const expected = Buffer.from(stored ?? '0'.repeat(64), 'hex');
    return timingSafeEqual(presented, expected) && stored !== undefined;
  }

  revoke(sessionId: string): void {
    if (this.#hashes.delete(sessionId)) this.#persist();
  }

  /**
   * The answer to a hook's challenge (section 5.5), keyed by the token's hash. For a session with no token it is
   * keyed by this process's secret, so the route reveals nothing and a hook that hears it sends nothing.
   */
  proof(sessionId: string, nonce: string, port: number): string {
    const stored = this.#hashes.get(sessionId);
    const input = hookProofInput(sessionId, nonce, port);
    // No token: an answer as stable as a real one, so asking twice doesn't tell which sessions have one.
    if (stored === undefined) return createHmac('sha256', DUMMY_PROOF_KEY).update(`hook\0${input}`).digest('hex');
    return createHmac('sha256', Buffer.from(stored, 'hex')).update(input).digest('hex');
  }

  #persist(): void {
    this.#writing = this.#writing
      .then(() => writeFileAtomic(this.#file, `${JSON.stringify({ schemaVersion: 1, hooks: Object.fromEntries(this.#hashes) }, null, 2)}\n`, { ensureDir: true }))
      .catch(() => {});
  }

  flush(): Promise<void> {
    return this.#writing;
  }
}
