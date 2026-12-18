import { ImapFlow } from 'imapflow';
import type {
  FetchMessageObject,
  FetchQueryObject,
  ListResponse,
  SearchObject,
  StatusObject,
} from 'imapflow';

import {
  missingConfigKeys,
  missingConfigMessage,
  type Config,
  type ImapConfig,
} from './config.js';
import {
  classifyMailError,
  MailError,
  ToolInputError,
  type MailErrorCategory,
  type MailErrorDetails,
} from './errors.js';
import { isMessageId } from './message.js';

/**
 * Everything this server needs from an IMAP connection.
 *
 * Narrowing imapflow to an interface is what makes the tools testable: the unit
 * tests inject a fake through {@link ImapClientFactory} instead of standing up a
 * real server, and the surface stays small enough that the fake cannot silently
 * drift away from the real thing.
 */
export interface ImapConnection {
  connect(): Promise<void>;
  logout(): Promise<void>;
  close(): void;
  noop(): Promise<void>;
  list(options?: {
    statusQuery?: { messages?: boolean; unseen?: boolean; uidNext?: boolean };
  }): Promise<ListResponse[]>;
  status(path: string, query: Record<string, boolean>): Promise<StatusObject>;
  getMailboxLock(
    path: string,
    options?: { readOnly?: boolean }
  ): Promise<{ path: string; release(): void }>;
  search(
    query: SearchObject,
    options?: { uid?: boolean }
  ): Promise<number[] | false>;
  fetch(
    range: number[] | string,
    query: FetchQueryObject,
    options?: { uid?: boolean }
  ): AsyncIterableIterator<FetchMessageObject>;
  download(
    range: string,
    part?: string,
    options?: { uid?: boolean; maxBytes?: number }
  ): Promise<{
    meta: { contentType: string; charset?: string; filename?: string };
    content: NodeJS.ReadableStream;
  }>;
  messageFlagsAdd(
    range: number[],
    flags: string[],
    options?: { uid?: boolean; silent?: boolean }
  ): Promise<boolean>;
  messageFlagsRemove(
    range: number[],
    flags: string[],
    options?: { uid?: boolean; silent?: boolean }
  ): Promise<boolean>;
  messageMove(
    range: number[],
    destination: string,
    options?: { uid?: boolean }
  ): Promise<unknown>;
  messageCopy(
    range: number[],
    destination: string,
    options?: { uid?: boolean }
  ): Promise<unknown>;
  messageDelete(range: number[], options?: { uid?: boolean }): Promise<boolean>;
  append(
    path: string,
    content: string | Buffer,
    flags?: string[],
    date?: Date
  ): Promise<unknown>;
  mailboxCreate(path: string): Promise<unknown>;
  mailboxRename(path: string, newPath: string): Promise<unknown>;
  mailboxDelete(path: string): Promise<unknown>;
  readonly capabilities: Map<string, boolean | number>;
  readonly mailbox:
    | false
    | {
        path: string;
        permanentFlags: Set<string>;
        uidValidity?: bigint | number | undefined;
      };
  readonly usable?: boolean | undefined;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type ImapClientFactory = (config: ImapConfig) => ImapConnection;

const defaultFactory: ImapClientFactory = (config) =>
  new ImapFlow({
    host: config.host ?? '',
    port: config.port,
    secure: config.tls === 'implicit',
    // Left unset, imapflow upgrades opportunistically — which means a
    // downgrade attack succeeds silently. Both non-implicit modes say
    // explicitly which one they meant.
    doSTARTTLS: config.tls === 'starttls',
    auth: { user: config.user ?? '', pass: config.password ?? '' },
    // Bounded network timeouts so dead NAT/firewall paths fail deterministically
    // instead of hanging sockets indefinitely.
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    // The library logs full IMAP traffic — message bodies included — to stdout
    // by default. stdout is the MCP transport, so this is not optional.
    logger: false,
    // Scoped to this connection: NODE_TLS_REJECT_UNAUTHORIZED would disable
    // certificate checking for the whole process, SMTP included.
    tls: config.insecureTls ? { rejectUnauthorized: false } : {},
  }) as unknown as ImapConnection;

/** How long a single IMAP command may take before the call is abandoned. */
const COMMAND_TIMEOUT_MS = 30_000;

/**
 * How long a refused authentication attempt is answered from memory so a retry
 * loop cannot lock out the mailbox account on the provider.
 */
export const LOGIN_COOLDOWN_MS = 10_000;

/** Exponential backoff bounds for transient connectivity failures during connect(). */
export const CONNECT_BACKOFF_BASE_MS = 1_000;
export const CONNECT_BACKOFF_MAX_MS = 15_000;

/** Idle connections are closed cleanly after 5 minutes to avoid stale NAT/Dovecot drops. */
export const IDLE_TIMEOUT_MS = 5 * 60_000;

/** Folders one listing may carry. Past this the rest is counted, not dropped in silence. */
export const MAX_MAILBOXES = 1000;
export const MAX_STATUS_QUERIES = 100;
export const STATUS_BUDGET_MS = 20_000;

export interface ImapClientOptions {
  /** Base backoff delay for transient connect errors (defaults to CONNECT_BACKOFF_BASE_MS). */
  connectBackoffBaseMs?: number | undefined;
  /** Maximum backoff delay for transient connect errors (defaults to CONNECT_BACKOFF_MAX_MS). */
  connectBackoffMaxMs?: number | undefined;
  /** Jitter generator in [0, 1) (defaults to Math.random). */
  jitter?: (() => number) | undefined;
  /** Idle connection close timeout in ms; 0 disables idle reaping. */
  idleTimeoutMs?: number | undefined;
}

export interface ConnectionHealthSnapshot {
  connected: boolean;
  connecting: boolean;
  usable: boolean;
  auth_cooldown_active: boolean;
  auth_cooldown_last_attempt_at?: string | undefined;
  auth_cooldown_next_attempt_at?: string | undefined;
  connect_backoff_active: boolean;
  connect_backoff_failures: number;
  connect_backoff_last_attempt_at?: string | undefined;
  connect_backoff_next_attempt_at?: string | undefined;
  total_connects: number;
  total_reconnects: number;
  last_error_category?: MailErrorCategory | undefined;
  last_error_code?: string | undefined;
  last_error_at?: string | undefined;
}

export interface MailboxSummary {
  path: string;
  name: string;
  delimiter: string;
  specialUse: string | undefined;
  subscribed: boolean;
  selectable: boolean;
  messages: number | undefined;
  unseen: number | undefined;
  uidNext: number | undefined;
}

export interface MailboxListing {
  mailboxes: MailboxSummary[];
  /** Folders the server listed, including those past {@link MAX_MAILBOXES}. */
  total: number;
  /**
   * Selectable folders whose counters were not fetched: past the per-call
   * STATUS ceiling or its time budget, or refused by the server.
   */
  statusOmitted: number;
}

export interface OperationOptions {
  /**
   * Whether a connection drop AFTER `fn` started may automatically retry `fn`
   * on a new connection. Defaults to `true` for read-only operations and
   * `false` for write operations (`readOnly === false`), preventing blind
   * re-execution of non-idempotent writes whose server outcome is unknown.
   */
  retryOnConnectionError?: boolean | undefined;
  /** Logical operation stage for structured error diagnostics. */
  stage?: string | undefined;
}

/**
 * Connection manager around a single IMAP account.
 *
 * Reads take the mailbox lock read-only and use BODY.PEEK throughout, so
 * fetching a message never changes what the human sees as unread. The only
 * exception is deliberate and explicit: {@link tagSeen}, which writes the
 * server's own bookkeeping keyword.
 */
export class ImapClient {
  private connection: ImapConnection | undefined;
  private connecting: Promise<ImapConnection> | undefined;
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly attachedListeners = new WeakSet<object>();

