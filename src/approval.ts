import { randomBytes } from 'node:crypto';
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
} from '@modelcontextprotocol/server';
import {
  confirmationPrompt,
  renderDetails,
  type ApprovalRequest,
  type Approver,
  type ConfirmationStore,
} from 'mcp-approval';

import { PersistentConfirmationStore } from './confirmation-store.js';
import { MailError } from './errors.js';

const CONFIRM_KEY = 'confirm';

export type ApprovalOutcomeKind =
  | 'approved_elicitation'
  | 'approved_token'
  | 'declined_explicit'
  | 'cancelled'
  | 'elicitation_timeout'
  | 'elicitation_unsupported'
  | 'transport_error'
  | 'token_expired'
  | 'token_replayed'
  | 'token_invalid'
  | 'token_arguments_mismatch'
  | 'pending_elicitation'
  | 'pending_token';

export type ApprovalErrorCode =
  | 'APPROVAL_DECLINED'
  | 'APPROVAL_CANCELLED'
  | 'ELICITATION_TIMEOUT'
  | 'APPROVAL_TRANSPORT_ERROR'
  | 'CONFIRM_TOKEN_EXPIRED'
  | 'CONFIRM_TOKEN_REPLAYED'
  | 'CONFIRM_TOKEN_INVALID'
  | 'CONFIRM_TOKEN_MISMATCH';

export interface ApprovalDiagnosticMetadata {
  outcome: ApprovalOutcomeKind;
  mode: 'elicitation' | 'two_step_token';
  elicitation_configured: boolean;
  client_elicitation_supported: boolean;
  reason_code?: ApprovalErrorCode | undefined;
}

export type StructuredApprovalDecision =
  | {
      decision: 'approved';
      meta: ApprovalDiagnosticMetadata;
      consumedMetadata?: Record<string, unknown> | undefined;
    }
  | {
      decision: 'pending';
      result: CallToolResult | InputRequiredResult;
      meta: ApprovalDiagnosticMetadata;
      issuedToken?: string | undefined;
    }
  | {
      decision: 'declined';
      code: 'APPROVAL_DECLINED';
      reason: string;
      meta: ApprovalDiagnosticMetadata;
    }
  | {
      decision: 'cancelled';
      code: 'APPROVAL_CANCELLED';
      reason: string;
      meta: ApprovalDiagnosticMetadata;
    }
  | {
      decision: 'timeout';
      code: 'ELICITATION_TIMEOUT';
      reason: string;
      meta: ApprovalDiagnosticMetadata;
    }
  | {
      decision: 'transport_error';
      code: 'APPROVAL_TRANSPORT_ERROR';
      reason: string;
      meta: ApprovalDiagnosticMetadata;
    }
  | {
      decision: 'rejected';
      code:
        | 'CONFIRM_TOKEN_EXPIRED'
        | 'CONFIRM_TOKEN_REPLAYED'
        | 'CONFIRM_TOKEN_INVALID'
        | 'CONFIRM_TOKEN_MISMATCH';
      reason: string;
      meta: ApprovalDiagnosticMetadata;
    };

export interface StructuredApprover extends Approver {
  readonly elicitationEnabled: boolean;
  requestStructuredApproval(
    server: McpServer,
    ctx: Parameters<Approver['requestApproval']>[1],
    confirmations: ConfirmationStore,
    request: ApprovalRequest & {
      initialMetadata?: Record<string, unknown> | undefined;
    }
  ): Promise<StructuredApprovalDecision>;
}

const schemaFor = (title: string, hint: string) => ({
  type: 'object' as const,
  properties: {
    [CONFIRM_KEY]: { type: 'boolean' as const, title, description: hint },
  },
  required: [CONFIRM_KEY],
});

/**
 * Privacy-safe approval log line on stderr.
 * Never logs credentials, tokens, message subjects, senders, or bodies.
 */
export function logApprovalEvent(details: {
  tool: string;
  outcome: ApprovalOutcomeKind;
  mode: 'elicitation' | 'two_step_token';
  elicitationConfigured: boolean;
  clientSupportsElicitation: boolean;
  reasonCode?: string | undefined;
}): void {
  const parts = [
    `tool=${details.tool}`,
    `outcome=${details.outcome}`,
    `mode=${details.mode}`,
    `elicitation_configured=${details.elicitationConfigured}`,
    `client_elicitation=${details.clientSupportsElicitation}`,
    ...(details.reasonCode ? [`code=${details.reasonCode}`] : []),
  ];
  console.error(
    `imap-mcp approval ${new Date().toISOString()} ${parts.join(' ')}`
  );
}

