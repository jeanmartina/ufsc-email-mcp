import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfirmationStore, setResourceKey } from 'mcp-approval';

export interface ConfirmationEntry {
  token: string;
  resourceKey: string;
  issuedAt: number;
  expiresAt: number;
  metadata?: Record<string, unknown> | undefined;
}

export type ConsumeDetailedResult =
  | {
      status: 'consumed';
      metadata?: Record<string, unknown> | undefined;
    }
  | {
      status: 'expired';
      resourceKey?: string | undefined;
    }
  | {
      status: 'replayed';
    }
  | {
      status: 'mismatch';
      expectedResourceKey: string;
      metadata?: Record<string, unknown> | undefined;
    }
  | {
      status: 'invalid';
    };

const TOMBSTONE_RETENTION_MS = 60 * 60 * 1000;

export function constantTimeEquals(a: string, b: string): boolean {
  const hashA = crypto
    .createHash('sha256')
    .update(Buffer.from(a, 'utf8'))
    .digest();
  const hashB = crypto
    .createHash('sha256')
    .update(Buffer.from(b, 'utf8'))
    .digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function getConfirmationsDirectory(): string {
  if (
    process.env.MCP_CONFIRMATIONS_DIR &&
    process.env.MCP_CONFIRMATIONS_DIR.trim()
  ) {
    return process.env.MCP_CONFIRMATIONS_DIR.trim();
  }
  if (process.env.MCP_STATE_DIR && process.env.MCP_STATE_DIR.trim()) {
    return path.join(process.env.MCP_STATE_DIR.trim(), 'confirmations');
  }
  return path.join(os.tmpdir(), 'ufsc-imap-confirmations');
}

/**
 * A ConfirmationStore that persists tokens to disk with atomic operations,
 * ensuring tokens survive across stateless HTTP requests, process restarts,
 * client reconnects, and multi-process / worker instances while preserving
 * strict single-use, expiration, replay detection, and argument binding.
 */
export class PersistentConfirmationStore extends ConfirmationStore {
  readonly storageDir: string;
  readonly ttlMsValue: number;
  private readonly memoryCache = new Map<
    string,
    {
      token: string;
      expiresAt: number;
      metadata?: Record<string, unknown> | undefined;
    }
  >();
  private readonly spentTokens = new Map<string, number>();
  private readonly expiredTokens = new Map<string, number>();

  constructor(ttlMs = 5 * 60 * 1000, storageDir?: string) {
    super(ttlMs);
    this.ttlMsValue = ttlMs;
    this.storageDir = storageDir ?? getConfirmationsDirectory();
    this.ensureStorageDir();
  }

  private ensureStorageDir(): void {
    try {
      if (!fs.existsSync(this.storageDir)) {
        fs.mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
      }
    } catch (err) {
      console.error(
        'imap-mcp: warning: failed to initialize confirmations directory:',
        err
      );
    }
  }

  private resourceKeyToFilename(resourceKey: string): string {
    const hash = crypto.createHash('sha256').update(resourceKey).digest('hex');
    return path.join(this.storageDir, `tok_${hash}.json`);
  }

  private spentTokenToFilename(token: string): string {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    return path.join(this.storageDir, `spent_${hash}.json`);
  }

  private expiredTokenToFilename(token: string): string {
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    return path.join(this.storageDir, `exp_${hash}.json`);
  }

  private writeAtomicJson(targetPath: string, prefix: string, data: unknown): void {
    this.ensureStorageDir();
    const tmpPath = path.join(
      this.storageDir,
      `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.json`
    );
    fs.writeFileSync(tmpPath, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  }

  private recordExpiredTombstone(token: string, resourceKey: string, now: number): void {
    const retainUntil = now + TOMBSTONE_RETENTION_MS;
    this.expiredTokens.set(token, retainUntil);
    try {
      this.writeAtomicJson(this.expiredTokenToFilename(token), 'tmp_exp', {
        tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
        resourceKey,
        expiredAt: now,
        expiresAt: retainUntil,
      });
    } catch {
      // ignore tombstone write error
    }
  }

  private sweepExpiredFiles(): void {
    try {
      const now = Date.now();
      for (const [key, entry] of this.memoryCache.entries()) {
        if (now >= entry.expiresAt) {
          this.memoryCache.delete(key);
          this.expiredTokens.set(entry.token, now + TOMBSTONE_RETENTION_MS);
        }
      }
      for (const [token, exp] of this.spentTokens.entries()) {
        if (now >= exp) {
          this.spentTokens.delete(token);
        }
      }
      for (const [token, exp] of this.expiredTokens.entries()) {
        if (now >= exp) {
          this.expiredTokens.delete(token);
        }
      }

      if (!fs.existsSync(this.storageDir)) return;
      const files = fs.readdirSync(this.storageDir);
      for (const file of files) {
        if (!file.endsWith('.json')) continue;
        const filePath = path.join(this.storageDir, file);
        try {
          const raw = fs.readFileSync(filePath, 'utf8');
          const data = JSON.parse(raw) as Partial<ConfirmationEntry>;
          if (
            data &&
            typeof data.expiresAt === 'number' &&
            now >= data.expiresAt
          ) {
            if (
              file.startsWith('tok_') &&
              typeof data.token === 'string' &&
              typeof data.resourceKey === 'string'
            ) {
              this.recordExpiredTombstone(data.token, data.resourceKey, now);
            }
            fs.unlinkSync(filePath);
          }
        } catch {
          // ignore concurrent unlinks
        }
      }
    } catch {
      // ignore sweep errors
    }
  }

  override issue(
    resource: string,
    initialMetadata?: Record<string, unknown>
  ): string {
    this.sweepExpiredFiles();

    const now = Date.now();
    const expiresAt = now + this.ttlMsValue;
    const token = crypto.randomBytes(16).toString('hex');

    // 1. Update in-memory cache
    this.memoryCache.set(resource, {
      token,
      expiresAt,
      ...(initialMetadata !== undefined ? { metadata: { ...initialMetadata } } : {}),
    });

    // 2. Persist to disk atomically
    try {
      const filePath = this.resourceKeyToFilename(resource);
      const payload: ConfirmationEntry = {
        token,
        resourceKey: resource,
        issuedAt: now,
        expiresAt,
        ...(initialMetadata !== undefined ? { metadata: { ...initialMetadata } } : {}),
      };
      this.writeAtomicJson(filePath, 'tmp', payload);
    } catch (err) {
      console.error(
        'imap-mcp: warning: failed to write confirmation token to disk:',
        err
      );
    }

    return token;
  }

  /** Attach non-sensitive operation metadata (such as source UIDVALIDITY or manifest) to an active pending token. */
  setMetadata(resource: string, metadata: Record<string, unknown>): void {
    const cached = this.memoryCache.get(resource);
    if (cached) {
      cached.metadata = { ...cached.metadata, ...metadata };
    }
    try {
      const filePath = this.resourceKeyToFilename(resource);
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(raw) as ConfirmationEntry;
        data.metadata = { ...data.metadata, ...metadata };
        this.writeAtomicJson(filePath, 'tmp_meta', data);
      }
    } catch {
      // ignore metadata persistence error
    }
  }

  /**
   * Look up an active, unexpired confirmation entry by its raw token without
   * consuming it. Used to distinguish a UIDVALIDITY change or parameter mismatch
   * when validating two-phase tokens.
   */
  findEntryByToken(
    token: string | undefined
  ):
    | {
        resourceKey: string;
        metadata?: Record<string, unknown> | undefined;
        expired?: boolean | undefined;
      }
    | undefined {
    if (!token || typeof token !== 'string') return undefined;
    const now = Date.now();
    const spentExp = this.spentTokens.get(token);
    if (spentExp && now < spentExp) return undefined;
    try {
      if (fs.existsSync(this.spentTokenToFilename(token))) return undefined;
    } catch {
      // ignore
    }

    for (const [resourceKey, entry] of this.memoryCache.entries()) {
      if (constantTimeEquals(entry.token, token)) {
        if (now < entry.expiresAt) {
          return { resourceKey, metadata: entry.metadata };
        }
        return { resourceKey, metadata: entry.metadata, expired: true };
      }
    }

    try {
      if (!fs.existsSync(this.storageDir)) return undefined;
      for (const file of fs.readdirSync(this.storageDir)) {
        if (!file.startsWith('tok_') || !file.endsWith('.json')) continue;
        try {
          const raw = fs.readFileSync(
            path.join(this.storageDir, file),
            'utf8'
          );
          const data = JSON.parse(raw) as ConfirmationEntry;
          if (
            data &&
            typeof data.token === 'string' &&
            typeof data.expiresAt === 'number' &&
            constantTimeEquals(data.token, token)
          ) {
            if (now < data.expiresAt) {
              return { resourceKey: data.resourceKey, metadata: data.metadata };
            }
            return {
              resourceKey: data.resourceKey,
              metadata: data.metadata,
              expired: true,
            };
          }
        } catch {
          // ignore unreadable entry
        }
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  /** Read pending token metadata without consuming the token. */
  getMetadata(resource: string): Record<string, unknown> | undefined {
    const now = Date.now();
    const cached = this.memoryCache.get(resource);
    if (cached && now < cached.expiresAt && cached.metadata) {
      return cached.metadata;
    }
    try {
      const filePath = this.resourceKeyToFilename(resource);
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, 'utf8');
        const data = JSON.parse(raw) as ConfirmationEntry;
        if (
          data &&
          typeof data.expiresAt === 'number' &&
          now < data.expiresAt
        ) {
          return data.metadata;
        }
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  /**
   * Consumes a pending token atomically and reports the exact reason on refusal:
   * - `consumed`: valid single-use match; token is now permanently spent
   * - `replayed`: token was already consumed previously
   * - `expired`: token existed but its TTL elapsed
   * - `mismatch`: token is active and valid, but was issued for different arguments (NOT consumed)
   * - `invalid`: token does not match any active, expired, or spent token
   */
  consumeDetailed(
    resource: string,
    token: string | undefined
  ): ConsumeDetailedResult {
    if (!token || typeof token !== 'string') {
      return { status: 'invalid' };
    }
    const now = Date.now();

    // 1. Check replay (spent token)
    const spentExp = this.spentTokens.get(token);
    if (spentExp && now < spentExp) {
      return { status: 'replayed' };
    }
    const spentFilePath = this.spentTokenToFilename(token);
    try {
      if (fs.existsSync(spentFilePath)) {
        return { status: 'replayed' };
      }
    } catch {
      // ignore
    }

    // 2. Check previously expired tombstone
    const expUntil = this.expiredTokens.get(token);
    if (expUntil && now < expUntil) {
      return { status: 'expired' };
    }
    try {
      const expFilePath = this.expiredTokenToFilename(token);
      if (fs.existsSync(expFilePath)) {
        return { status: 'expired' };
      }
    } catch {
      // ignore
    }

    // 3. Look up the exact requested resource
    let candidateToken: string | undefined;
    let candidateExpiresAt: number | undefined;
    let candidateMetadata: Record<string, unknown> | undefined;
    let diskFilePath: string | undefined;
    let loadedFromDisk = false;

    try {
      diskFilePath = this.resourceKeyToFilename(resource);
      if (fs.existsSync(diskFilePath)) {
        const raw = fs.readFileSync(diskFilePath, 'utf8');
        const data = JSON.parse(raw) as ConfirmationEntry;
        if (data && typeof data.token === 'string') {
          candidateToken = data.token;
          candidateExpiresAt = data.expiresAt;
          candidateMetadata = data.metadata;
          loadedFromDisk = true;
        }
      }
    } catch {
      // fallback to memory
    }

    if (!candidateToken) {
      const mem = this.memoryCache.get(resource);
      if (mem) {
        candidateToken = mem.token;
        candidateExpiresAt = mem.expiresAt;
        candidateMetadata = mem.metadata;
      }
    }

    if (
      candidateToken !== undefined &&
      candidateExpiresAt !== undefined &&
      constantTimeEquals(token, candidateToken)
    ) {
      if (now >= candidateExpiresAt) {
        this.memoryCache.delete(resource);
        this.recordExpiredTombstone(token, resource, now);
        if (diskFilePath && fs.existsSync(diskFilePath)) {
          try {
            fs.unlinkSync(diskFilePath);
          } catch {
            // ignore
          }
        }
        return { status: 'expired', resourceKey: resource };
      }

      // MATCH: Atomically consume the token (single-use guarantee)
      this.memoryCache.delete(resource);
      const spentRetention = Math.max(this.ttlMsValue, TOMBSTONE_RETENTION_MS);
      this.spentTokens.set(token, now + spentRetention);

      let consumedSuccessfully = true;
      if (diskFilePath && loadedFromDisk) {
        try {
          if (fs.existsSync(diskFilePath)) {
            fs.unlinkSync(diskFilePath);
          } else {
            // Another concurrent process already consumed this token file
            consumedSuccessfully = false;
          }
        } catch {
          consumedSuccessfully = false;
        }
      }

      if (!consumedSuccessfully) {
        return { status: 'replayed' };
      }

      try {
        this.writeAtomicJson(spentFilePath, 'tmp_spent', {
          tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
          resourceKey: resource,
          spentAt: now,
          expiresAt: now + spentRetention,
        });
      } catch {
        // ignore spent mark write error
      }

      return { status: 'consumed', metadata: candidateMetadata };
    }

    // 4. Token did not match `resource`. Check if it belongs to ANOTHER resource
    // (argument mismatch) or expired under another resource — NEVER consuming it!
    const other = this.findEntryByToken(token);
    if (other !== undefined) {
      if (other.expired) {
        this.recordExpiredTombstone(token, other.resourceKey, now);
        return { status: 'expired', resourceKey: other.resourceKey };
      }
      return {
        status: 'mismatch',
        expectedResourceKey: other.resourceKey,
        metadata: other.metadata,
      };
    }

    return { status: 'invalid' };
  }

  override consume(resource: string, token: string | undefined): boolean {
    return this.consumeDetailed(resource, token).status === 'consumed';
  }
}

export interface MoveTargetSpec {
  uids: number[];
  destination: string;
}

export function normalizeMailboxPath(mailbox: string): string {
  const trimmed = mailbox.trim();
  return trimmed.toUpperCase() === 'INBOX' ? 'INBOX' : trimmed;
}

/**
 * Builds a deterministic canonical resource key for message move/copy operations.
 *
 * Guarantees:
 * - Order of JSON properties does not affect the key.
 * - Order of UIDs within arrays does not affect the key (sorted numerically).
 * - Order of destinations does not affect the key (sorted deterministically).
 * - "moves" batch and top-level "uids"/"destination" yield the exact same key when representing the same target set.
 * - Normalized mailbox names (e.g. INBOX is case-insensitive per RFC 3501).
 * - "mode" defaults to "move" deterministically.
 * - "mark_as_read" defaults to false deterministically.
 * - Optional account binding ties confirmation to the authenticated account.
 * - "confirm_token" is excluded from the resource key.
 */
export function buildCanonicalMoveResourceKey(params: {
  account?: string | undefined;
  source: string;
  mode?: string | undefined;
  markAsRead?: boolean | undefined;
  uids?: number[] | undefined;
  destination?: string | undefined;
  moves?: MoveTargetSpec[] | undefined;
}): string {
  const mode = params.mode === 'copy' ? 'copy' : 'move';
  const markAsRead = Boolean(params.markAsRead);
  const source = normalizeMailboxPath(params.source);
  const account = (params.account ?? '').trim().toLowerCase();

  const rawTargets: MoveTargetSpec[] = [];
  if (params.moves && Array.isArray(params.moves) && params.moves.length > 0) {
    for (const m of params.moves) {
      if (m && Array.isArray(m.uids) && m.destination) {
        rawTargets.push({ uids: m.uids, destination: m.destination });
      }
    }
  } else if (params.uids && Array.isArray(params.uids) && params.destination) {
    rawTargets.push({ uids: params.uids, destination: params.destination });
  }

  const pairs: Array<{ destination: string; uid: number }> = [];
  for (const target of rawTargets) {
    const dest = normalizeMailboxPath(String(target.destination));
    for (const rawUid of target.uids) {
      const uid = Math.floor(Number(rawUid));
      if (!Number.isNaN(uid) && uid > 0) {
        pairs.push({ destination: dest, uid });
      }
    }
  }

  pairs.sort((a, b) => {
    const cmp = a.destination.localeCompare(b.destination);
    return cmp !== 0 ? cmp : a.uid - b.uid;
  });

  const dedupedStrings: string[] = [];
  const seen = new Set<string>();
  for (const p of pairs) {
    const str = `${JSON.stringify(p.destination)}:${p.uid}`;
    if (!seen.has(str)) {
      seen.add(str);
      dedupedStrings.push(str);
    }
  }

  const meta =
    account !== ''
      ? { account, source, mark_as_read: markAsRead }
      : { source, mark_as_read: markAsRead };
  const operation = `${mode}_messages:${JSON.stringify(meta)}`;
  return setResourceKey(operation, dedupedStrings);
}

/**
 * Builds a deterministic canonical resource key for message deletion operations.
 *
 * Cryptographically / statefully binds:
 * - Authenticated account
 * - Normalized source mailbox (INBOX is case-insensitive per RFC 3501)
 * - Mailbox UIDVALIDITY
 * - Normalized, deduplicated, numerically sorted UIDs
 * - Operation type ("delete_messages")
 * - Permanent vs Trash mode
 */
export function buildCanonicalDeleteResourceKey(params: {
  account?: string | undefined;
  mailbox: string;
  uidValidity?: string | undefined;
  uids: number[];
  permanent: boolean;
}): string {
  const account = (params.account ?? '').trim().toLowerCase();
  const mailbox = normalizeMailboxPath(params.mailbox);
  const uidValidity = (params.uidValidity ?? '').trim();
  const permanent = Boolean(params.permanent);

  const normalizedUids = Array.from(
    new Set(
      params.uids
        .map((u) => Math.floor(Number(u)))
        .filter((u) => !Number.isNaN(u) && u > 0)
    )
  ).toSorted((a, b) => a - b);

  const operation = `delete_messages:${JSON.stringify({
    account,
    mailbox,
    uid_validity: uidValidity,
    permanent,
  })}`;
  return setResourceKey(
    operation,
    normalizedUids.map((uid) => String(uid))
  );
}

export type CanonicalBatchOperation =
  | {
      type: 'move';
      mailbox: string;
      destination: string;
      mode: 'move' | 'copy';
      mark_as_read: boolean;
      uids: number[];
    }
  | {
      type: 'delete';
      mailbox: string;
      permanent: boolean;
      uids: number[];
    }
  | {
      type: 'mark_read';
      mailbox: string;
      seen: boolean;
      uids: number[];
    };

export interface CanonicalBatchManifest {
  account: string;
  uid_validities: Record<string, string>;
  operations: CanonicalBatchOperation[];
}

/**
 * Builds an immutable, deterministic SHA-256 manifest hash and resource key
 * for consolidated heterogeneous batch operations.
 *
 * Any change to account, mailbox, UIDVALIDITY, operation type, destination,
 * permanent flag, mark_as_read/seen flag, or UID set produces a different hash
 * and invalidates any previously issued confirmation token.
 */
export function buildCanonicalBatchResourceKey(params: {
  account?: string | undefined;
  uidValidities: Record<string, string>;
  operations: CanonicalBatchOperation[];
}): {
  resourceKey: string;
  manifestHash: string;
  canonicalManifest: CanonicalBatchManifest;
} {
  const account = (params.account ?? '').trim().toLowerCase();

  const sortedValidities: Record<string, string> = {};
  for (const key of Object.keys(params.uidValidities).toSorted()) {
    sortedValidities[normalizeMailboxPath(key)] = String(
      params.uidValidities[key] ?? ''
    ).trim();
  }

  const normalizedOps: CanonicalBatchOperation[] = params.operations.map(
    (op) => {
      const uids = Array.from(
        new Set(
          op.uids
            .map((u) => Math.floor(Number(u)))
            .filter((u) => !Number.isNaN(u) && u > 0)
        )
      ).toSorted((a, b) => a - b);
      const mailbox = normalizeMailboxPath(op.mailbox);
      if (op.type === 'move') {
        return {
          type: 'move',
          mailbox,
          destination: normalizeMailboxPath(op.destination),
          mode: op.mode === 'copy' ? 'copy' : 'move',
          mark_as_read: Boolean(op.mark_as_read),
          uids,
        };
      }
      if (op.type === 'delete') {
        return {
          type: 'delete',
          mailbox,
          permanent: Boolean(op.permanent),
          uids,
        };
      }
      return {
        type: 'mark_read',
        mailbox,
        seen: Boolean(op.seen),
        uids,
      };
    }
  );

  const canonicalManifest: CanonicalBatchManifest = {
    account,
    uid_validities: sortedValidities,
    operations: normalizedOps,
  };

  const manifestHash = crypto
    .createHash('sha256')
    .update(JSON.stringify(canonicalManifest))
    .digest('hex');

  return {
    resourceKey: `batch_mailbox_operations:${manifestHash}`,
    manifestHash,
    canonicalManifest,
  };
}