  /**
   * Authentication lockout guard: remembers failed logins for LOGIN_COOLDOWN_MS.
   * Calls rejected during the cooldown NEVER mutate `at` or `nextAttemptAt`.
   */
  private authRefused:
    | { at: number; nextAttemptAt: number; error: MailError }
    | undefined;

  /**
   * Transient connectivity circuit breaker with bounded exponential backoff + jitter.
   * Calls rejected during the backoff window NEVER mutate `failures`,
   * `lastAttemptAt`, or `nextAttemptAt`.
   */
  private connectBackoff:
    | {
        failures: number;
        lastAttemptAt: number;
        nextAttemptAt: number;
        error: MailError;
      }
    | undefined;

  private totalConnects = 0;
  private totalReconnects = 0;
  private lastErrorInfo:
    | { category: MailErrorCategory; code: string | undefined; at: string }
    | undefined;

  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly jitterFn: () => number;
  private readonly idleTimeoutMs: number;

  constructor(
    private readonly config: Config,
    private readonly factory: ImapClientFactory = defaultFactory,
    options: ImapClientOptions = {}
  ) {
    this.backoffBaseMs = options.connectBackoffBaseMs ?? CONNECT_BACKOFF_BASE_MS;
    this.backoffMaxMs = options.connectBackoffMaxMs ?? CONNECT_BACKOFF_MAX_MS;
    this.jitterFn = options.jitter ?? Math.random;
    this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  }

