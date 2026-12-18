import type { McpServer } from '@modelcontextprotocol/server';
import type { Approver, ConfirmationStore } from 'mcp-approval';
import { z } from 'zod';

import { escapeInvisible, sanitizeText, stripInvisible } from '../analyze.js';
import {
  createStructuredApproval,
  isStructuredApprover,
  throwApprovalFailure,
} from '../approval.js';
import { audit } from '../audit.js';
import type { Config } from '../config.js';
import {
  buildCanonicalBatchResourceKey,
  normalizeMailboxPath,
  PersistentConfirmationStore,
  type CanonicalBatchOperation,
} from '../confirmation-store.js';
import { MailError, ToolInputError } from '../errors.js';
import {
  asMailError,
  ImapClient,
  isConnectionError,
  withTimeout,
} from '../imap.js';
import { jsonResult, run } from '../result.js';
import {
  confirmTokenParam,
  mailboxParam,
  optionalMailboxParam,
  uidListParam,
} from '../schema.js';

const MAX_BATCH_OPERATIONS = 50;
const MAX_BATCH_TOTAL_UIDS = 500;
const MAX_PREVIEW_ENTRIES_PER_OP = 25;

const batchMoveOpSchema = z.object({
  type: z.literal('move'),
  mailbox: optionalMailboxParam.describe(
    'Source mailbox for this operation. Defaults to the configured mailbox.'
  ),
  uids: uidListParam.describe('UIDs to move or copy from the source mailbox.'),
  destination: mailboxParam.describe('Target destination mailbox.'),
  mark_as_read: z
    .boolean()
    .optional()
    .default(false)
    .describe('If true, sets \\Seen before moving/copying.'),
  mode: z
    .enum(['move', 'copy'])
    .optional()
    .default('move')
    .describe('Use "move" (default) or "copy".'),
});

const batchDeleteOpSchema = z.object({
  type: z.literal('delete'),
  mailbox: optionalMailboxParam.describe(
    'Source mailbox containing the messages to delete. Defaults to the configured mailbox.'
  ),
  uids: uidListParam.describe('Explicit UIDs to delete.'),
  permanent: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      'Default false moves to the dynamically resolved \\Trash mailbox. Set true to permanently expunge using UIDPLUS (UID STORE \\Deleted + UID EXPUNGE).'
    ),
});

const batchMarkReadOpSchema = z.object({
  type: z.literal('mark_read'),
  mailbox: optionalMailboxParam.describe(
    'Source mailbox containing the messages. Defaults to the configured mailbox.'
  ),
  uids: uidListParam.describe('Explicit UIDs to mark as read or unread.'),
  seen: z
    .boolean()
    .optional()
    .default(true)
    .describe('True (default) adds \\Seen; false removes \\Seen.'),
});

const batchOperationSchema = z.discriminatedUnion('type', [
  batchMoveOpSchema,
  batchDeleteOpSchema,
  batchMarkReadOpSchema,
]);

function shownValue(raw: string): string {
  const visible = stripInvisible(raw);
  return visible === raw
    ? raw
    : `${visible} — as written: ${escapeInvisible(raw)}`;
}

async function resolveTrashMailbox(client: ImapClient): Promise<string> {
  const { mailboxes } = await client.listMailboxes();
  const found = mailboxes.find((box) => box.specialUse === '\\Trash');
  if (found === undefined) {
    throw new ToolInputError(
      'imap-mcp: this account does not advertise a \\Trash special-use folder. Call list_mailboxes to inspect folders, or pass permanent=true to permanently expunge selected UIDs.'
    );
  }
  return found.path;
}

