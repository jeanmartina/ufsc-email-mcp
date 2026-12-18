/** Errors that come from the caller's arguments rather than from the server. */
export class ToolInputError extends Error {
  readonly category = 'invalid_argument' as const;

  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

export type MailErrorCategory =
  | 'approval'
  | 'connectivity'
  | 'dns'
  | 'tls'
  | 'authentication'
  | 'configuration'
  | 'backoff'
  | 'mailbox'
  | 'protocol'
  | 'unknown';

export type MailboxMutationState = 'none' | 'partial' | 'unknown' | 'complete';

export interface MailErrorDetails {
  category: MailErrorCategory;
  code: string | undefined;
  stage: string;
  transient: boolean;
  lastAttemptAt?: string | undefined;
  nextAttemptAt?: string | undefined;
  retryAfterMs?: number | undefined;
  mailboxMutated: boolean | 'unknown';
  mutationState?: MailboxMutationState | undefined;
  /** Additional non-sensitive structured diagnostic payload (e.g. partial batch reconciliation). */
  context?: Record<string, unknown> | undefined;
}

const CONNECTIVITY_CODES = new Set([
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

const DNS_TRANSIENT_CODES = new Set(['EAI_AGAIN']);
const DNS_PERMANENT_CODES = new Set([
  'ENOTFOUND',
  'EAI_NONAME',
  'EAI_FAIL',
  'EAI_NODATA',
]);

const TLS_CODE_PREFIXES = [
  'CERT_',
  'ERR_TLS_',
  'UNABLE_TO_VERIFY_',
  'DEPTH_ZERO_',
  'SELF_SIGNED_',
  'HOSTNAME_MISMATCH',
];

const AUTH_CODES = new Set([
  'AUTHENTICATIONFAILED',
  'AUTH_FAILED',
  'LOGIN_FAILED',
]);

const MAILBOX_CODES = new Set([
  'NONEXISTENT',
  'OVERQUOTA',
  'TRYCREATE',
  'ALREADYEXISTS',
  'UIDVALIDITY_CHANGED',
]);

export function classifyMailError(params: {
  code?: string | undefined;
  message?: string | undefined;
  responseText?: string | undefined;
  stage?: string | undefined;
}): { category: MailErrorCategory; transient: boolean } {
  const code = params.code;
  const msg = `${params.message ?? ''} ${params.responseText ?? ''}`;

  if (code !== undefined && AUTH_CODES.has(code)) {
    return { category: 'authentication', transient: false };
  }
  if (/AUTHENTICATIONFAILED|invalid credentials|authentication failed/i.test(msg)) {
    return { category: 'authentication', transient: false };
  }

  if (code !== undefined && DNS_TRANSIENT_CODES.has(code)) {
    return { category: 'dns', transient: true };
  }
  if (code !== undefined && DNS_PERMANENT_CODES.has(code)) {
    return { category: 'dns', transient: false };
  }

  if (
    code !== undefined &&
    TLS_CODE_PREFIXES.some((prefix) => code.startsWith(prefix))
  ) {
    return { category: 'tls', transient: false };
  }
  if (
    /certificate|self[- ]signed|unable to verify|tls|ssl|wrong version number/i.test(
      msg
    )
  ) {
    return { category: 'tls', transient: false };
  }

  if (code !== undefined && CONNECTIVITY_CODES.has(code)) {
    return { category: 'connectivity', transient: true };
  }
  if (
    /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|socket hang up|Connection not available|timed out/i.test(
      msg
    )
  ) {
    return { category: 'connectivity', transient: true };
  }

  if (code !== undefined && MAILBOX_CODES.has(code)) {
    return { category: 'mailbox', transient: false };
  }

  if (code === 'MISSING_CONFIG' || code === 'INVALID_CONFIG') {
    return { category: 'configuration', transient: false };
  }

  if (code === 'NO' || code === 'BAD') {
    return { category: 'protocol', transient: false };
  }

  return { category: 'unknown', transient: false };
}

/**
 * An IMAP failure, carrying whatever the server said plus structured
 * operational metadata so MCP clients never misclassify infrastructure or
 * connectivity failures as INVALID_ARGUMENT.
 *
 * `responseText` is upstream output and gets the same truncation treatment as
 * any other remote string before it reaches the model.
 */
export class MailError extends Error {
  readonly details: MailErrorDetails;

  constructor(
    message: string,
    readonly code: string | undefined = undefined,
    readonly responseText: string = '',
    details?: Partial<MailErrorDetails>
  ) {
    super(message);
    this.name = 'MailError';
    const inferred = classifyMailError({
      code,
      message,
      responseText,
      stage: details?.stage,
    });
    this.details = {
      category: details?.category ?? inferred.category,
      code: details?.code ?? code,
      stage: details?.stage ?? 'imap',
      transient: details?.transient ?? inferred.transient,
      lastAttemptAt: details?.lastAttemptAt,
      nextAttemptAt: details?.nextAttemptAt,
      retryAfterMs: details?.retryAfterMs,
      mailboxMutated: details?.mailboxMutated ?? false,
      mutationState:
        details?.mutationState ??
        (details?.mailboxMutated === 'unknown'
          ? 'unknown'
          : details?.mailboxMutated === true
            ? 'partial'
            : 'none'),
      context: details?.context,
    };
  }
}