  /** Non-sensitive live diagnostic snapshot of connection & backoff state. */
  getConnectionHealthSnapshot(): ConnectionHealthSnapshot {
    const now = Date.now();
    const authActive =
      this.authRefused !== undefined && now < this.authRefused.nextAttemptAt;
    const backoffActive =
      this.connectBackoff !== undefined &&
      now < this.connectBackoff.nextAttemptAt;
    const usable =
      this.connection !== undefined && this.connection.usable !== false;
    return {
      connected: this.connection !== undefined,
      connecting: this.connecting !== undefined,
      usable,
      auth_cooldown_active: authActive,
      ...(this.authRefused !== undefined
        ? {
            auth_cooldown_last_attempt_at: new Date(
              this.authRefused.at
            ).toISOString(),
            auth_cooldown_next_attempt_at: new Date(
              this.authRefused.nextAttemptAt
            ).toISOString(),
          }
        : {}),
      connect_backoff_active: backoffActive,
      connect_backoff_failures: this.connectBackoff?.failures ?? 0,
      ...(this.connectBackoff !== undefined
        ? {
            connect_backoff_last_attempt_at: new Date(
              this.connectBackoff.lastAttemptAt
            ).toISOString(),
            connect_backoff_next_attempt_at: new Date(
              this.connectBackoff.nextAttemptAt
            ).toISOString(),
          }
        : {}),
      total_connects: this.totalConnects,
      total_reconnects: this.totalReconnects,
      ...(this.lastErrorInfo !== undefined
        ? {
            last_error_category: this.lastErrorInfo.category,
            last_error_code: this.lastErrorInfo.code,
            last_error_at: this.lastErrorInfo.at,
          }
        : {}),
    };
  }