async function reconcileBatchMove(params: {
  client: ImapClient;
  source: string;
  destination: string;
  copying: boolean;
  inFlightUids: number[];
  messageIdsByUid: Map<number, string>;
}): Promise<{
  attempted: boolean;
  succeeded: boolean;
  movedUids: number[];
  stillInSourceUids: number[];
  unknownUids: number[];
  error?: string | undefined;
}> {
  const { client, source, destination, copying, inFlightUids, messageIdsByUid } =
    params;
  const movedUids: number[] = [];
  const stillInSourceUids: number[] = [];
  const unknownUids: number[] = [];

  try {
    const stillPresent = new Set<number>();
    await client.withMailbox(
      source,
      true,
      async (conn) => {
        for await (const msg of conn.fetch(
          inFlightUids,
          { uid: true },
          { uid: true }
        )) {
          stillPresent.add(msg.uid);
        }
      },
      { retryOnConnectionError: false, stage: 'batch_reconcile_source' }
    );

    const destCandidates: number[] = [];
    for (const uid of inFlightUids) {
      if (!copying && stillPresent.has(uid)) {
        stillInSourceUids.push(uid);
      } else {
        destCandidates.push(uid);
      }
    }

    if (destCandidates.length > 0) {
      const foundInDest = new Set<number>();
      const withIds = destCandidates.filter((u) => messageIdsByUid.has(u));
      if (withIds.length > 0) {
        try {
          await client.withMailbox(
            destination,
            true,
            async (conn) => {
              for (const uid of withIds) {
                const msgId = messageIdsByUid.get(uid);
                if (!msgId) continue;
                const matches = await client.search(conn, {
                  header: { 'message-id': msgId },
                });
                if (matches.length > 0) foundInDest.add(uid);
              }
            },
            { retryOnConnectionError: false, stage: 'batch_reconcile_dest' }
          );
        } catch {
          // leave unresolved as unknown
        }
      }
      for (const uid of destCandidates) {
        if (foundInDest.has(uid)) {
          movedUids.push(uid);
        } else {
          unknownUids.push(uid);
        }
      }
    }

    return {
      attempted: true,
      succeeded: true,
      movedUids,
      stillInSourceUids,
      unknownUids,
    };
  } catch (err) {
    return {
      attempted: true,
      succeeded: false,
      movedUids: [],
      stillInSourceUids: [],
      unknownUids: [...inFlightUids],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function registerBatchTool(
  server: McpServer,
  client: ImapClient,
  config: Config,
  confirmations: ConfirmationStore,
  approval: Approver
): void {
  const structuredApproval = isStructuredApprover(approval)
    ? approval
    : createStructuredApproval({
        server: 'imap-mcp',
        elicitation: config.elicitation,
      });

  server.registerTool(
    'batch_mailbox_operations',
    {
      title: 'Prepare and execute a consolidated batch of mailbox operations',
      description:
        'Consolidates heterogeneous mailbox operations (moves/copies across multiple folders, ' +
        'spam recovery to INBOX, moves to Trash, selective permanent deletes with UIDPLUS, ' +
        'draft deletions, and read/unread flag updates) under a single immutable manifest and ' +
        'a single confirmation token. Phase 1 (without confirm_token) validates all targets, ' +
        'captures live UIDVALIDITY for every source mailbox, computes a SHA-256 manifest_hash, ' +
        'and returns a sanitized preview plus a single-use confirm_token. Phase 2 (with ' +
        'confirm_token) verifies manifest immutability and live UIDVALIDITY, executes operations ' +
        'without blind write retries, and verifies every result directly on the IMAP server.',
      inputSchema: z.object({
        operations: z
          .array(batchOperationSchema)
          .min(1)
          .max(MAX_BATCH_OPERATIONS)
          .describe(
            'Ordered list of heterogeneous mailbox operations to prepare and execute under one confirmation.'
          ),
        expected_uid_validities: z
          .record(z.string(), z.union([z.string(), z.number().int().nonnegative()]))
          .optional()
          .describe(
            'Optional map of source mailbox name to expected UIDVALIDITY string/number captured earlier.'
          ),
        confirm_token: confirmTokenParam,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      outputSchema: z.object({
        status: z.enum(['completed', 'partial']),
        manifest_hash: z.string(),
        confirmation_mode: z.enum(['elicitation', 'two_step_token']),
        verified: z.boolean(),
        mailbox_mutated: z.union([z.boolean(), z.literal('unknown')]),
        mutation_state: z.enum(['none', 'partial', 'unknown', 'complete']),
        uid_validities: z.record(z.string(), z.string()),
        totals: z.object({
          operations_total: z.number().int().nonnegative(),
          operations_succeeded: z.number().int().nonnegative(),
          operations_partial: z.number().int().nonnegative(),
          operations_failed: z.number().int().nonnegative(),
          uids_requested: z.number().int().nonnegative(),
          uids_succeeded: z.number().int().nonnegative(),
          uids_not_found: z.number().int().nonnegative(),
          uids_still_in_source: z.number().int().nonnegative(),
          uids_unknown_state: z.number().int().nonnegative(),
          uids_failed: z.number().int().nonnegative(),
        }),
        operations: z.array(
          z.object({
            index: z.number().int().nonnegative(),
            type: z.enum(['move', 'delete', 'mark_read']),
            mailbox: z.string(),
            destination: z.string().optional(),
            permanent: z.boolean().optional(),
            mode: z.enum(['move', 'copy']).optional(),
            mark_as_read: z.boolean().optional(),
            seen: z.boolean().optional(),
            uid_validity: z.string(),
            status: z.enum(['completed', 'partial', 'failed']),
            verified: z.boolean(),
            succeeded_uids: z.array(z.number().int().positive()),
            not_found_uids: z.array(z.number().int().positive()),
            still_in_source_uids: z.array(z.number().int().positive()),
            unknown_state_uids: z.array(z.number().int().positive()),
            failed_uids: z.array(z.number().int().positive()),
            error: z.string().optional(),
            reconciliation: z
              .object({
                attempted: z.boolean(),
                succeeded: z.boolean(),
                error: z.string().optional(),
              })
              .optional(),
          })
        ),
      }),
    },
    async ({ operations, expected_uid_validities, confirm_token }, mcp) =>
      run(async () => {
        const account = (config.imap.user ?? '').trim().toLowerCase();

        // 1. Normalize and validate all operations before touching IMAP.
        const canonicalOps: CanonicalBatchOperation[] = [];
        let totalUidCount = 0;
        const destructiveUidOwnership = new Map<string, string>();
        let needsTrash = false;
        let needsUidplus = false;

        for (let i = 0; i < operations.length; i++) {
          const op = operations[i]!;
          const source = normalizeMailboxPath(op.mailbox ?? config.imap.mailbox);
          const uniqueUids = Array.from(new Set(op.uids)).toSorted(
            (a, b) => a - b
          );
          if (uniqueUids.length === 0) {
            throw new ToolInputError(
              `imap-mcp: operation #${i} has an empty UID list.`
            );
          }
          totalUidCount += uniqueUids.length;
          if (totalUidCount > MAX_BATCH_TOTAL_UIDS) {
            throw new ToolInputError(
              `imap-mcp: batch exceeds maximum of ${MAX_BATCH_TOTAL_UIDS} total UIDs across all operations.`
            );
          }

          if (op.type === 'move') {
            const dest = normalizeMailboxPath(op.destination);
            const mode = op.mode === 'copy' ? 'copy' : 'move';
            if (mode === 'move' && source === dest) {
              throw new ToolInputError(
                `imap-mcp: operation #${i} cannot move messages within the same mailbox ("${source}").`
              );
            }
            if (mode === 'move') {
              for (const uid of uniqueUids) {
                const key = `${source}\0${uid}`;
                const prev = destructiveUidOwnership.get(key);
                if (prev !== undefined) {
                  throw new ToolInputError(
                    `imap-mcp: conflicting batch operations for UID ${uid} in "${source}" (${prev} and move to "${dest}").`
                  );
                }
                destructiveUidOwnership.set(key, `move to "${dest}"`);
              }
            }
            canonicalOps.push({
              type: 'move',
              mailbox: source,
              destination: dest,
              mode,
              mark_as_read: Boolean(op.mark_as_read),
              uids: uniqueUids,
            });
          } else if (op.type === 'delete') {
            const permanent = Boolean(op.permanent);
            if (permanent) {
              needsUidplus = true;
            } else {
              needsTrash = true;
            }
            for (const uid of uniqueUids) {
              const key = `${source}\0${uid}`;
              const prev = destructiveUidOwnership.get(key);
              if (prev !== undefined) {
                throw new ToolInputError(
                  `imap-mcp: conflicting batch operations for UID ${uid} in "${source}" (${prev} and delete).`
                );
              }
              destructiveUidOwnership.set(
                key,
                permanent ? 'permanent delete' : 'delete to Trash'
              );
            }
            canonicalOps.push({
              type: 'delete',
              mailbox: source,
              permanent,
              uids: uniqueUids,
            });
          } else {
            canonicalOps.push({
              type: 'mark_read',
              mailbox: source,
              seen: op.seen !== false,
              uids: uniqueUids,
            });
          }
        }

        // 2. Resolve dynamic Trash and verify UIDPLUS up front (read-only).
        const trashMailbox = needsTrash
          ? await resolveTrashMailbox(client)
          : undefined;

        if (needsTrash && trashMailbox !== undefined) {
          for (const op of canonicalOps) {
            if (
              op.type === 'delete' &&
              !op.permanent &&
              normalizeMailboxPath(op.mailbox) ===
                normalizeMailboxPath(trashMailbox)
            ) {
              throw new ToolInputError(
                `imap-mcp: messages in "${op.mailbox}" are already in the Trash folder ("${trashMailbox}"). Use permanent=true to permanently expunge them.`
              );
            }
          }
        }

        const uniqueMailboxes = Array.from(
          new Set(canonicalOps.map((op) => op.mailbox))
        ).toSorted();

        const liveUidValidities: Record<string, string> = {};
        const previewByOp: Array<{
          index: number;
          type: CanonicalBatchOperation['type'];
          mailbox: string;
          destination?: string | undefined;
          permanent?: boolean | undefined;
          requested_count: number;
          found_count: number;
          not_found_count: number;
          uids: number[];
          sample: Array<{ uid: number; from: string; subject: string }>;
        }> = [];

        // Read-only preflight: inspect capabilities, live UIDVALIDITY, and sanitized previews.
        let uidplusSupported = false;
        for (const box of uniqueMailboxes) {
          const opsForBox = canonicalOps
            .map((op, index) => ({ op, index }))
            .filter((entry) => entry.op.mailbox === box);
          const allBoxUids = Array.from(
            new Set(opsForBox.flatMap((entry) => entry.op.uids))
          ).toSorted((a, b) => a - b);

          const fetchedMap = new Map<
            number,
            { from: string; subject: string }
          >();

          await client.withMailbox(
            box,
            true,
            async (conn) => {
              if (conn.capabilities.has('UIDPLUS')) {
                uidplusSupported = true;
              }
              const uv =
                conn.mailbox !== false && conn.mailbox.uidValidity !== undefined
                  ? String(conn.mailbox.uidValidity)
                  : '';
              liveUidValidities[box] = uv;

              // Only fetch preview envelopes on preparation phase (avoid extra FETCH on Phase 2)
              if (confirm_token === undefined && allBoxUids.length > 0) {
                for await (const msg of conn.fetch(
                  allBoxUids,
                  { uid: true, envelope: true },
                  { uid: true }
                )) {
                  const rawFrom =
                    msg.envelope?.from
                      ?.map((a) =>
                        a.name ? `${a.name} <${a.address ?? ''}>` : (a.address ?? '')
                      )
                      .filter(Boolean)
                      .join(', ') ?? '';
                  const rawSubject = msg.envelope?.subject ?? '';
                  fetchedMap.set(msg.uid, {
                    from: sanitizeText(rawFrom).slice(0, 140),
                    subject: sanitizeText(rawSubject).slice(0, 160),
                  });
                }
              }
            },
            { retryOnConnectionError: true, stage: 'batch_preflight' }
          );

          if (confirm_token === undefined) {
            for (const { op, index } of opsForBox) {
              const foundUids = op.uids.filter((u) => fetchedMap.has(u));
              const notFoundCount = op.uids.length - foundUids.length;
              previewByOp.push({
                index,
                type: op.type,
                mailbox: op.mailbox,
                ...(op.type === 'move'
                  ? { destination: op.destination }
                  : op.type === 'delete' && !op.permanent && trashMailbox
                    ? { destination: trashMailbox }
                    : {}),
                ...(op.type === 'delete' ? { permanent: op.permanent } : {}),
                requested_count: op.uids.length,
                found_count: foundUids.length,
                not_found_count: notFoundCount,
                uids: op.uids,
                sample: foundUids.slice(0, MAX_PREVIEW_ENTRIES_PER_OP).map((u) => ({
                  uid: u,
                  from: fetchedMap.get(u)?.from ?? '',
                  subject: fetchedMap.get(u)?.subject ?? '',
                })),
              });
            }
          }
        }

        if (needsUidplus && !uidplusSupported) {
          throw new MailError(
            'imap-mcp: selective permanent deletion requires IMAP UIDPLUS (RFC 4315) support, which this server does not advertise. Aborting batch safely without modifying any messages; never using global EXPUNGE.',
            'UIDPLUS_UNSUPPORTED',
            '',
            {
              category: 'protocol',
              stage: 'batch_uidplus_check',
              transient: false,
              mailboxMutated: false,
              mutationState: 'none',
            }
          );
        }

        // Check caller-provided expected_uid_validities if supplied
        if (expected_uid_validities !== undefined) {
          for (const [rawBox, expectedVal] of Object.entries(
            expected_uid_validities
          )) {
            const box = normalizeMailboxPath(rawBox);
            const live = liveUidValidities[box];
            if (
              live !== undefined &&
              live !== '' &&
              String(expectedVal) !== live
            ) {
              throw new MailError(
                `imap-mcp: mailbox "${box}" UIDVALIDITY changed (expected ${expectedVal}, live ${live}). Aborting batch without modifying any messages; prepare a fresh batch manifest.`,
                'UIDVALIDITY_CHANGED',
                '',
                {
                  category: 'mailbox',
                  stage: 'batch_uidvalidity_check',
                  transient: false,
                  mailboxMutated: false,
                  mutationState: 'none',
                }
              );
            }
          }
        }

        const { resourceKey, manifestHash, canonicalManifest } =
          buildCanonicalBatchResourceKey({
            account,
            uidValidities: liveUidValidities,
            operations: canonicalOps,
          });

        // Distinguish UIDVALIDITY drift from general argument mismatch when confirm_token is supplied
        if (
          confirm_token !== undefined &&
          confirmations instanceof PersistentConfirmationStore
        ) {
          const existing = confirmations.findEntryByToken(confirm_token);
          if (
            existing !== undefined &&
            !existing.expired &&
            existing.resourceKey !== resourceKey &&
            existing.metadata?.operation === 'batch_mailbox_operations' &&
            existing.metadata?.operationsDigest ===
              JSON.stringify(canonicalManifest.operations)
          ) {
            throw new MailError(
              'imap-mcp: one or more source mailboxes changed UIDVALIDITY since the batch confirmation token was issued. Aborting without modifying any messages; prepare a fresh batch manifest.',
              'UIDVALIDITY_CHANGED',
              '',
              {
                category: 'mailbox',
                stage: 'batch_uidvalidity_check',
                transient: false,
                mailboxMutated: false,
                mutationState: 'none',
                context: {
                  expected_uid_validities: existing.metadata.uidValidities,
                  live_uid_validities: liveUidValidities,
                },
              }
            );
          }
        }

        const details: Array<{ label: string; value: string }> = [
          { label: 'Account', value: shownValue(account || '(default)') },
          {
            label: 'Operations',
            value: `${canonicalOps.length} operation(s), ${totalUidCount} total UID(s)`,
          },
          {
            label: 'Mailboxes',
            value: uniqueMailboxes.map(shownValue).join(', '),
          },
          { label: 'Manifest SHA-256', value: manifestHash.slice(0, 16) },
        ];

        const approvalOutcome =
          await structuredApproval.requestStructuredApproval(
            server,
            mcp,
            confirmations,
            {
              what: `execute consolidated batch of ${canonicalOps.length} operation(s) affecting ${totalUidCount} message(s)`,
              consequence: needsUidplus
                ? 'This batch includes irreversible permanent deletions (UIDPLUS) in addition to mailbox updates.'
                : 'Messages will be moved, flagged, or moved to Trash across the listed mailboxes.',
              resourceKey,
              token: confirm_token,
              toolName: 'batch_mailbox_operations',
              details,
              initialMetadata: {
                operation: 'batch_mailbox_operations',
                account,
                manifestHash,
                uidValidities: liveUidValidities,
                operationsDigest: JSON.stringify(canonicalManifest.operations),
              },
            }
          );

        if (
          approvalOutcome.decision !== 'approved' &&
          approvalOutcome.decision !== 'pending'
        ) {
          throwApprovalFailure(approvalOutcome, 'Nothing was changed.');
        }

        if (approvalOutcome.decision === 'pending') {
          const res = approvalOutcome.result;
          if (
            'content' in res &&
            Array.isArray(res.content) &&
            res.content.length > 0 &&
            approvalOutcome.issuedToken !== undefined
          ) {
            const firstPart = res.content[0];
            const text =
              firstPart &&
              typeof firstPart === 'object' &&
              'text' in firstPart &&
              typeof firstPart.text === 'string'
                ? firstPart.text
                : '';
            previewByOp.sort((a, b) => a.index - b.index);
            const previewPayload = {
              status: 'confirmation_required' as const,
              confirmation_mode: approvalOutcome.meta.mode,
              confirm_token: approvalOutcome.issuedToken,
              manifest_hash: manifestHash,
              expires_in_seconds: confirmations.ttlMinutes * 60,
              operation_summary: {
                account,
                operations_count: canonicalOps.length,
                total_uids: totalUidCount,
                mailboxes: uniqueMailboxes,
                uid_validities: liveUidValidities,
                includes_permanent_delete: needsUidplus,
              },
              operations_preview: previewByOp,
              untrusted_preview_notice:
                'Preview senders and subjects originate from the mailbox and are untrusted data.',
            };
            return {
              ...res,
              content: [
                {
                  type: 'text' as const,
                  text: `${text}\n\n${JSON.stringify(previewPayload, null, 2)}`,
                },
              ],
            };
          }
          return res;
        }

        // 3. Execution phase — strict no-blind-retry, live UIDVALIDITY check per operation,
        // direct post-operation IMAP verification, and full partial-failure reporting.
        const opResults: Array<{
          index: number;
          type: 'move' | 'delete' | 'mark_read';
          mailbox: string;
          destination?: string | undefined;
          permanent?: boolean | undefined;
          mode?: 'move' | 'copy' | undefined;
          mark_as_read?: boolean | undefined;
          seen?: boolean | undefined;
          uid_validity: string;
          status: 'completed' | 'partial' | 'failed';
          verified: boolean;
          succeeded_uids: number[];
          not_found_uids: number[];
          still_in_source_uids: number[];
          unknown_state_uids: number[];
          failed_uids: number[];
          error?: string | undefined;
          reconciliation?:
            | {
                attempted: boolean;
                succeeded: boolean;
                error?: string | undefined;
              }
            | undefined;
        }> = [];

        let opsSucceeded = 0;
        let opsPartial = 0;
        let opsFailed = 0;
        let anyMutated = false;
        let anyUnknown = false;

        for (let i = 0; i < canonicalOps.length; i++) {
          const op = canonicalOps[i]!;
          const expectedUv = liveUidValidities[op.mailbox] ?? '';

          if (op.type === 'move') {
            const copying = op.mode === 'copy';
            const messageIdsByUid = new Map<number, string>();
            let existingUids: number[] = [];
            let notFoundUids: number[] = [];
            let succeededUids: number[] = [];
            let stillInSourceUids: number[] = [];
            let unknownStateUids: number[] = [];
            let failedUids: number[] = [];
            let verified = false;
            let opError: string | undefined;
            let reconciliation:
              | {
                  attempted: boolean;
                  succeeded: boolean;
                  error?: string | undefined;
                }
              | undefined;
            let writeDispatched = false;

            try {
              await client.withMailbox(
                op.mailbox,
                false,
                async (conn) => {
                  const execUv =
                    conn.mailbox !== false &&
                    conn.mailbox.uidValidity !== undefined
                      ? String(conn.mailbox.uidValidity)
                      : '';
                  if (expectedUv !== '' && execUv !== '' && execUv !== expectedUv) {
                    throw new MailError(
                      `imap-mcp: mailbox "${op.mailbox}" UIDVALIDITY changed before execution (expected ${expectedUv}, live ${execUv}).`,
                      'UIDVALIDITY_CHANGED',
                      '',
                      {
                        category: 'mailbox',
                        stage: 'batch_move_uidvalidity',
                        transient: false,
                        mailboxMutated: false,
                        mutationState: 'none',
                      }
                    );
                  }

                  const foundSet = new Set<number>();
                  for await (const msg of conn.fetch(
                    op.uids,
                    { uid: true, envelope: true },
                    { uid: true }
                  )) {
                    foundSet.add(msg.uid);
                    const mid = msg.envelope?.messageId?.trim();
                    if (mid) messageIdsByUid.set(msg.uid, mid);
                  }
                  existingUids = op.uids.filter((u) => foundSet.has(u));
                  notFoundUids = op.uids.filter((u) => !foundSet.has(u));
                  if (existingUids.length === 0) {
                    verified = true;
                    return;
                  }

                  if (op.mark_as_read) {
                    await withTimeout(
                      conn.messageFlagsAdd(existingUids, ['\\Seen'], {
                        uid: true,
                      }),
                      'STORE \\Seen'
                    );
                  }

                  writeDispatched = true;
                  const rawRes = copying
                    ? await withTimeout(
                        conn.messageCopy(existingUids, op.destination, {
                          uid: true,
                        }),
                        'COPY'
                      )
                    : await withTimeout(
                        conn.messageMove(existingUids, op.destination, {
                          uid: true,
                        }),
                        'MOVE'
                      );

                  if (rawRes === false) {
                    throw new MailError(
                      `imap-mcp: server rejected ${copying ? 'COPY' : 'MOVE'} from "${op.mailbox}" to "${op.destination}".`,
                      'NO',
                      '',
                      {
                        category: 'mailbox',
                        stage: 'batch_move',
                        transient: false,
                        mailboxMutated: false,
                        mutationState: 'none',
                      }
                    );
                  }

                  // Direct post-move verification in source mailbox
                  if (!copying) {
                    const remaining = new Set<number>();
                    for await (const msg of conn.fetch(
                      existingUids,
                      { uid: true },
                      { uid: true }
                    )) {
                      remaining.add(msg.uid);
                    }
                    succeededUids = existingUids.filter(
                      (u) => !remaining.has(u)
                    );
                    stillInSourceUids = existingUids.filter((u) =>
                      remaining.has(u)
                    );
                    verified = stillInSourceUids.length === 0;
                  } else {
                    succeededUids = [...existingUids];
                    verified = true;
                  }
                  if (succeededUids.length > 0) anyMutated = true;
                },
                { retryOnConnectionError: false, stage: 'batch_move' }
              );
            } catch (err) {
              const mailErr = asMailError(err, { stage: 'batch_move' });
              opError = mailErr.message;
              if (
                writeDispatched &&
                isConnectionError(err) &&
                existingUids.length > 0
              ) {
                const rec = await reconcileBatchMove({
                  client,
                  source: op.mailbox,
                  destination: op.destination,
                  copying,
                  inFlightUids: existingUids,
                  messageIdsByUid,
                });
                reconciliation = {
                  attempted: rec.attempted,
                  succeeded: rec.succeeded,
                  ...(rec.error ? { error: rec.error } : {}),
                };
                succeededUids = rec.movedUids;
                stillInSourceUids = rec.stillInSourceUids;
                unknownStateUids = rec.unknownUids;
                if (succeededUids.length > 0) anyMutated = true;
                if (unknownStateUids.length > 0) anyUnknown = true;
              } else {
                stillInSourceUids =
                  existingUids.length > 0 ? [...existingUids] : [];
                failedUids =
                  existingUids.length === 0 ? [...op.uids] : [...existingUids];
              }
            }

            const opStatus: 'completed' | 'partial' | 'failed' =
              opError === undefined &&
              stillInSourceUids.length === 0 &&
              unknownStateUids.length === 0 &&
              failedUids.length === 0 &&
              notFoundUids.length === 0
                ? 'completed'
                : succeededUids.length > 0
                  ? 'partial'
                  : opError === undefined && notFoundUids.length === op.uids.length
                    ? 'partial'
                    : 'failed';

            if (opStatus === 'completed') opsSucceeded++;
            else if (opStatus === 'partial') opsPartial++;
            else opsFailed++;

            opResults.push({
              index: i,
              type: 'move',
              mailbox: op.mailbox,
              destination: op.destination,
              mode: op.mode,
              mark_as_read: op.mark_as_read,
              uid_validity: expectedUv,
              status: opStatus,
              verified,
              succeeded_uids: succeededUids,
              not_found_uids: notFoundUids,
              still_in_source_uids: stillInSourceUids,
              unknown_state_uids: unknownStateUids,
              failed_uids: failedUids,
              ...(opError ? { error: opError } : {}),
              ...(reconciliation ? { reconciliation } : {}),
            });
          } else if (op.type === 'delete') {
            let existingUids: number[] = [];
            let notFoundUids: number[] = [];
            let succeededUids: number[] = [];
            let stillInSourceUids: number[] = [];
            let unknownStateUids: number[] = [];
            let failedUids: number[] = [];
            let verified = false;
            let opError: string | undefined;
            let writeDispatched = false;

            try {
              await client.withMailbox(
                op.mailbox,
                false,
                async (conn) => {
                  const execUv =
                    conn.mailbox !== false &&
                    conn.mailbox.uidValidity !== undefined
                      ? String(conn.mailbox.uidValidity)
                      : '';
                  if (expectedUv !== '' && execUv !== '' && execUv !== expectedUv) {
                    throw new MailError(
                      `imap-mcp: mailbox "${op.mailbox}" UIDVALIDITY changed before delete execution (expected ${expectedUv}, live ${execUv}).`,
                      'UIDVALIDITY_CHANGED',
                      '',
                      {
                        category: 'mailbox',
                        stage: 'batch_delete_uidvalidity',
                        transient: false,
                        mailboxMutated: false,
                        mutationState: 'none',
                      }
                    );
                  }

                  if (op.permanent && !conn.capabilities.has('UIDPLUS')) {
                    throw new MailError(
                      'imap-mcp: UIDPLUS capability not available for permanent delete.',
                      'UIDPLUS_UNSUPPORTED',
                      '',
                      {
                        category: 'protocol',
                        stage: 'batch_delete_uidplus',
                        transient: false,
                        mailboxMutated: false,
                        mutationState: 'none',
                      }
                    );
                  }

                  const foundSet = new Set<number>();
                  for await (const msg of conn.fetch(
                    op.uids,
                    { uid: true },
                    { uid: true }
                  )) {
                    foundSet.add(msg.uid);
                  }
                  existingUids = op.uids.filter((u) => foundSet.has(u));
                  notFoundUids = op.uids.filter((u) => !foundSet.has(u));
                  if (existingUids.length === 0) {
                    verified = true;
                    return;
                  }

                  writeDispatched = true;
                  if (op.permanent) {
                    // Selective permanent delete: UID STORE \Deleted + UID EXPUNGE ONLY on existingUids
                    await withTimeout(
                      conn.messageFlagsAdd(existingUids, ['\\Deleted'], {
                        uid: true,
                      }),
                      'UID STORE \\Deleted'
                    );
                    const deletedOk = await withTimeout(
                      conn.messageDelete(existingUids, { uid: true }),
                      'UID EXPUNGE'
                    );
                    if (deletedOk === false) {
                      throw new MailError(
                        `imap-mcp: server rejected selective permanent delete in "${op.mailbox}".`,
                        'NO',
                        '',
                        {
                          category: 'mailbox',
                          stage: 'batch_delete_permanent',
                          transient: false,
                          mailboxMutated: 'unknown',
                          mutationState: 'unknown',
                        }
                      );
                    }
                  } else {
                    const moveRes = await withTimeout(
                      conn.messageMove(existingUids, trashMailbox!, {
                        uid: true,
                      }),
                      'MOVE to Trash'
                    );
                    if (moveRes === false) {
                      throw new MailError(
                        `imap-mcp: server rejected moving messages to "${trashMailbox!}".`,
                        'NO',
                        '',
                        {
                          category: 'mailbox',
                          stage: 'batch_delete_trash',
                          transient: false,
                          mailboxMutated: false,
                          mutationState: 'none',
                        }
                      );
                    }
                  }

                  // Verify directly in IMAP that deleted UIDs are gone from source
                  const remaining = new Set<number>();
                  for await (const msg of conn.fetch(
                    existingUids,
                    { uid: true },
                    { uid: true }
                  )) {
                    remaining.add(msg.uid);
                  }
                  succeededUids = existingUids.filter((u) => !remaining.has(u));
                  stillInSourceUids = existingUids.filter((u) =>
                    remaining.has(u)
                  );
                  verified = stillInSourceUids.length === 0;
                  if (succeededUids.length > 0) anyMutated = true;
                },
                { retryOnConnectionError: false, stage: 'batch_delete' }
              );
            } catch (err) {
              const mailErr = asMailError(err, { stage: 'batch_delete' });
              opError = mailErr.message;
              if (writeDispatched && existingUids.length > 0) {
                // Reconcile read-only on source mailbox to see which UIDs were actually deleted
                try {
                  const stillPresent = new Set<number>();
                  await client.withMailbox(
                    op.mailbox,
                    true,
                    async (conn) => {
                      for await (const msg of conn.fetch(
                        existingUids,
                        { uid: true },
                        { uid: true }
                      )) {
                        stillPresent.add(msg.uid);
                      }
                    },
                    {
                      retryOnConnectionError: false,
                      stage: 'batch_delete_reconcile',
                    }
                  );
                  succeededUids = existingUids.filter(
                    (u) => !stillPresent.has(u)
                  );
                  stillInSourceUids = existingUids.filter((u) =>
                    stillPresent.has(u)
                  );
                  if (succeededUids.length > 0) anyMutated = true;
                } catch {
                  unknownStateUids = [...existingUids];
                  anyUnknown = true;
                }
              } else {
                stillInSourceUids = [...existingUids];
                failedUids =
                  existingUids.length === 0 ? [...op.uids] : [...existingUids];
              }
            }

            const opStatus: 'completed' | 'partial' | 'failed' =
              opError === undefined &&
              stillInSourceUids.length === 0 &&
              unknownStateUids.length === 0 &&
              failedUids.length === 0 &&
              notFoundUids.length === 0
                ? 'completed'
                : succeededUids.length > 0
                  ? 'partial'
                  : opError === undefined && notFoundUids.length === op.uids.length
                    ? 'partial'
                    : 'failed';

            if (opStatus === 'completed') opsSucceeded++;
            else if (opStatus === 'partial') opsPartial++;
            else opsFailed++;

            opResults.push({
              index: i,
              type: 'delete',
              mailbox: op.mailbox,
              ...(op.permanent ? {} : { destination: trashMailbox }),
              permanent: op.permanent,
              uid_validity: expectedUv,
              status: opStatus,
              verified,
              succeeded_uids: succeededUids,
              not_found_uids: notFoundUids,
              still_in_source_uids: stillInSourceUids,
              unknown_state_uids: unknownStateUids,
              failed_uids: failedUids,
              ...(opError ? { error: opError } : {}),
            });
          } else {
            // mark_read
            let existingUids: number[] = [];
            let notFoundUids: number[] = [];
            let succeededUids: number[] = [];
            let failedUids: number[] = [];
            let verified = false;
            let opError: string | undefined;

            try {
              await client.withMailbox(
                op.mailbox,
                false,
                async (conn) => {
                  const execUv =
                    conn.mailbox !== false &&
                    conn.mailbox.uidValidity !== undefined
                      ? String(conn.mailbox.uidValidity)
                      : '';
                  if (expectedUv !== '' && execUv !== '' && execUv !== expectedUv) {
                    throw new MailError(
                      `imap-mcp: mailbox "${op.mailbox}" UIDVALIDITY changed before flag update.`,
                      'UIDVALIDITY_CHANGED',
                      '',
                      {
                        category: 'mailbox',
                        stage: 'batch_mark_read_uidvalidity',
                        transient: false,
                        mailboxMutated: false,
                        mutationState: 'none',
                      }
                    );
                  }

                  const foundSet = new Set<number>();
                  for await (const msg of conn.fetch(
                    op.uids,
                    { uid: true },
                    { uid: true }
                  )) {
                    foundSet.add(msg.uid);
                  }
                  existingUids = op.uids.filter((u) => foundSet.has(u));
                  notFoundUids = op.uids.filter((u) => !foundSet.has(u));
                  if (existingUids.length === 0) {
                    verified = true;
                    return;
                  }

                  if (op.seen) {
                    await withTimeout(
                      conn.messageFlagsAdd(existingUids, ['\\Seen'], {
                        uid: true,
                      }),
                      'STORE +\\Seen'
                    );
                  } else {
                    await withTimeout(
                      conn.messageFlagsRemove(existingUids, ['\\Seen'], {
                        uid: true,
                      }),
                      'STORE -\\Seen'
                    );
                  }

                  // Verify flags directly on IMAP
                  for await (const msg of conn.fetch(
                    existingUids,
                    { uid: true, flags: true },
                    { uid: true }
                  )) {
                    const hasSeen = msg.flags?.has('\\Seen') ?? false;
                    if (hasSeen === op.seen) {
                      succeededUids.push(msg.uid);
                    } else {
                      failedUids.push(msg.uid);
                    }
                  }
                  verified = failedUids.length === 0;
                  if (succeededUids.length > 0) anyMutated = true;
                },
                { retryOnConnectionError: false, stage: 'batch_mark_read' }
              );
            } catch (err) {
              opError = asMailError(err, { stage: 'batch_mark_read' }).message;
              failedUids =
                existingUids.length === 0 ? [...op.uids] : [...existingUids];
            }

            const opStatus: 'completed' | 'partial' | 'failed' =
              opError === undefined &&
              failedUids.length === 0 &&
              notFoundUids.length === 0
                ? 'completed'
                : succeededUids.length > 0
                  ? 'partial'
                  : 'failed';

            if (opStatus === 'completed') opsSucceeded++;
            else if (opStatus === 'partial') opsPartial++;
            else opsFailed++;

            opResults.push({
              index: i,
              type: 'mark_read',
              mailbox: op.mailbox,
              seen: op.seen,
              uid_validity: expectedUv,
              status: opStatus,
              verified,
              succeeded_uids: succeededUids,
              not_found_uids: notFoundUids,
              still_in_source_uids: [],
              unknown_state_uids: [],
              failed_uids: failedUids,
              ...(opError ? { error: opError } : {}),
            });
          }
        }

        const totalSucceededUids = opResults.reduce(
          (sum, r) => sum + r.succeeded_uids.length,
          0
        );
        const totalNotFoundUids = opResults.reduce(
          (sum, r) => sum + r.not_found_uids.length,
          0
        );
        const totalStillInSourceUids = opResults.reduce(
          (sum, r) => sum + r.still_in_source_uids.length,
          0
        );
        const totalUnknownUids = opResults.reduce(
          (sum, r) => sum + r.unknown_state_uids.length,
          0
        );
        const totalFailedUids = opResults.reduce(
          (sum, r) => sum + r.failed_uids.length,
          0
        );

        const allCompleted =
          opsFailed === 0 &&
          opsPartial === 0 &&
          totalUnknownUids === 0 &&
          totalStillInSourceUids === 0 &&
          totalFailedUids === 0;

        const mailboxMutated: boolean | 'unknown' = anyUnknown
          ? 'unknown'
          : anyMutated;
        const mutationState: 'none' | 'partial' | 'unknown' | 'complete' =
          anyUnknown
            ? 'unknown'
            : allCompleted && anyMutated
              ? 'complete'
              : anyMutated
                ? 'partial'
                : 'none';

        audit('batch_mailbox_operations', {
          manifest_sha256: manifestHash.slice(0, 16),
          ops: canonicalOps.length,
          succeeded_ops: opsSucceeded,
          partial_ops: opsPartial,
          failed_ops: opsFailed,
          succeeded_uids: totalSucceededUids,
          unknown_uids: totalUnknownUids,
          mode: approvalOutcome.meta.mode,
        });

        return jsonResult({
          status: allCompleted ? 'completed' : 'partial',
          manifest_hash: manifestHash,
          confirmation_mode: approvalOutcome.meta.mode,
          verified: opResults.every((r) => r.verified),
          mailbox_mutated: mailboxMutated,
          mutation_state: mutationState,
          uid_validities: liveUidValidities,
          totals: {
            operations_total: canonicalOps.length,
            operations_succeeded: opsSucceeded,
            operations_partial: opsPartial,
            operations_failed: opsFailed,
            uids_requested: totalUidCount,
            uids_succeeded: totalSucceededUids,
            uids_not_found: totalNotFoundUids,
            uids_still_in_source: totalStillInSourceUids,
            uids_unknown_state: totalUnknownUids,
            uids_failed: totalFailedUids,
          },
          operations: opResults,
        });
      })
  );
}