/**
 * Checks whether the connected client declared elicitation capability either in
 * the 2026-07-28 per-request `_meta` envelope or during 2025-11-25 `initialize`.
 */
export function clientSupportsElicitation(
  server: McpServer,
  ctx: Parameters<Approver['requestApproval']>[1]
): boolean {
  const envelope = ctx.mcpReq.envelope as
    | Record<string, { elicitation?: unknown } | undefined>
    | undefined;
  const declared = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  if (declared?.elicitation !== undefined) {
    return true;
  }
  return server.server.getClientCapabilities()?.elicitation !== undefined;
}

type ParsedElicitationAnswer =
  | { kind: 'none' }
  | { kind: 'approved' }
  | { kind: 'declined_explicit'; detail: string }
  | { kind: 'cancelled' }
  | { kind: 'timeout' }
  | { kind: 'transport_error'; detail: string };

export function createStructuredApproval(options: {
  server: string;
  elicitation?: boolean | undefined;
  key?: Buffer | Uint8Array | undefined;
  ttlSeconds?: number | undefined;
}): StructuredApprover {
  const elicitationEnabled = options.elicitation ?? true;
  const ttlSeconds = options.ttlSeconds ?? 900;

  const codec = createRequestStateCodec<{ key: string; nonce: string }>({
    key: options.key ?? randomBytes(32),
    ttlSeconds,
    bind: (ctx) =>
      `${ctx.mcpReq.method}\0${ctx.http?.authInfo?.clientId ?? ''}`,
  });

  const spent = new Map<string, number>();
  const spend = (nonce: string): boolean => {
    const now = Date.now();
    for (const [seen, expiresAt] of spent) {
      if (expiresAt <= now) spent.delete(seen);
    }
    if (spent.has(nonce)) return false;
    spent.set(nonce, now + ttlSeconds * 1000);
    return true;
  };

  const mintedHere = async (
    state: string,
    ctx: Parameters<Approver['requestApproval']>[1],
    request: ApprovalRequest
  ): Promise<boolean> => {
    try {
      const payload = await codec.verify(state, ctx);
      if (payload.key !== request.resourceKey) return false;
      return typeof payload.nonce === 'string' && spend(payload.nonce);
    } catch {
      return false;
    }
  };

  const readAnswer = async (
    ctx: Parameters<Approver['requestApproval']>[1],
    request: ApprovalRequest
  ): Promise<ParsedElicitationAnswer> => {
    const responses = ctx.mcpReq.inputResponses as
      | Record<string, unknown>
      | undefined;
    if (!responses || !(CONFIRM_KEY in responses)) {
      return { kind: 'none' };
    }
    const state = ctx.mcpReq.requestState();
    if (
      typeof state !== 'string' ||
      !(await mintedHere(state, ctx, request))
    ) {
      // Unproven or replayed requestState must NEVER grant approval and
      // triggers a fresh prompt/challenge (matches mcp-approval invariant).
      return { kind: 'none' };
    }

    const rawEntry = responses[CONFIRM_KEY];
    if (rawEntry !== null && typeof rawEntry === 'object') {
      const candidate = rawEntry as Record<string, unknown>;
      // Detect explicit timeout / transport error payloads forwarded by hosts or gateways
      const errCode =
        typeof candidate.error === 'string'
          ? candidate.error
          : typeof candidate.code === 'string'
            ? candidate.code
            : undefined;
      if (
        candidate.timeout === true ||
        (errCode !== undefined && /timeout|timed_out/i.test(errCode))
      ) {
        return { kind: 'timeout' };
      }
      if (errCode !== undefined) {
        return {
          kind: 'transport_error',
          detail: `Elicitation transport returned error code "${errCode}".`,
        };
      }
    }

    const view = inputResponse(responses, CONFIRM_KEY);
    if (view.kind !== 'elicit') {
      return {
        kind: 'transport_error',
        detail:
          'Malformed or empty elicitation response received from the client/transport.',
      };
    }

    if (view.action === 'cancel') {
      return { kind: 'cancelled' };
    }
    if (view.action === 'decline') {
      return {
        kind: 'declined_explicit',
        detail: 'The user explicitly declined the confirmation dialog.',
      };
    }

    // view.action === 'accept'
    const content = view.content as Record<string, unknown> | undefined;
    if (!content || typeof content.confirm !== 'boolean') {
      return {
        kind: 'transport_error',
        detail:
          'Client returned action="accept" without a boolean confirm field.',
      };
    }
    if (content.confirm === true) {
      return { kind: 'approved' };
    }
    return {
      kind: 'declined_explicit',
      detail: 'The user left the confirmation checkbox unticked.',
    };
  };

  const ask = async (
    ctx: Parameters<Approver['requestApproval']>[1],
    request: ApprovalRequest
  ): Promise<InputRequiredResult> =>
    inputRequired({
      inputRequests: {
        [CONFIRM_KEY]: inputRequired.elicit({
          message:
            `${request.what}\n\n${request.consequence}` +
            renderDetails(request.details ?? []),
          requestedSchema: schemaFor(
            request.title ?? 'Proceed?',
            request.hint ?? 'Tick to allow this operation, leave it to cancel.'
          ),
        }),
      },
      requestState: await codec.mint(
        {
          key: request.resourceKey,
          nonce: randomBytes(16).toString('base64url'),
        },
        ctx
      ),
    });

  const requestStructuredApproval: StructuredApprover['requestStructuredApproval'] =
    async (server, ctx, confirmations, request) => {
      const toolName = request.toolName ?? 'unknown_tool';
      const clientCanElicit = clientSupportsElicitation(server, ctx);

      // 1. Check incoming elicitation reply (if any)
      const answer = await readAnswer(ctx, request);
      if (answer.kind === 'approved') {
        const meta: ApprovalDiagnosticMetadata = {
          outcome: 'approved_elicitation',
          mode: 'elicitation',
          elicitation_configured: elicitationEnabled,
          client_elicitation_supported: clientCanElicit,
        };
        logApprovalEvent({
          tool: toolName,
          outcome: meta.outcome,
          mode: meta.mode,
          elicitationConfigured: elicitationEnabled,
          clientSupportsElicitation: clientCanElicit,
        });
        return { decision: 'approved', meta };
      }
      if (answer.kind === 'declined_explicit') {
        const meta: ApprovalDiagnosticMetadata = {
          outcome: 'declined_explicit',
          mode: 'elicitation',
          elicitation_configured: elicitationEnabled,
          client_elicitation_supported: clientCanElicit,
          reason_code: 'APPROVAL_DECLINED',
        };
        logApprovalEvent({
          tool: toolName,
          outcome: meta.outcome,
          mode: meta.mode,
          elicitationConfigured: elicitationEnabled,
          clientSupportsElicitation: clientCanElicit,
          reasonCode: meta.reason_code,
        });
        return {
          decision: 'declined',
          code: 'APPROVAL_DECLINED',
          reason: answer.detail,
          meta,
        };
      }
      if (answer.kind === 'cancelled') {
        const meta: ApprovalDiagnosticMetadata = {
          outcome: 'cancelled',
          mode: 'elicitation',
          elicitation_configured: elicitationEnabled,
          client_elicitation_supported: clientCanElicit,
          reason_code: 'APPROVAL_CANCELLED',
        };
        logApprovalEvent({
          tool: toolName,
          outcome: meta.outcome,
          mode: meta.mode,
          elicitationConfigured: elicitationEnabled,
          clientSupportsElicitation: clientCanElicit,
          reasonCode: meta.reason_code,
        });
        return {
          decision: 'cancelled',
          code: 'APPROVAL_CANCELLED',
          reason:
            'The elicitation confirmation was cancelled or dismissed by the client/host before completion (this is not an explicit decline). ' +
            'If running in an automated ChatGPT/connector profile, configure ELICITATION=false on the Email UFSC service to use two-step confirm_token flow.',
          meta,
        };
      }
      if (answer.kind === 'timeout') {
        const meta: ApprovalDiagnosticMetadata = {
          outcome: 'elicitation_timeout',
          mode: 'elicitation',
          elicitation_configured: elicitationEnabled,
          client_elicitation_supported: clientCanElicit,
          reason_code: 'ELICITATION_TIMEOUT',
        };
        logApprovalEvent({
          tool: toolName,
          outcome: meta.outcome,
          mode: meta.mode,
          elicitationConfigured: elicitationEnabled,
          clientSupportsElicitation: clientCanElicit,
          reasonCode: meta.reason_code,
        });
        return {
          decision: 'timeout',
          code: 'ELICITATION_TIMEOUT',
          reason:
            'The elicitation confirmation timed out before a response was received (this is not an explicit decline). Nothing was changed.',
          meta,
        };
      }
      if (answer.kind === 'transport_error') {
        const meta: ApprovalDiagnosticMetadata = {
          outcome: 'transport_error',
          mode: 'elicitation',
          elicitation_configured: elicitationEnabled,
          client_elicitation_supported: clientCanElicit,
          reason_code: 'APPROVAL_TRANSPORT_ERROR',
        };
        logApprovalEvent({
          tool: toolName,
          outcome: meta.outcome,
          mode: meta.mode,
          elicitationConfigured: elicitationEnabled,
          clientSupportsElicitation: clientCanElicit,
          reasonCode: meta.reason_code,
        });
        return {
          decision: 'transport_error',
          code: 'APPROVAL_TRANSPORT_ERROR',
          reason: `${answer.detail} Nothing was changed.`,
          meta,
        };
      }

      // 2. If elicitation is enabled AND client supports it AND no confirm_token was supplied,
      // ask via native MCP elicitation.
      if (
        elicitationEnabled &&
        clientCanElicit &&
        request.token === undefined
      ) {
        const meta: ApprovalDiagnosticMetadata = {
          outcome: 'pending_elicitation',
          mode: 'elicitation',
          elicitation_configured: elicitationEnabled,
          client_elicitation_supported: clientCanElicit,
        };
        logApprovalEvent({
          tool: toolName,
          outcome: meta.outcome,
          mode: meta.mode,
          elicitationConfigured: elicitationEnabled,
          clientSupportsElicitation: clientCanElicit,
        });
        return {
          decision: 'pending',
          result: await ask(ctx, request),
          meta,
        };
      }

      // 3. Two-step token path (used when ELICITATION=false, when client lacks
      // elicitation capability, or when a caller explicitly presents a confirm_token
      // after reconnecting across sessions).
      if (request.token !== undefined) {
        if (confirmations instanceof PersistentConfirmationStore) {
          const consumed = confirmations.consumeDetailed(
            request.resourceKey,
            request.token
          );
          if (consumed.status === 'consumed') {
            const meta: ApprovalDiagnosticMetadata = {
              outcome: 'approved_token',
              mode: 'two_step_token',
              elicitation_configured: elicitationEnabled,
              client_elicitation_supported: clientCanElicit,
            };
            logApprovalEvent({
              tool: toolName,
              outcome: meta.outcome,
              mode: meta.mode,
              elicitationConfigured: elicitationEnabled,
              clientSupportsElicitation: clientCanElicit,
            });
            return {
              decision: 'approved',
              meta,
              consumedMetadata: consumed.metadata,
            };
          }

          const codeMap: Record<
            Exclude<typeof consumed.status, 'consumed'>,
            {
              outcome: ApprovalOutcomeKind;
              code:
                | 'CONFIRM_TOKEN_EXPIRED'
                | 'CONFIRM_TOKEN_REPLAYED'
                | 'CONFIRM_TOKEN_MISMATCH'
                | 'CONFIRM_TOKEN_INVALID';
              reason: string;
            }
          > = {
            expired: {
              outcome: 'token_expired',
              code: 'CONFIRM_TOKEN_EXPIRED',
              reason:
                `The confirmation token is invalid, expired, or no longer usable (reason: token expired after ${confirmations.ttlMinutes} minutes). ` +
                `Call ${toolName} again without a token to get a new one.`,
            },
            replayed: {
              outcome: 'token_replayed',
              code: 'CONFIRM_TOKEN_REPLAYED',
              reason:
                'The confirmation token is invalid, expired, or was already used (single-use token replay rejected). ' +
                `Call ${toolName} again without a token to get a new one.`,
            },
            mismatch: {
              outcome: 'token_arguments_mismatch',
              code: 'CONFIRM_TOKEN_MISMATCH',
              reason:
                'The confirmation token is invalid, expired, or was issued for different arguments (the target UIDs, mailboxes, destinations, or flags changed after preparation). ' +
                `Call ${toolName} again without a token to get a new one.`,
            },
            invalid: {
              outcome: 'token_invalid',
              code: 'CONFIRM_TOKEN_INVALID',
              reason:
                'The confirmation token is invalid, expired, or was issued for different arguments. ' +
                `Call ${toolName} again without a token to get a new one.`,
            },
          };

          const mapped = codeMap[consumed.status];
          const meta: ApprovalDiagnosticMetadata = {
            outcome: mapped.outcome,
            mode: 'two_step_token',
            elicitation_configured: elicitationEnabled,
            client_elicitation_supported: clientCanElicit,
            reason_code: mapped.code,
          };
          logApprovalEvent({
            tool: toolName,
            outcome: meta.outcome,
            mode: meta.mode,
            elicitationConfigured: elicitationEnabled,
            clientSupportsElicitation: clientCanElicit,
            reasonCode: mapped.code,
          });
          return {
            decision: 'rejected',
            code: mapped.code,
            reason: mapped.reason,
            meta,
          };
        }

        // Fallback for non-persistent ConfirmationStore (e.g. custom test double)
        if (confirmations.consume(request.resourceKey, request.token)) {
          const meta: ApprovalDiagnosticMetadata = {
            outcome: 'approved_token',
            mode: 'two_step_token',
            elicitation_configured: elicitationEnabled,
            client_elicitation_supported: clientCanElicit,
          };
          logApprovalEvent({
            tool: toolName,
            outcome: meta.outcome,
            mode: meta.mode,
            elicitationConfigured: elicitationEnabled,
            clientSupportsElicitation: clientCanElicit,
          });
          return { decision: 'approved', meta };
        }

        const meta: ApprovalDiagnosticMetadata = {
          outcome: 'token_invalid',
          mode: 'two_step_token',
          elicitation_configured: elicitationEnabled,
          client_elicitation_supported: clientCanElicit,
          reason_code: 'CONFIRM_TOKEN_INVALID',
        };
        logApprovalEvent({
          tool: toolName,
          outcome: meta.outcome,
          mode: meta.mode,
          elicitationConfigured: elicitationEnabled,
          clientSupportsElicitation: clientCanElicit,
          reasonCode: meta.reason_code,
        });
        return {
          decision: 'rejected',
          code: 'CONFIRM_TOKEN_INVALID',
          reason:
            'The confirmation token is invalid, expired, or was issued for different arguments. ' +
            `Call ${toolName} again without a token to get a new one.`,
          meta,
        };
      }

      // 4. Issue a fresh two-step single-use confirmation token
      const issuedToken =
        confirmations instanceof PersistentConfirmationStore
          ? confirmations.issue(request.resourceKey, request.initialMetadata)
          : confirmations.issue(request.resourceKey);

      const note =
        request.fallbackNote ??
        (elicitationEnabled
          ? 'Note: this client cannot ask the user directly, so this check ' +
            'only proves the call was made twice with the same arguments. A ' +
            'human should read the lines above before you continue.'
          : `Note: ${options.server} was started with the approval dialog ` +
            'switched off (ELICITATION=false), so nobody was asked via a ' +
            'separate dialog. This check proves the call was prepared and ' +
            'confirmed with the exact same arguments and UIDs.');

      const outcome: ApprovalOutcomeKind =
        elicitationEnabled && !clientCanElicit
          ? 'elicitation_unsupported'
          : 'pending_token';
      const meta: ApprovalDiagnosticMetadata = {
        outcome,
        mode: 'two_step_token',
        elicitation_configured: elicitationEnabled,
        client_elicitation_supported: clientCanElicit,
      };
      logApprovalEvent({
        tool: toolName,
        outcome,
        mode: meta.mode,
        elicitationConfigured: elicitationEnabled,
        clientSupportsElicitation: clientCanElicit,
      });

      return {
        decision: 'pending',
        issuedToken,
        meta,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: `${confirmationPrompt({
                what: request.what,
                consequence: request.consequence,
                token: issuedToken,
                ttlMinutes: confirmations.ttlMinutes,
                ...(request.details === undefined
                  ? {}
                  : { details: request.details }),
                ...(request.toolName === undefined
                  ? {}
                  : { toolName: request.toolName }),
              })}\n\n${note}`,
            },
          ],
        },
      };
    };

  return {
    elicitationEnabled,
    requestStructuredApproval,
    async requestApproval(
      server,
      ctx,
      confirmations,
      request
    ): Promise<Awaited<ReturnType<Approver['requestApproval']>>> {
      const structured = await requestStructuredApproval(
        server,
        ctx,
        confirmations,
        request
      );
      if (structured.decision === 'approved') {
        return { decision: 'approved' };
      }
      if (structured.decision === 'pending') {
        return { decision: 'pending', result: structured.result };
      }
      if (structured.decision === 'declined') {
        return { decision: 'declined' };
      }
      return { decision: 'rejected', reason: structured.reason };
    },
  };
}