  /** Credentials are checked per call, not at startup. */
  private assertConfigured(): void {
    const missing = missingConfigKeys(this.config);
    if (missing.length > 0) {
      throw new MailError(
        missingConfigMessage(missing),
        'MISSING_CONFIG',
        '',
        {
          category: 'configuration',
          stage: 'config',
          transient: false,
          mailboxMutated: false,
        }
      );
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private touchIdleTimer(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || this.connection === undefined) return;
    const expected = this.connection;
    this.idleTimer = setTimeout(() => {
      if (this.connection !== expected) return;
      this.idleTimer = undefined;
      void this.close().catch(() => {
        // Best-effort idle close.
      });
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private attachConnectionListeners(client: ImapConnection): void {
    if (typeof client.on !== 'function') return;
    if (this.attachedListeners.has(client as unknown as object)) return;
    this.attachedListeners.add(client as unknown as object);

    client.on('error', (rawErr: unknown) => {
      const wrapped = asMailError(rawErr, {
        stage: 'socket_event',
        mailboxMutated: false,
      });
      this.lastErrorInfo = {
        category: wrapped.details.category,
        code: wrapped.code,
        at: new Date().toISOString(),
      };
      console.error(
        `imap-mcp: connection socket error (category=${wrapped.details.category}, code=${wrapped.code ?? 'unknown'}): ${wrapped.message}`
      );
      if (this.connection === client) {
        this.forget();
      }
    });

    client.on('close', () => {
      if (this.connection === client) {
        this.clearIdleTimer();
        this.connection = undefined;
      }
    });
  }

  private computeBackoffDelayMs(failures: number): number {
    const exp = Math.min(
      this.backoffMaxMs,
      this.backoffBaseMs * 2 ** Math.max(0, failures - 1)
    );
    const jitterFactor = Math.max(0, Math.min(0.999999, this.jitterFn()));
    const jitterMs = Math.round(exp * 0.2 * jitterFactor);
    return Math.min(this.backoffMaxMs, exp + jitterMs);
  }

  private async openConnection(isReconnect = false): Promise<ImapConnection> {
    this.assertConfigured();

    // If a cached connection became unusable (closed/broken asynchronously), drop it.
    if (this.connection !== undefined) {
      if (this.connection.usable === false) {
        this.forget();
      } else {
        this.touchIdleTimer();
        return this.connection;
      }
    }

    if (this.connecting !== undefined) return this.connecting;

    const now = Date.now();

    // 1. Auth lockout guard (strictly preserves account-lockout protection; NEVER refreshes `at`).
    const authRefused = this.authRefused;
    if (authRefused !== undefined) {
      if (now < authRefused.nextAttemptAt) {
        const elapsed = Math.max(0, now - authRefused.at);
        const remainingMs = authRefused.nextAttemptAt - now;
        const lastIso = new Date(authRefused.at).toISOString();
        const nextIso = new Date(authRefused.nextAttemptAt).toISOString();
        throw new MailError(
          `${authRefused.error.message} (repeated from memory: the connection was ` +
            `refused ${Math.round(elapsed / 1000)} seconds ago and is not ` +
            `retried for ${LOGIN_COOLDOWN_MS / 1000} seconds, so a wrong ` +
            `password cannot lock the account; next attempt possible at ${nextIso})`,
          authRefused.error.code,
          authRefused.error.responseText,
          {
            category: 'backoff',
            stage: 'auth_cooldown',
            transient: false,
            lastAttemptAt: lastIso,
            nextAttemptAt: nextIso,
            retryAfterMs: remainingMs,
            mailboxMutated: false,
          }
        );
      }
      // Cooldown expired — allow a real attempt now.
      this.authRefused = undefined;
    }

    // 2. Transient connectivity circuit breaker (exponential backoff + jitter; NEVER refreshes timestamps).
    const backoff = this.connectBackoff;
    if (backoff !== undefined) {
      if (now < backoff.nextAttemptAt) {
        const elapsed = Math.max(0, now - backoff.lastAttemptAt);
        const remainingMs = backoff.nextAttemptAt - now;
        const lastIso = new Date(backoff.lastAttemptAt).toISOString();
        const nextIso = new Date(backoff.nextAttemptAt).toISOString();
        throw new MailError(
          `${backoff.error.message} (connectivity backoff active after ${backoff.failures} failed attempt(s), ` +
            `last real attempt ${Math.round(elapsed / 1000)}s ago; waiting before reconnecting, ` +
            `next attempt possible at ${nextIso})`,
          backoff.error.code,
          backoff.error.responseText,
          {
            category: 'backoff',
            stage: 'connect_backoff',
            transient: true,
            lastAttemptAt: lastIso,
            nextAttemptAt: nextIso,
            retryAfterMs: remainingMs,
            mailboxMutated: false,
          }
        );
      }
    }

    const attemptStartedAt = Date.now();
    this.connecting = (async () => {
      // Yield once, so the assignment above has happened before anything
      // below can clear it. A factory that throws synchronously used to run
      // the `finally` first and then be overwritten by the rejected promise,
      // which every later call then received.
      await Promise.resolve();
      let client: ImapConnection | undefined;
      try {
        client = this.factory(this.config.imap);
        this.attachConnectionListeners(client);
        await client.connect();
        this.connection = client;
        this.authRefused = undefined;
        this.connectBackoff = undefined;
        this.totalConnects += 1;
        if (isReconnect) {
          this.totalReconnects += 1;
        }
        this.touchIdleTimer();
        return client;
      } catch (error) {
        try {
          client?.close();
        } catch {
          // ignore cleanup failure
        }
        const failedAt = Date.now();
        const lastIso = new Date(failedAt).toISOString();
        const raw = asMailError(error, {
          stage: 'connect',
          lastAttemptAt: lastIso,
          mailboxMutated: false,
        });

        this.lastErrorInfo = {
          category: raw.details.category,
          code: raw.code,
          at: lastIso,
        };

        if (raw.details.category === 'authentication') {
          const nextAttemptAt = failedAt + LOGIN_COOLDOWN_MS;
          const wrapped = new MailError(raw.message, raw.code, raw.responseText, {
            ...raw.details,
            stage: 'authenticate',
            transient: false,
            lastAttemptAt: lastIso,
            nextAttemptAt: new Date(nextAttemptAt).toISOString(),
            retryAfterMs: LOGIN_COOLDOWN_MS,
            mailboxMutated: false,
          });
          this.authRefused = {
            at: failedAt,
            nextAttemptAt,
            error: wrapped,
          };
          console.error(
            `imap-mcp: authentication failed at ${lastIso} (code=${wrapped.code ?? 'AUTHENTICATIONFAILED'}); cooldown until ${new Date(nextAttemptAt).toISOString()}`
          );
          throw wrapped;
        }

        if (raw.details.transient) {
          const prevFailures = this.connectBackoff?.failures ?? 0;
          const failures = prevFailures + 1;
          const delayMs = this.computeBackoffDelayMs(failures);
          const nextAttemptAt = failedAt + delayMs;
          const wrapped = new MailError(raw.message, raw.code, raw.responseText, {
            ...raw.details,
            stage: 'connect',
            transient: true,
            lastAttemptAt: lastIso,
            nextAttemptAt: new Date(nextAttemptAt).toISOString(),
            retryAfterMs: delayMs,
            mailboxMutated: false,
          });
          this.connectBackoff = {
            failures,
            lastAttemptAt: failedAt,
            nextAttemptAt,
            error: wrapped,
          };
          console.error(
            `imap-mcp: connect failed transiently (attempt #${failures}, category=${wrapped.details.category}, code=${wrapped.code ?? 'unknown'}, elapsed=${failedAt - attemptStartedAt}ms); backoff ${delayMs}ms until ${new Date(nextAttemptAt).toISOString()}`
          );
          throw wrapped;
        }

        // Permanent DNS / TLS / config failure: do NOT confuse with wrong password lockout.
        console.error(
          `imap-mcp: connect failed permanently (category=${raw.details.category}, code=${raw.code ?? 'unknown'}): ${raw.message}`
        );
        throw raw;
      } finally {
        this.connecting = undefined;
      }
    })();
    return this.connecting;
  }

  /**
   * Runs `fn` with the mailbox open and the lock held.
   *
   * Reconnection safety rules:
   * - If `openConnection()` itself fails (including auth cooldown or connect
   *   backoff), we NEVER immediately retry — doing so previously triggered an
   *   instant 0-second "repeated from memory" collision on the very first failure.
   * - If an existing reused connection drops during pre-flight (`getMailboxLock`
   *   or `NOOP`) BEFORE `fn` has run, we forget the stale socket and reconnect
   *   once safely (zero mutations could have occurred).
   * - If a connection drops AFTER `fn` started:
   *   - For read-only operations (or explicit `retryOnConnectionError: true`), we
   *     forget the broken socket, reconnect once, and retry `fn`.
   *   - For write operations (`readOnly === false`, unless explicitly opted in),
   *     we NEVER blindly re-run `fn` because its server outcome is unknown; we
   *     forget the broken socket and propagate a MailError with
   *     `mailboxMutated: 'unknown'` so the caller can reconcile state safely.
   */
  async withMailbox<T>(
    mailbox: string | undefined,
    readOnly: boolean,
    fn: (client: ImapConnection, path: string) => Promise<T>,
    options: OperationOptions = {}
  ): Promise<T> {
    const path = mailbox ?? this.config.imap.mailbox;
    const allowPostDispatchRetry =
      options.retryOnConnectionError ?? readOnly;

    const first = await this.runOnce(path, readOnly, fn, false, options.stage);
    if (first.ok) {
      return first.value;
    }

    const { error, phase } = first;
    // Never immediately retry a failure from openConnection() itself!
    if (phase === 'connect') {
      throw error;
    }

    if (!isConnectionError(error)) {
      throw error;
    }

    // Connection dropped on a reused socket: forget it before deciding on retry.
    this.forget();

    if (phase === 'preflight' || allowPostDispatchRetry) {
      const retry = await this.runOnce(path, readOnly, fn, true, options.stage);
      if (retry.ok) {
        return retry.value;
      }
      if (retry.phase === 'body' && !readOnly && isConnectionError(retry.error)) {
        this.forget();
        throw markMutationUnknown(retry.error, options.stage ?? 'write');
      }
      if (retry.phase !== 'connect' && isConnectionError(retry.error)) {
        this.forget();
      }
      throw retry.error;
    }

    // Non-idempotent write failed AFTER body started: do NOT blindly repeat!
    throw markMutationUnknown(error, options.stage ?? 'write');
  }

  private async runOnce<T>(
    path: string,
    readOnly: boolean,
    fn: (client: ImapConnection, path: string) => Promise<T>,
    isReconnect: boolean,
    stage?: string
  ): Promise<
    | { ok: true; value: T }
    | { ok: false; error: unknown; phase: 'connect' | 'preflight' | 'body' }
  > {
    let client: ImapConnection;
    try {
      client = await this.openConnection(isReconnect);
    } catch (error) {
      return { ok: false, error, phase: 'connect' };
    }

    let lock: { release(): void } | undefined;
    let enteredBody = false;
    try {
      lock = await client.getMailboxLock(path, { readOnly });
      // A NOOP before SEARCH: without it the server is free to keep reporting
      // the mailbox as it looked when the connection was opened, and mail that
      // arrived since then stays invisible.
      await withTimeout(client.noop(), 'NOOP');
      enteredBody = true;
      const value = await fn(client, path);
      this.touchIdleTimer();
      return { ok: true, value };
    } catch (error) {
      const wrapped =
        error instanceof ToolInputError || error instanceof MailError
          ? error
          : asMailError(error, {
              stage: enteredBody ? (stage ?? 'mailbox_command') : 'select_mailbox',
              mailboxMutated: enteredBody && !readOnly ? 'unknown' : false,
            });
      return {
        ok: false,
        error: wrapped,
        phase: enteredBody ? 'body' : 'preflight',
      };
    } finally {
      try {
        lock?.release();
      } catch {
        // Lock may already be gone on dropped sockets.
      }
    }
  }

  /** Runs `fn` without selecting a mailbox, for LIST/STATUS/CREATE style calls. */
  async withConnection<T>(
    fn: (client: ImapConnection) => Promise<T>,
    options: OperationOptions = {}
  ): Promise<T> {
    const allowRetry = options.retryOnConnectionError ?? true;

    let client: ImapConnection;
    try {
      client = await this.openConnection(false);
    } catch (error) {
      throw error instanceof ToolInputError
        ? error
        : asMailError(error, { stage: 'connect', mailboxMutated: false });
    }

    try {
      const value = await fn(client);
      this.touchIdleTimer();
      return value;
    } catch (error) {
      if (error instanceof ToolInputError) throw error;
      const wrapped = asMailError(error, {
        stage: options.stage ?? 'connection_command',
        mailboxMutated: allowRetry ? false : 'unknown',
      });
      if (!isConnectionError(wrapped)) throw wrapped;

      this.forget();
      if (!allowRetry) {
        throw markMutationUnknown(wrapped, options.stage ?? 'connection_write');
      }

      const retryClient = await this.openConnection(true);
      try {
        const value = await fn(retryClient);
        this.touchIdleTimer();
        return value;
      } catch (retryError) {
        if (retryError instanceof ToolInputError) throw retryError;
        const wrappedRetry = asMailError(retryError, {
          stage: options.stage ?? 'connection_command',
          mailboxMutated: false,
        });
        if (isConnectionError(wrappedRetry)) {
          this.forget();
        }
        throw wrappedRetry;
      }
    }
  }

  /** Drops the current connection without touching auth cooldown or backoff memory. */
  forget(): void {
    this.clearIdleTimer();
    try {
      this.connection?.close();
    } catch {
      // Already gone; nothing to clean up.
    }
    this.connection = undefined;
  }

  /** Hook called after writes (kept for callers referencing optional cache invalidation). */
  invalidateMailboxCache(): void {
    // No mailbox listing cache is currently held across calls; hook retained for compatibility.
  }

  async listMailboxes(): Promise<MailboxListing> {
    return this.withConnection(
      async (client) => {
        const statusQuery = { messages: true, unseen: true, uidNext: true };
        const listStatus = client.capabilities.has('LIST-STATUS');
        const listed = await withTimeout(
          client.list(listStatus ? { statusQuery } : undefined),
          'LIST'
        );
        const entries = listed.slice(0, MAX_MAILBOXES);
        let statusOmitted = 0;
        if (!listStatus) {
          const deadline = Date.now() + STATUS_BUDGET_MS;
          let queried = 0;
          for (const entry of entries) {
            if (
              entry.flags.has('\\Noselect') ||
              entry.flags.has('\\NonExistent')
            )
              continue;
            if (queried >= MAX_STATUS_QUERIES || Date.now() >= deadline) {
              statusOmitted += 1;
              continue;
            }
            queried += 1;
            try {
              entry.status = await withTimeout(
                client.status(entry.path, statusQuery),
                'STATUS'
              );
            } catch (error) {
              if (isConnectionError(error)) throw error;
              statusOmitted += 1;
            }
          }
        }
        return {
          mailboxes: entries.map((entry) => ({
            path: entry.path,
            name: entry.name,
            delimiter: entry.delimiter,
            specialUse: entry.specialUse,
            subscribed: entry.subscribed,
            selectable: !entry.flags.has('\\Noselect'),
            messages: entry.status?.messages,
            unseen: entry.status?.unseen,
            uidNext: entry.status?.uidNext,
          })),
          total: listed.length,
          statusOmitted,
        };
      },
      { retryOnConnectionError: true, stage: 'list_mailboxes' }
    );
  }

  keywordSupported(permanentFlags: Set<string>): boolean {
    const keyword = this.config.imap.seenKeyword;
    if (keyword === '') return false;
    return permanentFlags.has('\\*') || permanentFlags.has(keyword);
  }

  get seenKeyword(): string {
    return this.config.imap.seenKeyword;
  }

  get defaultMailbox(): string {
    return this.config.imap.mailbox;
  }

  get maxMessages(): number {
    return this.config.imap.maxMessages;
  }

  get user(): string | undefined {
    return this.config.imap.user;
  }

  async threadHeaders(
    mailbox: string | undefined,
    uid: number
  ): Promise<{ messageId: string | undefined; references: string[] }> {
    return this.withMailbox(
      mailbox,
      true,
      async (connection) => {
        for await (const message of connection.fetch(
          [uid],
          { uid: true, envelope: true, headers: ['references', 'in-reply-to'] },
          { uid: true }
        )) {
          const raw = message.headers?.toString('utf-8') ?? '';
          const ids = (raw.match(/<[^\s<>]{1,255}>/g) ?? []).filter(
            isMessageId
          );
          const envelopeId = message.envelope?.messageId;
          const messageId =
            envelopeId !== undefined && isMessageId(envelopeId)
              ? envelopeId
              : undefined;
          const chain = [
            ...ids,
            ...(messageId === undefined ? [] : [messageId]),
          ];
          return {
            messageId,
            references: [...new Set(chain)].slice(-20),
          };
        }
        throw new ToolInputError(
          `imap-mcp: no message with UID ${uid} in this mailbox.`
        );
      },
      { stage: 'fetch_thread_headers' }
    );
  }

  async search(client: ImapConnection, query: SearchObject): Promise<number[]> {
    const found = await withTimeout(
      client.search(query, { uid: true }),
      'SEARCH'
    );
    return found === false ? [] : found;
  }

  /** Envelope-level fetch, newest UID first. */
  async fetchSummaries(
    client: ImapConnection,
    uids: number[]
  ): Promise<FetchMessageObject[]> {
    if (uids.length === 0) return [];
    const messages: FetchMessageObject[] = [];
    for await (const message of client.fetch(
      uids,
      {
        uid: true,
        envelope: true,
        flags: true,
        size: true,
        internalDate: true,
        bodyStructure: true,
      },
      { uid: true }
    )) {
      messages.push(message);
    }
    return messages.toSorted((a, b) => b.uid - a.uid);
  }

  async tagSeen(client: ImapConnection, uids: number[]): Promise<void> {
    if (uids.length === 0 || this.config.imap.seenKeyword === '') return;
    await withTimeout(
      client.messageFlagsAdd(uids, [this.config.imap.seenKeyword], {
        uid: true,
      }),
      'STORE'
    );
  }

  async close(): Promise<void> {
    this.clearIdleTimer();
    const conn = this.connection;
    this.connection = undefined;
    if (conn === undefined) return;
    try {
      await withTimeout(conn.logout(), 'LOGOUT', 5_000);
    } catch {
      try {
        conn.close();
      } catch {
        // ignore
      }
    }
  }
}

/** Rejects a promise that outlives the command timeout. */
export async function withTimeout<T>(
  promise: Promise<T>,
  command: string,
  ms: number = COMMAND_TIMEOUT_MS
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new MailError(
                `IMAP ${command} timed out after ${ms / 1000} seconds`,
                'ETIMEDOUT',
                '',
                {
                  category: 'connectivity',
                  stage: command.toLowerCase(),
                  transient: true,
                  mailboxMutated: false,
                }
              )
            ),
          ms
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const CONNECTION_ERROR_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTCONN',
  'ECONNABORTED',
  'NoConnection',
]);

export function isConnectionError(error: unknown): boolean {
  if (error instanceof MailError) {
    if (error.details.category === 'backoff') return false;
    return (
      error.details.category === 'connectivity' ||
      (error.code !== undefined && CONNECTION_ERROR_CODES.has(error.code))
    );
  }
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CONNECTION_ERROR_CODES.has(code);
}

function markMutationUnknown(error: unknown, stage: string): MailError {
  const base = asMailError(error, { stage, mailboxMutated: 'unknown' });
  return new MailError(base.message, base.code, base.responseText, {
    ...base.details,
    stage: base.details.stage || stage,
    mailboxMutated: 'unknown',
    mutationState: 'unknown',
  });
}

/**
 * Normalises whatever imapflow threw into a {@link MailError}.
 *
 * Only the response text is carried over, never the whole error object: it
 * holds the command that was sent, and for a LOGIN that means the password.
 */
export function asMailError(
  error: unknown,
  overrides?: Partial<MailErrorDetails>
): MailError {
  if (error instanceof MailError) {
    if (overrides === undefined) return error;
    return new MailError(error.message, error.code, error.responseText, {
      ...error.details,
      ...overrides,
    });
  }
  if (error instanceof ToolInputError) throw error;
  const source = error as
    | {
        message?: unknown;
        code?: unknown;
        responseText?: unknown;
        response?: unknown;
        authenticationFailed?: unknown;
        errors?: unknown;
      }
    | null
    | undefined;

  let code = typeof source?.code === 'string' ? source.code : undefined;
  let message =
    typeof source?.message === 'string' && source.message.trim() !== ''
      ? source.message
      : String(error);

  // Node 22 dual-stack Happy Eyeballs throws AggregateError with empty top-level message
  if (
    Array.isArray(source?.errors) &&
    source.errors.length > 0 &&
    (message === '' || message === 'AggregateError')
  ) {
    const subMsgs = source.errors
      .map((e) => (e instanceof Error ? e.message : String(e)))
      .filter(Boolean);
    if (subMsgs.length > 0) {
      message = subMsgs.join('; ');
    }
    if (code === undefined) {
      const firstCode = (source.errors[0] as { code?: unknown } | undefined)
        ?.code;
      if (typeof firstCode === 'string') code = firstCode;
    }
  }

  if (source?.authenticationFailed === true && code === undefined) {
    code = 'AUTHENTICATIONFAILED';
  }

  const responseText =
    typeof source?.responseText === 'string'
      ? source.responseText
      : typeof source?.response === 'string'
        ? source.response
        : '';

  const inferred = classifyMailError({
    code,
    message,
    responseText,
    stage: overrides?.stage,
  });

  return new MailError(`IMAP error: ${message}`, code, responseText, {
    category: inferred.category,
    transient: inferred.transient,
    ...overrides,
  });
}