/**
 * Converts a non-approved, non-pending structured approval decision into a
 * structured MailError (`category: 'approval'`, `mailboxMutated: false`) so
 * callers and MCP clients always receive exact classification instead of a
 * generic INVALID_ARGUMENT or false "user declined" error.
 */
export function throwApprovalFailure(
  decision: Exclude<
    StructuredApprovalDecision,
    { decision: 'approved' } | { decision: 'pending' }
  >,
  nothingChangedPhrase: string
): never {
  if (decision.decision === 'declined') {
    throw new MailError(
      `imap-mcp: the user declined. ${nothingChangedPhrase}`,
      decision.code,
      '',
      {
        category: 'approval',
        code: decision.code,
        stage: 'approval',
        transient: false,
        mailboxMutated: false,
        mutationState: 'none',
        context: {
          approval_outcome: decision.meta.outcome,
          confirmation_mode: decision.meta.mode,
          elicitation_configured: decision.meta.elicitation_configured,
          client_elicitation_supported:
            decision.meta.client_elicitation_supported,
        },
      }
    );
  }

  if (decision.decision === 'cancelled') {
    throw new MailError(
      `imap-mcp: confirmation was cancelled by the client/host (not an explicit user decline). ${nothingChangedPhrase} ${decision.reason}`,
      decision.code,
      '',
      {
        category: 'approval',
        code: decision.code,
        stage: 'approval',
        transient: true,
        mailboxMutated: false,
        mutationState: 'none',
        context: {
          approval_outcome: decision.meta.outcome,
          confirmation_mode: decision.meta.mode,
          elicitation_configured: decision.meta.elicitation_configured,
          client_elicitation_supported:
            decision.meta.client_elicitation_supported,
        },
      }
    );
  }

  if (decision.decision === 'timeout') {
    throw new MailError(
      `imap-mcp: confirmation dialog timed out (not an explicit user decline). ${nothingChangedPhrase}`,
      decision.code,
      '',
      {
        category: 'approval',
        code: decision.code,
        stage: 'approval',
        transient: true,
        mailboxMutated: false,
        mutationState: 'none',
        context: {
          approval_outcome: decision.meta.outcome,
          confirmation_mode: decision.meta.mode,
          elicitation_configured: decision.meta.elicitation_configured,
          client_elicitation_supported:
            decision.meta.client_elicitation_supported,
        },
      }
    );
  }

  if (decision.decision === 'transport_error') {
    throw new MailError(
      `imap-mcp: confirmation transport/protocol error (not an explicit user decline): ${decision.reason}`,
      decision.code,
      '',
      {
        category: 'approval',
        code: decision.code,
        stage: 'approval',
        transient: true,
        mailboxMutated: false,
        mutationState: 'none',
        context: {
          approval_outcome: decision.meta.outcome,
          confirmation_mode: decision.meta.mode,
          elicitation_configured: decision.meta.elicitation_configured,
          client_elicitation_supported:
            decision.meta.client_elicitation_supported,
        },
      }
    );
  }

  // decision.decision === 'rejected' (token_expired / token_replayed / token_arguments_mismatch / token_invalid)
  throw new MailError(
    `imap-mcp: ${decision.reason}`,
    decision.code,
    '',
    {
      category: 'approval',
      code: decision.code,
      stage: 'approval_token',
      transient: decision.code === 'CONFIRM_TOKEN_EXPIRED',
      mailboxMutated: false,
      mutationState: 'none',
      context: {
        approval_outcome: decision.meta.outcome,
        confirmation_mode: decision.meta.mode,
        elicitation_configured: decision.meta.elicitation_configured,
        client_elicitation_supported:
          decision.meta.client_elicitation_supported,
      },
    }
  );
}

export function isStructuredApprover(
  approval: Approver
): approval is StructuredApprover {
  return typeof (approval as Partial<StructuredApprover>).requestStructuredApproval === 'function';
}
