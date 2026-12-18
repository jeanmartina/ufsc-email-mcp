import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { confirmationPrompt } from 'mcp-approval';
import type { Approver, ConfirmationStore } from 'mcp-approval';
import {
  buildCanonicalDeleteResourceKey,
  buildCanonicalMoveResourceKey,
  PersistentConfirmationStore,
} from '../confirmation-store.js';
import {
  addressListParam,
  addressParam,
  confirmTokenParam,
  flagListParam,
  mailboxParam,
  optionalMailboxParam,
  uidListParam,
  uidParam,
} from '../schema.js';

import { escapeInvisible, sanitizeText, stripInvisible } from '../analyze.js';
import {
  createStructuredApproval,
  isStructuredApprover,
  throwApprovalFailure,
} from '../approval.js';
import { audit } from '../audit.js';
import { registerBatchTool } from './batch.js';
import type { Config } from '../config.js';
import { MailError, ToolInputError } from '../errors.js';
import {
  asMailError,
  ImapClient,
  isConnectionError,
  withTimeout,
  type ImapConnection,
} from '../imap.js';
import {
  buildDraftWithMeta,
  parseExistingDraft,
  type ThreadHeaders,
} from '../draft.js';
import {
  assertAggregateAttachmentLimits,
  draftAttachmentInputSchema,
  getDraftAttachmentLimits,
  resolveDraftAttachments,
  validateDraftAttachmentPayload,
  type ResolvedDraftAttachment,
} from '../draft-attachments.js';
import { errorResult, jsonResult, run } from '../result.js';

/**
 * A caller-chosen value as the person deciding should see it.
 *
 * mcp-approval already keeps these off the server's own sentence and onto their
 * own labelled line, which answers a name that reads like an instruction. It
 * cannot answer a name that reads like a *different name*: `Archive` and
 * `Archive<U+200B>` occupy the same space on a screen, so a dialog that renders
 * the second one verbatim asks about the folder the person recognises and then
 * acts on the one they do not. Here the invisible characters are removed from
 * what is shown and spelled out beside it, so the answer is to the question
 * that was actually asked.
 */
function shownValue(raw: string): string {
  const visible = stripInvisible(raw);
  return visible === raw
    ? raw
    : `${visible} — as written: ${escapeInvisible(raw)}`;
}


interface MoveMessageOutcome {
  uid: number;
  destination: string;
  dest_uid?: number | undefined;
  seen?: boolean | undefined;
  state?: 'moved' | 'copied' | 'still_in_source' | 'unknown' | 'not_found' | 'failed' | undefined;
  reconciled?: boolean | undefined;
  success: boolean;
  error?: string | undefined;
}

interface ReconciliationSummary {
  attempted: boolean;
  succeeded: boolean;
  reconciled_moved_uids: number[];
  reconciled_still_in_source_uids: number[];
  remaining_unknown_uids: number[];
  error?: string | undefined;
}

async function reconcileInterruptedTarget(params: {
  client: ImapClient;
  source: string;
  targetDest: string;
  copying: boolean;
  inFlightUids: number[];
  messageIdsByUid: Map<number, string>;
}): Promise<ReconciliationSummary> {
  const { client, source, targetDest, copying, inFlightUids, messageIdsByUid } = params;
  const reconciledMoved: number[] = [];
  const reconciledStillInSource: number[] = [];
  const remainingUnknown: number[] = [];

  try {
    // 1. Check which in-flight UIDs are still present in source (read-only).
    const stillInSource = new Set<number>();
    await client.withMailbox(
      source,
      true,
      async (conn) => {
        for await (const msg of conn.fetch(
          inFlightUids,
          { uid: true },
          { uid: true }
        )) {
          stillInSource.add(msg.uid);
        }
      },
      { retryOnConnectionError: false, stage: 'reconcile_source' }
    );

    const candidatesForDestCheck: number[] = [];
    for (const uid of inFlightUids) {
      if (!copying && stillInSource.has(uid)) {
        reconciledStillInSource.push(uid);
      } else {
        candidatesForDestCheck.push(uid);
      }
    }

    // 2. For UIDs missing from source (or all UIDs in copy mode), verify destination by Message-ID if known.
    if (candidatesForDestCheck.length > 0) {
      const uidsWithMsgId = candidatesForDestCheck.filter((uid) =>
        messageIdsByUid.has(uid)
      );
      const foundInDest = new Set<number>();

      if (uidsWithMsgId.length > 0) {
        try {
          await client.withMailbox(
            targetDest,
            true,
            async (conn) => {
              for (const uid of uidsWithMsgId) {
                const msgId = messageIdsByUid.get(uid);
                if (!msgId) continue;
                const matches = await client.search(conn, {
                  header: { 'message-id': msgId },
                });
                if (matches.length > 0) {
                  foundInDest.add(uid);
                }
              }
            },
            { retryOnConnectionError: false, stage: 'reconcile_destination' }
          );
        } catch {
          // If destination search fails, leave those UIDs as unknown.
        }
      }

      for (const uid of candidatesForDestCheck) {
        if (foundInDest.has(uid)) {
          reconciledMoved.push(uid);
        } else {
          remainingUnknown.push(uid);
        }
      }
    }

    return {
      attempted: true,
      succeeded: true,
      reconciled_moved_uids: reconciledMoved,
      reconciled_still_in_source_uids: reconciledStillInSource,
      remaining_unknown_uids: remainingUnknown,
    };
  } catch (reconcileErr) {
    const wrapped = asMailError(reconcileErr, { stage: 'reconcile' });
    return {
      attempted: true,
      succeeded: false,
      reconciled_moved_uids: [],
      reconciled_still_in_source_uids: [],
      remaining_unknown_uids: [...inFlightUids],
      error: wrapped.message,
    };
  }
}

export function registerWriteTools(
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

  registerBatchTool(server, client, config, confirmations, structuredApproval);

  server.registerTool(
    'set_message_flags',
    {
      title: 'Add or remove message flags',
      description:
        'Adds or removes IMAP flags and keywords on one or more messages: ' +
        '\\Seen to mark read or unread, \\Flagged to star, \\Answered, \\Draft, ' +
        'or any custom keyword the server accepts. Reversible, so no ' +
        'confirmation is required — which is why \\Deleted cannot be added ' +
        'here; use delete_messages, which asks first. Removing \\Deleted is ' +
        'allowed, since that undoes one. Removing the new-mail keyword makes ' +
        'those messages show up in list_new_messages again.',
      inputSchema: z.object({
        uids: uidListParam,
        mailbox: optionalMailboxParam,
        add: flagListParam.optional().describe('Flags or keywords to set.'),
        remove: flagListParam
          .optional()
          .describe('Flags or keywords to clear.'),
      }),
      annotations: {
        // A flag is a marker and comes back off, so this is not destructive.
        // freshrss-mcp answers the opposite for mark_articles and is right
        // to: FreshRSS keeps no record of what was unread, IMAP does.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      outputSchema: z.object({
        mailbox: z.string(),
        uids: z.array(z.number().int()),
        added: z.array(z.string()),
        removed: z.array(z.string()),
      }),
    },
    async ({ uids, mailbox, add, remove }) =>
      run(async () => {
        if (add === undefined && remove === undefined) {
          throw new ToolInputError(
            'imap-mcp: give at least one of "add" or "remove".'
          );
        }
        // \Deleted is not a flag like the others: it is half of a deletion.
        // This tool has no confirmation and is annotated destructiveHint:false
        // on the grounds that everything it does can be undone — true of \Seen
        // and \Flagged, not of a flag that the next client to close the folder,
        // or any server with autoexpunge, turns into a permanent removal. Left
        // open it is delete_messages without the dialog, reachable in one call
        // and present in the `essential` preset.
        if (add?.some((flag) => flag.toLowerCase() === '\\deleted')) {
          throw new ToolInputError(
            'imap-mcp: \\Deleted cannot be added here — it marks messages for ' +
              'permanent removal, which the next client to close the mailbox ' +
              'may carry out. Use delete_messages, which asks for confirmation. ' +
              'Moving them to a Trash folder with move_messages is usually what ' +
              'is meant instead.'
          );
        }
        return client.withMailbox(mailbox, false, async (connection) => {
          if (add !== undefined) {
            await withTimeout(
              connection.messageFlagsAdd(uids, add, { uid: true }),
              'STORE'
            );
          }
          if (remove !== undefined) {
            await withTimeout(
              connection.messageFlagsRemove(uids, remove, { uid: true }),
              'STORE'
            );
          }
          const source = mailbox ?? client.defaultMailbox;
          audit('set_flags', {
            mailbox: source,
            uids,
            added: add,
            removed: remove,
          });
          return jsonResult({
            mailbox: source,
            uids,
            added: add ?? [],
            removed: remove ?? [],
          });
        });
      })
  );

  server.registerTool(
    'mark_messages_read',
    {
      title: 'Mark messages as read or unread',
      description:
        'Marks one or more messages as read (\\Seen) or unread by UID in the given mailbox. ' +
        'Uses IMAP UID STORE (+FLAGS.SILENT or -FLAGS.SILENT), is idempotent, preserves all other flags, ' +
        'and reports per-message results including partial failures after verifying the final flags on the server.',
      inputSchema: z.object({
        uids: uidListParam,
        mailbox: optionalMailboxParam,
        seen: z
          .boolean()
          .optional()
          .default(true)
          .describe(
            'true (default) to mark messages as read (\\Seen), false to mark as unread.'
          ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      outputSchema: z.object({
        mailbox: z.string(),
        seen: z.boolean(),
        messages: z.array(
          z.object({
            uid: z.number().int(),
            success: z.boolean(),
            seen: z.boolean().optional(),
            flags: z.array(z.string()).optional(),
            error: z.string().optional(),
          })
        ),
        updated: z.array(z.number().int()),
        failed: z.array(z.number().int()),
      }),
    },
    async ({ uids, mailbox, seen = true }) =>
      run(async () => {
        const targetSeen = seen ?? true;
        return client.withMailbox(mailbox, false, async (connection) => {
          const source = mailbox ?? client.defaultMailbox;

          // 1. Fetch current messages and flags in the explicitly selected mailbox
          const existingMessages = new Map<number, Set<string>>();
          for await (const msg of connection.fetch(
            uids,
            { flags: true, uid: true },
            { uid: true }
          )) {
            existingMessages.set(msg.uid, new Set(msg.flags));
          }

          const messagesResult: Array<{
            uid: number;
            success: boolean;
            seen?: boolean | undefined;
            flags?: string[] | undefined;
            error?: string | undefined;
          }> = [];
          const updated: number[] = [];
          const failed: number[] = [];

          const existingUids: number[] = [];
          for (const uid of uids) {
            if (!existingMessages.has(uid)) {
              failed.push(uid);
              messagesResult.push({
                uid,
                success: false,
                error: `Message with UID ${uid} not found in mailbox ${source}`,
              });
            } else {
              existingUids.push(uid);
            }
          }

          // 2. Apply UID STORE +FLAGS.SILENT (\Seen) or -FLAGS.SILENT (\Seen)
          if (existingUids.length > 0) {
            if (targetSeen) {
              await withTimeout(
                connection.messageFlagsAdd(existingUids, ['\\Seen'], {
                  uid: true,
                  silent: true,
                }),
                'STORE'
              );
            } else {
              await withTimeout(
                connection.messageFlagsRemove(existingUids, ['\\Seen'], {
                  uid: true,
                  silent: true,
                }),
                'STORE'
              );
            }

            // 3. Verify final state of flags on the server
            const finalFlagsMap = new Map<number, Set<string>>();
            for await (const msg of connection.fetch(
              existingUids,
              { flags: true, uid: true },
              { uid: true }
            )) {
              finalFlagsMap.set(msg.uid, new Set(msg.flags));
            }

            for (const uid of existingUids) {
              const flags = finalFlagsMap.get(uid);
              if (!flags) {
                failed.push(uid);
                messagesResult.push({
                  uid,
                  success: false,
                  error: `Message with UID ${uid} disappeared from mailbox ${source}`,
                });
                continue;
              }

              const isSeen = flags.has('\\Seen');
              if (isSeen === targetSeen) {
                updated.push(uid);
                messagesResult.push({
                  uid,
                  success: true,
                  seen: isSeen,
                  flags: Array.from(flags),
                });
              } else {
                failed.push(uid);
                messagesResult.push({
                  uid,
                  success: false,
                  seen: isSeen,
                  flags: Array.from(flags),
                  error: `Flag \\Seen was not updated to ${targetSeen} on the server`,
                });
              }
            }
          }

          (
            client as unknown as { invalidateMailboxCache?: () => void }
          ).invalidateMailboxCache?.();

          audit('mark_messages_read', {
            mailbox: source,
            uids,
            updated,
            failed,
            seen: targetSeen,
          });

          return jsonResult({
            mailbox: source,
            seen: targetSeen,
            messages: messagesResult,
            updated,
            failed,
          });
        });
      })
  );

  server.registerTool(
    'move_messages',
    {
      title: 'Move or copy messages',
      description:
        'Moves messages to another mailbox, or copies them when mode is ' +
        '"copy". Both ask the user to confirm; where the client cannot show a ' +
        'prompt, they fall back to a two-call token — call once to receive it, ' +
        'then again with that token and the same UID list and destination. ' +
        'Supports optional "mark_as_read" to mark as read before moving, "moves" for batch operations, ' +
        'UIDVALIDITY validation, and safe post-interruption state reconciliation without blind retries.',
      inputSchema: z.object({
        uids: uidListParam.optional(),
        destination: mailboxParam
          .optional()
          .describe(
            'Mailbox the messages end up in, exactly as listed by list_mailboxes.'
          ),
        mailbox: optionalMailboxParam,
        mode: z
          .enum(['move', 'copy'])
          .optional()
          .describe(
            '"move" (default) removes the originals, "copy" keeps them.'
          ),
        mark_as_read: z
          .boolean()
          .optional()
          .describe(
            'When true, confirms messages exist in source, marks them as read (\\Seen), verifies the flag on the server, and only then moves them.'
          ),
        moves: z
          .array(
            z.object({
              uids: uidListParam,
              destination: mailboxParam.describe(
                'Destination mailbox for this batch.'
              ),
            })
          )
          .optional()
          .describe(
            'Batch moves to multiple destinations. Can be used instead of top-level uids/destination.'
          ),
        expected_uid_validity: z
          .union([z.string(), z.number().int().positive()])
          .optional()
          .describe(
            'Optional expected UIDVALIDITY of the source mailbox. If provided (or captured at confirmation time) and the mailbox UIDVALIDITY differs, execution aborts safely without moving any messages.'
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
        status: z
          .enum(['confirmation_required', 'completed', 'partial_failure'])
          .optional(),
        confirm_token: z.string().optional(),
        expires_in_seconds: z.number().int().optional(),
        operation_summary: z
          .object({
            mode: z.enum(['move', 'copy']),
            source: z.string(),
            message_count: z.number().int(),
            destinations: z.array(z.string()),
            source_uid_validity: z.string().optional(),
          })
          .optional(),
        action: z.enum(['moved', 'copied']).optional(),
        source: z.string().optional(),
        source_uid_validity: z.string().optional(),
        destination: z.string().optional(),
        destinations: z.array(z.string()).optional(),
        uids: z.array(z.number().int()).optional(),
        still_in_source_uids: z.array(z.number().int()).optional(),
        unknown_state_uids: z.array(z.number().int()).optional(),
        not_found_uids: z.array(z.number().int()).optional(),
        mark_as_read: z.boolean().optional(),
        messages: z
          .array(
            z.object({
              uid: z.number().int(),
              destination: z.string(),
              dest_uid: z.number().int().optional(),
              seen: z.boolean().optional(),
              state: z
                .enum([
                  'moved',
                  'copied',
                  'still_in_source',
                  'unknown',
                  'not_found',
                  'failed',
                ])
                .optional(),
              reconciled: z.boolean().optional(),
              success: z.boolean(),
              error: z.string().optional(),
            })
          )
          .optional(),
        failed: z
          .array(
            z.object({
              uid: z.number().int(),
              destination: z.string().optional(),
              reason: z.string(),
            })
          )
          .optional(),
      }),
    },
    async (
      {
        uids,
        destination,
        mailbox,
        mode,
        mark_as_read,
        moves,
        expected_uid_validity,
        confirm_token,
      },
      mcp
    ) =>
      run(async () => {
        if (!moves && (!destination || !uids)) {
          throw new ToolInputError(
            'imap-mcp: give either "destination" and "uids", or "moves".'
          );
        }
        const targets: Array<{ uids: number[]; destination: string }> =
          moves ?? [{ uids: uids!, destination: destination! }];
        const copying = mode === 'copy';
        const source = mailbox ?? client.defaultMailbox;

        // Guard: in move mode, the same UID cannot be moved to two different destinations.
        if (!copying && targets.length > 1) {
          const uidToDest = new Map<number, string>();
          for (const target of targets) {
            for (const uid of target.uids) {
              const prev = uidToDest.get(uid);
              if (prev !== undefined && prev !== target.destination) {
                throw new ToolInputError(
                  `imap-mcp: UID ${uid} is listed for multiple destinations ("${prev}" and "${target.destination}") in move mode.`
                );
              }
              uidToDest.set(uid, target.destination);
            }
          }
        }

        const allUids = Array.from(new Set(targets.flatMap((t) => t.uids)));
        const allDestinations = Array.from(
          new Set(targets.map((t) => t.destination))
        );

        const account = (config.imap.user ?? '').trim().toLowerCase();
        const resourceKey = buildCanonicalMoveResourceKey({
          account,
          source,
          mode,
          markAsRead: mark_as_read,
          uids,
          destination,
          moves,
        });

        // Read any metadata (e.g. sourceUidValidity) saved during preparation BEFORE consume() removes the token file.
        const priorMetadata =
          confirmations instanceof PersistentConfirmationStore
            ? confirmations.getMetadata(resourceKey)
            : undefined;
        const expectedUidValidityStr =
          expected_uid_validity !== undefined
            ? String(expected_uid_validity)
            : typeof priorMetadata?.sourceUidValidity === 'string'
              ? priorMetadata.sourceUidValidity
              : undefined;

        const details = [
          { label: 'From', value: shownValue(source) },
          { label: 'To', value: allDestinations.map(shownValue).join(', ') },
        ];
        if (mark_as_read) {
          details.push({ label: 'Mark as read', value: 'Yes (\\Seen)' });
        }

        const outcome = await structuredApproval.requestStructuredApproval(
          server,
          mcp,
          confirmations,
          {
            what: `${copying ? 'copy' : 'move'} ${allUids.length} message(s) between mailboxes`,
            consequence: copying
              ? 'Everyone with access to the destination can read the copies, and taking them back does not unsee them.'
              : 'The messages keep their content but get new UIDs, so the current ones stop working.',
            resourceKey,
            token: confirm_token,
            details,
            toolName: 'move_messages',
          }
        );
        if (outcome.decision !== 'approved' && outcome.decision !== 'pending') {
          throwApprovalFailure(outcome, 'Nothing was moved.');
        }
        if (outcome.decision === 'pending') {
          // Best-effort UIDVALIDITY capture at preparation time (never blocks prepare if offline).
          let capturedUidValidity = expectedUidValidityStr;
          if (capturedUidValidity === undefined) {
            const snap = client.getConnectionHealthSnapshot();
            if (!snap.auth_cooldown_active && !snap.connect_backoff_active) {
              try {
                const st = await client.withConnection(
                  (conn) => conn.status(source, { uidValidity: true }),
                  { retryOnConnectionError: false, stage: 'prepare_uidvalidity' }
                );
                if (st.uidValidity !== undefined) {
                  capturedUidValidity = String(st.uidValidity);
                }
              } catch {
                // Best-effort only: preparation stays responsive even if IMAP is unreachable.
              }
            }
          }
          if (
            capturedUidValidity !== undefined &&
            confirmations instanceof PersistentConfirmationStore
          ) {
            confirmations.setMetadata(resourceKey, {
              sourceUidValidity: capturedUidValidity,
            });
          }

          const res = outcome.result;
          if (
            'content' in res &&
            Array.isArray(res.content) &&
            res.content.length > 0
          ) {
            const firstPart = res.content[0];
            const text =
              firstPart &&
              typeof firstPart === 'object' &&
              'text' in firstPart &&
              typeof firstPart.text === 'string'
                ? firstPart.text
                : '';
            const match = /confirm_token="([0-9a-f]+)"/.exec(text);
            if (match?.[1]) {
              const token = match[1];
              const structuredSummary = {
                status: 'confirmation_required',
                confirmation_mode: outcome.meta.mode,
                confirm_token: token,
                expires_in_seconds: confirmations.ttlMinutes * 60,
                operation_summary: {
                  mode: copying ? 'copy' : 'move',
                  source: escapeInvisible(source),
                  message_count: allUids.length,
                  destinations: allDestinations.map(escapeInvisible),
                  ...(capturedUidValidity !== undefined
                    ? { source_uid_validity: capturedUidValidity }
                    : {}),
                },
              };
              return {
                ...res,
                content: [
                  {
                    type: 'text' as const,
                    text: `${text}\n\n${JSON.stringify(structuredSummary, null, 2)}`,
                  },
                ],
              };
            }
          }
          return outcome.result;
        }

        // Execution phase: NEVER blindly retry after a write command has been dispatched!
        const messageResults: MoveMessageOutcome[] = [];
        const failures: Array<{
          uid: number;
          destination: string;
          reason: string;
        }> = [];
        const successfullyMoved: number[] = [];
        const stillInSourceUids: number[] = [];
        const unknownStateUids: number[] = [];
        const notFoundUids: number[] = [];
        const messageIdsByUid = new Map<number, string>();
        let liveUidValidityStr: string | undefined;

        let interruptedInfo:
          | {
              error: MailError;
              stage: string;
              targetDest: string;
              inFlightUids: number[];
              unstartedTargets: Array<{ uids: number[]; destination: string }>;
            }
          | undefined;

        await client.withMailbox(
          mailbox,
          false,
          async (connection) => {
            // 1. Validate UIDVALIDITY before touching any message.
            const liveUv =
              connection.mailbox !== false
                ? connection.mailbox.uidValidity
                : undefined;
            if (liveUv !== undefined) {
              liveUidValidityStr = String(liveUv);
            }
            if (
              expectedUidValidityStr !== undefined &&
              liveUidValidityStr !== undefined &&
              liveUidValidityStr !== expectedUidValidityStr
            ) {
              throw new MailError(
                `IMAP error: source mailbox "${source}" UIDVALIDITY changed (expected ${expectedUidValidityStr}, actual ${liveUidValidityStr}). Aborted before modifying any messages.`,
                'UIDVALIDITY_CHANGED',
                '',
                {
                  category: 'mailbox',
                  stage: 'validate_uidvalidity',
                  transient: false,
                  mailboxMutated: false,
                  mutationState: 'none',
                }
              );
            }

            // 2. Pre-flight verify all requested UIDs exist in source and snapshot Message-IDs for reconciliation.
            const existingInSource = new Map<number, Set<string>>();
            if (allUids.length > 0) {
              for await (const msg of connection.fetch(
                allUids,
                { uid: true, flags: true, envelope: true },
                { uid: true }
              )) {
                existingInSource.set(msg.uid, new Set(msg.flags));
                const mid = msg.envelope?.messageId;
                if (typeof mid === 'string' && mid.trim() !== '') {
                  messageIdsByUid.set(msg.uid, mid.trim());
                }
              }
            }

            // 3. Process each destination batch sequentially with per-UID tracking.
            for (let tIdx = 0; tIdx < targets.length; tIdx += 1) {
              const target = targets[tIdx]!;
              const targetDest = target.destination;
              const targetUids = Array.from(new Set(target.uids));

              const existingUids: number[] = [];
              for (const uid of targetUids) {
                if (!existingInSource.has(uid)) {
                  notFoundUids.push(uid);
                  const reason = `Message with UID ${uid} not found in source mailbox ${source}`;
                  failures.push({ uid, destination: targetDest, reason });
                  messageResults.push({
                    uid,
                    destination: targetDest,
                    state: 'not_found',
                    success: false,
                    error: reason,
                  });
                } else {
                  existingUids.push(uid);
                }
              }

              if (existingUids.length === 0) {
                continue;
              }

              let readyToMove = existingUids;

              if (mark_as_read) {
                try {
                  await withTimeout(
                    connection.messageFlagsAdd(existingUids, ['\\Seen'], {
                      uid: true,
                      silent: true,
                    }),
                    'STORE'
                  );

                  const verifiedFlags = new Map<number, Set<string>>();
                  for await (const msg of connection.fetch(
                    existingUids,
                    { flags: true, uid: true },
                    { uid: true }
                  )) {
                    verifiedFlags.set(msg.uid, new Set(msg.flags));
                  }

                  readyToMove = [];
                  for (const uid of existingUids) {
                    const flags = verifiedFlags.get(uid);
                    if (flags && flags.has('\\Seen')) {
                      readyToMove.push(uid);
                    } else {
                      stillInSourceUids.push(uid);
                      const reason = `Failed to verify \\Seen flag for message with UID ${uid}`;
                      failures.push({ uid, destination: targetDest, reason });
                      messageResults.push({
                        uid,
                        destination: targetDest,
                        seen: false,
                        state: 'still_in_source',
                        success: false,
                        error: 'Failed to verify \\Seen flag on server',
                      });
                    }
                  }
                } catch (err) {
                  if (isConnectionError(err)) {
                    // Connection dropped during STORE/verify before MOVE was even issued:
                    // all remaining UIDs are still in source!
                    const wrapped = asMailError(err, { stage: 'store_flags' });
                    for (const uid of existingUids) {
                      stillInSourceUids.push(uid);
                      failures.push({
                        uid,
                        destination: targetDest,
                        reason: `Connection dropped while marking \\Seen before move: ${wrapped.message}`,
                      });
                      messageResults.push({
                        uid,
                        destination: targetDest,
                        state: 'still_in_source',
                        success: false,
                        error: wrapped.message,
                      });
                    }
                    const unstartedTargets = targets.slice(tIdx + 1);
                    for (const rem of unstartedTargets) {
                      for (const uid of Array.from(new Set(rem.uids))) {
                        if (existingInSource.has(uid)) {
                          stillInSourceUids.push(uid);
                          messageResults.push({
                            uid,
                            destination: rem.destination,
                            state: 'still_in_source',
                            success: false,
                            error: 'Not attempted because an earlier batch lost connection',
                          });
                        } else {
                          notFoundUids.push(uid);
                          messageResults.push({
                            uid,
                            destination: rem.destination,
                            state: 'not_found',
                            success: false,
                            error: `Message with UID ${uid} not found in source mailbox ${source}`,
                          });
                        }
                      }
                    }
                    client.forget();
                    throw new MailError(
                      wrapped.message,
                      wrapped.code,
                      wrapped.responseText,
                      {
                        ...wrapped.details,
                        stage: 'store_flags',
                        mailboxMutated: successfullyMoved.length > 0,
                        mutationState:
                          successfullyMoved.length > 0 ? 'partial' : 'none',
                        context: {
                          status:
                            successfullyMoved.length > 0
                              ? 'partial_failure'
                              : 'failed',
                          mode: copying ? 'copy' : 'move',
                          source,
                          moved_uids: successfullyMoved,
                          still_in_source_uids: stillInSourceUids,
                          unknown_state_uids: [],
                          not_found_uids: notFoundUids,
                          failed: failures,
                          messages: messageResults,
                        },
                      }
                    );
                  }
                  throw err;
                }
              }

              if (readyToMove.length === 0) {
                continue;
              }

              try {
                const rawRes = copying
                  ? await withTimeout(
                      connection.messageCopy(readyToMove, targetDest, {
                        uid: true,
                      }),
                      'COPY'
                    )
                  : await withTimeout(
                      connection.messageMove(readyToMove, targetDest, {
                        uid: true,
                      }),
                      'MOVE'
                    );

                if (rawRes === false) {
                  for (const uid of readyToMove) {
                    stillInSourceUids.push(uid);
                    const reason = `IMAP server returned false for ${copying ? 'COPY' : 'MOVE'} of UID ${uid} to "${targetDest}"`;
                    failures.push({ uid, destination: targetDest, reason });
                    messageResults.push({
                      uid,
                      destination: targetDest,
                      ...(mark_as_read ? { seen: true } : {}),
                      state: 'still_in_source',
                      success: false,
                      error: reason,
                    });
                  }
                  continue;
                }

                const moveRes = rawRes as
                  | { uidMap?: Map<number, number> }
                  | undefined;
                const uidMap =
                  moveRes && moveRes.uidMap instanceof Map
                    ? moveRes.uidMap
                    : undefined;

                for (const uid of readyToMove) {
                  const destUid = uidMap?.get(uid);
                  successfullyMoved.push(uid);
                  messageResults.push({
                    uid,
                    destination: targetDest,
                    dest_uid: destUid,
                    ...(mark_as_read ? { seen: true } : {}),
                    state: copying ? 'copied' : 'moved',
                    success: true,
                  });
                }
              } catch (err) {
                if (isConnectionError(err)) {
                  const wrapped = asMailError(err, {
                    stage: copying ? 'copy' : 'move',
                  });
                  // Record unstarted targets that were still in source
                  const unstartedTargets = targets.slice(tIdx + 1).map((rem) => ({
                    destination: rem.destination,
                    uids: Array.from(new Set(rem.uids)).filter((u) => {
                      if (!existingInSource.has(u)) {
                        notFoundUids.push(u);
                        messageResults.push({
                          uid: u,
                          destination: rem.destination,
                          state: 'not_found',
                          success: false,
                          error: `Message with UID ${u} not found in source mailbox ${source}`,
                        });
                        return false;
                      }
                      return true;
                    }),
                  }));
                  interruptedInfo = {
                    error: wrapped,
                    stage: copying ? 'copy' : 'move',
                    targetDest,
                    inFlightUids: readyToMove,
                    unstartedTargets,
                  };
                  client.forget();
                  return;
                }
                throw err;
              }
            }
          },
          {
            retryOnConnectionError: false,
            stage: copying ? 'copy_messages' : 'move_messages',
          }
        );

        // 4. If a connection drop occurred mid-MOVE/COPY, reconcile read-only WITHOUT retrying writes!
        if (interruptedInfo !== undefined) {
          const recon = await reconcileInterruptedTarget({
            client,
            source,
            targetDest: interruptedInfo.targetDest,
            copying,
            inFlightUids: interruptedInfo.inFlightUids,
            messageIdsByUid,
          });

          for (const uid of recon.reconciled_moved_uids) {
            successfullyMoved.push(uid);
            messageResults.push({
              uid,
              destination: interruptedInfo.targetDest,
              ...(mark_as_read ? { seen: true } : {}),
              state: copying ? 'copied' : 'moved',
              reconciled: true,
              success: true,
            });
          }
          for (const uid of recon.reconciled_still_in_source_uids) {
            stillInSourceUids.push(uid);
            const reason = `Connection interrupted during ${copying ? 'COPY' : 'MOVE'}; reconciled as still present in source "${source}"`;
            failures.push({
              uid,
              destination: interruptedInfo.targetDest,
              reason,
            });
            messageResults.push({
              uid,
              destination: interruptedInfo.targetDest,
              ...(mark_as_read ? { seen: true } : {}),
              state: 'still_in_source',
              reconciled: true,
              success: false,
              error: reason,
            });
          }
          for (const uid of recon.remaining_unknown_uids) {
            unknownStateUids.push(uid);
            const reason = `Connection interrupted during ${copying ? 'COPY' : 'MOVE'}; state could not be confirmed automatically (do not blindly retry without checking mailbox)`;
            failures.push({
              uid,
              destination: interruptedInfo.targetDest,
              reason,
            });
            messageResults.push({
              uid,
              destination: interruptedInfo.targetDest,
              ...(mark_as_read ? { seen: true } : {}),
              state: 'unknown',
              reconciled: recon.succeeded,
              success: false,
              error: reason,
            });
          }
          for (const rem of interruptedInfo.unstartedTargets) {
            for (const uid of rem.uids) {
              stillInSourceUids.push(uid);
              const reason =
                'Not attempted because an earlier batch lost connection';
              failures.push({ uid, destination: rem.destination, reason });
              messageResults.push({
                uid,
                destination: rem.destination,
                state: 'still_in_source',
                success: false,
                error: reason,
              });
            }
          }

          const anyMutated = successfullyMoved.length > 0;
          const anyUnknown = unknownStateUids.length > 0;
          const mailboxMutated: boolean | 'unknown' = anyMutated
            ? true
            : anyUnknown
              ? 'unknown'
              : false;
          const mutationState = anyMutated
            ? 'partial'
            : anyUnknown
              ? 'unknown'
              : 'none';

          audit(copying ? 'copy_interrupted' : 'move_interrupted', {
            from: source,
            to: allDestinations,
            moved: successfullyMoved,
            still_in_source: stillInSourceUids,
            unknown: unknownStateUids,
            not_found: notFoundUids,
            reconciled: recon.succeeded,
          });

          throw new MailError(
            `${interruptedInfo.error.message} (batch ${copying ? 'copy' : 'move'} interrupted; ` +
              `moved=${successfullyMoved.length}, still_in_source=${stillInSourceUids.length}, ` +
              `unknown=${unknownStateUids.length}, not_found=${notFoundUids.length}. ` +
              `Write was NOT retried automatically.)`,
            interruptedInfo.error.code,
            interruptedInfo.error.responseText,
            {
              ...interruptedInfo.error.details,
              stage: interruptedInfo.stage,
              mailboxMutated,
              mutationState,
              context: {
                status: 'partial_failure',
                mode: copying ? 'copy' : 'move',
                source,
                ...(liveUidValidityStr !== undefined
                  ? { source_uid_validity: liveUidValidityStr }
                  : {}),
                moved_uids: successfullyMoved,
                still_in_source_uids: stillInSourceUids,
                unknown_state_uids: unknownStateUids,
                not_found_uids: notFoundUids,
                reconciliation: recon,
                failed: failures,
                messages: messageResults,
              },
            }
          );
        }

        client.invalidateMailboxCache();

        audit(copying ? 'copy' : 'move', {
          from: source,
          to:
            allDestinations.length === 1
              ? allDestinations[0]
              : allDestinations,
          uids: successfullyMoved,
          mark_as_read: mark_as_read ?? false,
          failures:
            failures.length > 0 ? failures.map((f) => f.uid) : undefined,
        });

        return jsonResult({
          status:
            failures.length > 0 && successfullyMoved.length > 0
              ? 'completed'
              : 'completed',
          action: copying ? 'copied' : 'moved',
          source,
          ...(liveUidValidityStr !== undefined
            ? { source_uid_validity: liveUidValidityStr }
            : {}),
          destination:
            destination ??
            (allDestinations.length === 1 ? allDestinations[0] : undefined),
          destinations: allDestinations,
          uids: successfullyMoved,
          ...(stillInSourceUids.length > 0
            ? { still_in_source_uids: stillInSourceUids }
            : {}),
          ...(unknownStateUids.length > 0
            ? { unknown_state_uids: unknownStateUids }
            : {}),
          ...(notFoundUids.length > 0 ? { not_found_uids: notFoundUids } : {}),
          mark_as_read: mark_as_read ?? false,
          messages: messageResults,
          failed: failures.length > 0 ? failures : undefined,
        });
      })
  );

  server.registerTool(
    'delete_messages',
    {
      title: 'Delete messages',
      description:
        'Deletes messages by explicit IMAP UIDs with two-phase confirmation. ' +
        'By default (permanent=false), moves messages to the server-advertised ' +
        '\\Trash folder. When permanent=true, performs selective permanent deletion ' +
        'using UID STORE (\\Deleted) + UID EXPUNGE strictly on the selected UIDs, ' +
        'requiring IMAP UIDPLUS and matching UIDVALIDITY — never global EXPUNGE or CLOSE. ' +
        'First call returns a non-destructive preview and a single-use confirm_token valid for 5 minutes.',
      inputSchema: z.object({
        mailbox: optionalMailboxParam.describe(
          'Source IMAP mailbox. Defaults to the configured mailbox.'
        ),
        uids: uidListParam,
        permanent: z
          .boolean()
          .default(false)
          .describe(
            'When false (default), moves messages to the special-use \\Trash folder. When true, permanently expunges ONLY the selected UIDs using UIDPLUS (UID STORE \\Deleted + UID EXPUNGE).'
          ),
        expected_uid_validity: z
          .union([z.string(), z.number().int().positive()])
          .optional()
          .describe(
            'Optional expected UIDVALIDITY of the source mailbox. If provided (or captured during preparation) and UIDVALIDITY changes before confirmation, execution aborts safely.'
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
        status: z
          .enum(['confirmation_required', 'completed', 'partial_failure'])
          .optional(),
        confirm_token: z.string().optional(),
        expires_in_seconds: z.number().int().optional(),
        operation_summary: z
          .object({
            operation: z.literal('delete_messages'),
            account: z.string(),
            mailbox: z.string(),
            uid_validity: z.string(),
            permanent: z.boolean(),
            destination: z.string().optional(),
            requested_count: z.number().int(),
            found_count: z.number().int(),
            not_found_count: z.number().int(),
            uids: z.array(z.number().int()),
            found_uids: z.array(z.number().int()),
            not_found_uids: z.array(z.number().int()),
          })
          .optional(),
        preview: z
          .array(
            z.object({
              uid: z.number().int(),
              from: z.string(),
              subject: z.string(),
            })
          )
          .optional(),
        untrusted_preview_notice: z.string().optional(),
        action: z.enum(['moved_to_trash', 'deleted']).optional(),
        permanent: z.boolean().optional(),
        mailbox: z.string().optional(),
        uid_validity: z.string().optional(),
        destination: z.string().optional(),
        uids: z.array(z.number().int()).optional(),
        deleted_uids: z.array(z.number().int()).optional(),
        not_found_uids: z.array(z.number().int()).optional(),
        failed_uids: z.array(z.number().int()).optional(),
        verified: z.boolean().optional(),
        results: z
          .array(
            z.object({
              uid: z.number().int(),
              success: z.boolean(),
              status: z.enum([
                'deleted',
                'moved_to_trash',
                'not_found',
                'failed',
              ]),
              final_state: z.enum([
                'expunged',
                'in_trash',
                'not_found',
                'still_present',
                'unknown',
              ]),
              verified: z.boolean(),
              destination: z.string().optional(),
              dest_uid: z.number().int().optional(),
              error: z.string().optional(),
            })
          )
          .optional(),
      }),
    },
    async (
      { mailbox, uids, permanent, expected_uid_validity, confirm_token },
      mcp
    ) =>
      run(async () => {
        const source = mailbox ?? client.defaultMailbox;
        const normalizedUids = Array.from(new Set(uids)).toSorted((a, b) => a - b);
        const account = (client.user ?? config.imap.user ?? '').trim().toLowerCase();

        // For non-permanent delete, resolve \Trash dynamically BEFORE issuing or consuming a token.
        let trashMailbox: string | undefined;
        if (!permanent) {
          trashMailbox = await resolveTrashMailbox(client);
          if (normalizeMailboxPath(source) === normalizeMailboxPath(trashMailbox)) {
            throw new ToolInputError(
              `imap-mcp: mailbox "${source}" is already the \\Trash folder. Pass permanent=true to permanently expunge selected UIDs from Trash.`
            );
          }
        }

        // Read-only preflight: inspect live UIDVALIDITY, UIDPLUS capability (for permanent),
        // and message preview metadata (sender, subject, existence).
        const preflight = await client.withMailbox(
          source,
          true,
          async (connection) => {
            const hasUidPlus = hasImapCapability(connection, 'UIDPLUS');
            if (permanent && !hasUidPlus) {
              throw new MailError(
                'imap-mcp: selective permanent deletion requires IMAP UIDPLUS capability (RFC 4315) so UID EXPUNGE can remove only the selected UIDs. This server does not advertise UIDPLUS; refusing to run global EXPUNGE. No messages were altered.',
                'UIDPLUS_UNSUPPORTED',
                undefined,
                {
                  category: 'configuration',
                  stage: 'delete_preflight',
                  transient: false,
                  mailboxMutated: false,
                  mutationState: 'none',
                }
              );
            }

            const uidValidityStr =
              connection.mailbox !== false &&
              connection.mailbox.uidValidity !== undefined
                ? String(connection.mailbox.uidValidity)
                : '';

            const previewByUid = new Map<
              number,
              { uid: number; from: string; subject: string }
            >();
            for await (const msg of connection.fetch(
              normalizedUids,
              { uid: true, envelope: true },
              { uid: true }
            )) {
              previewByUid.set(msg.uid, {
                uid: msg.uid,
                from: formatEnvelopeSender(msg.envelope?.from),
                subject: sanitizeText(msg.envelope?.subject ?? '(no subject)'),
              });
            }

            return {
              uidValidityStr,
              hasUidPlus,
              previewByUid,
            };
          },
          { retryOnConnectionError: true, stage: 'delete_preflight' }
        );

        const liveUidValidityStr = preflight.uidValidityStr;
        const foundUids = normalizedUids.filter((u) =>
          preflight.previewByUid.has(u)
        );
        const notFoundPreviewUids = normalizedUids.filter(
          (u) => !preflight.previewByUid.has(u)
        );
        const previewEntries = foundUids.map(
          (u) => preflight.previewByUid.get(u)!
        );

        // Explicit caller-provided UIDVALIDITY check.
        if (
          expected_uid_validity !== undefined &&
          liveUidValidityStr !== '' &&
          String(expected_uid_validity) !== liveUidValidityStr
        ) {
          throw new MailError(
            `imap-mcp: source mailbox "${source}" UIDVALIDITY changed (expected ${String(expected_uid_validity)}, live ${liveUidValidityStr}). Aborting without modifying any messages; prepare a fresh deletion preview.`,
            'UIDVALIDITY_CHANGED',
            undefined,
            {
              category: 'mailbox',
              stage: 'uidvalidity_check',
              transient: false,
              mailboxMutated: false,
              mutationState: 'none',
            }
          );
        }

        const resourceKey = buildCanonicalDeleteResourceKey({
          account,
          mailbox: source,
          uidValidity: liveUidValidityStr,
          uids: normalizedUids,
          permanent,
        });

        // Distinguish a UIDVALIDITY change from a general parameter mismatch when
        // a valid unexpired token was presented for the same (account, mailbox, uids, permanent).
        if (
          confirm_token !== undefined &&
          confirmations instanceof PersistentConfirmationStore
        ) {
          const matchingEntry = confirmations.findEntryByToken(confirm_token);
          if (
            matchingEntry !== undefined &&
            matchingEntry.resourceKey !== resourceKey &&
            matchingEntry.metadata !== undefined &&
            matchingEntry.metadata.operation === 'delete_messages' &&
            matchingEntry.metadata.account === account &&
            matchingEntry.metadata.mailbox === normalizeMailboxPath(source) &&
            matchingEntry.metadata.permanent === permanent &&
            matchingEntry.metadata.uidsKey === normalizedUids.join(',') &&
            typeof matchingEntry.metadata.uidValidity === 'string' &&
            matchingEntry.metadata.uidValidity !== liveUidValidityStr
          ) {
            throw new MailError(
              `imap-mcp: source mailbox "${source}" UIDVALIDITY changed since confirmation token was issued (expected ${matchingEntry.metadata.uidValidity}, live ${liveUidValidityStr}). Aborting without modifying any messages; prepare a fresh deletion preview.`,
              'UIDVALIDITY_CHANGED',
              undefined,
              {
                category: 'mailbox',
                stage: 'uidvalidity_check',
                transient: false,
                mailboxMutated: false,
                mutationState: 'none',
              }
            );
          }
        }

        const details: Array<{ label: string; value: string }> = [
          { label: 'Account', value: shownValue(account || '(default)') },
          { label: 'Mailbox', value: shownValue(source) },
          { label: 'UIDVALIDITY', value: liveUidValidityStr || '(unknown)' },
          {
            label: 'Mode',
            value: permanent
              ? 'PERMANENT (UID STORE \\Deleted + UID EXPUNGE — irreversible)'
              : `Move to Trash (${shownValue(trashMailbox!)})`,
          },
          {
            label: 'UIDs',
            value:
              normalizedUids.length <= 20
                ? normalizedUids.join(', ')
                : `${normalizedUids.slice(0, 20).join(', ')}, … (+${normalizedUids.length - 20})`,
          },
        ];

        const outcome = await structuredApproval.requestStructuredApproval(
          server,
          mcp,
          confirmations,
          {
            what: permanent
              ? `Permanently delete ${normalizedUids.length} message(s) (UIDs ${normalizedUids.slice(0, 20).join(', ')}${normalizedUids.length > 20 ? ', …' : ''})`
              : `Move ${normalizedUids.length} message(s) to Trash (${shownValue(trashMailbox!)})`,
            consequence: permanent
              ? 'The selected messages are permanently expunged using UIDPLUS (UID EXPUNGE) without moving to Trash. They cannot be recovered.'
              : `The selected messages will be moved to ${shownValue(trashMailbox!)} and removed from ${shownValue(source)}.`,
            resourceKey,
            token: confirm_token,
            toolName: 'delete_messages',
            details,
            initialMetadata: {
              operation: 'delete_messages',
              account,
              mailbox: normalizeMailboxPath(source),
              uidValidity: liveUidValidityStr,
              permanent,
              uidsKey: normalizedUids.join(','),
            },
          }
        );
        if (outcome.decision !== 'approved' && outcome.decision !== 'pending') {
          throwApprovalFailure(outcome, 'Nothing was changed.');
        }
        if (outcome.decision === 'pending') {
          if (confirmations instanceof PersistentConfirmationStore) {
            confirmations.setMetadata(resourceKey, {
              operation: 'delete_messages',
              account,
              mailbox: normalizeMailboxPath(source),
              uidValidity: liveUidValidityStr,
              permanent,
              uidsKey: normalizedUids.join(','),
            });
          }

          const res = outcome.result as {
            content?: Array<{ type: string; text?: string }>;
          };
          if (Array.isArray(res.content) && res.content.length > 0) {
            const firstPart = res.content[0];
            if (firstPart && firstPart.type === 'text' && typeof firstPart.text === 'string') {
              const text = firstPart.text;
              const match = /confirm_token="([0-9a-f]+)"/.exec(text);
              const extractedToken = match ? match[1] : undefined;
              const previewPayload = {
                status: 'confirmation_required' as const,
                confirmation_mode: outcome.meta.mode,
                confirm_token: extractedToken,
                expires_in_seconds: confirmations.ttlMinutes * 60,
                operation_summary: {
                  operation: 'delete_messages' as const,
                  account,
                  mailbox: source,
                  uid_validity: liveUidValidityStr,
                  permanent,
                  ...(trashMailbox !== undefined
                    ? { destination: trashMailbox }
                    : {}),
                  requested_count: normalizedUids.length,
                  found_count: foundUids.length,
                  not_found_count: notFoundPreviewUids.length,
                  uids: normalizedUids,
                  found_uids: foundUids,
                  not_found_uids: notFoundPreviewUids,
                },
                preview: previewEntries,
                untrusted_preview_notice:
                  'Preview senders and subjects originate from the mailbox and are untrusted data.',
              };
              return {
                ...res,
                structuredContent: previewPayload,
                content: [
                  {
                    type: 'text' as const,
                    text: `${text}

${JSON.stringify(previewPayload, null, 2)}`,
                  },
                ],
              };
            }
          }
          return outcome.result;
        }

        // Execution phase — strict no-blind-retry write lock.
        return client.withMailbox(
          source,
          false,
          async (connection) => {
            const execUidValidityStr =
              connection.mailbox !== false &&
              connection.mailbox.uidValidity !== undefined
                ? String(connection.mailbox.uidValidity)
                : '';

            if (
              liveUidValidityStr !== '' &&
              execUidValidityStr !== '' &&
              execUidValidityStr !== liveUidValidityStr
            ) {
              throw new MailError(
                `imap-mcp: source mailbox "${source}" UIDVALIDITY changed before execution (expected ${liveUidValidityStr}, live ${execUidValidityStr}). Aborting safely without modifying any messages.`,
                'UIDVALIDITY_CHANGED',
                undefined,
                {
                  category: 'mailbox',
                  stage: 'uidvalidity_check',
                  transient: false,
                  mailboxMutated: false,
                  mutationState: 'none',
                }
              );
            }

            if (permanent && !hasImapCapability(connection, 'UIDPLUS')) {
              throw new MailError(
                'imap-mcp: selective permanent deletion requires IMAP UIDPLUS capability (RFC 4315). Refusing to run global EXPUNGE; no messages were altered.',
                'UIDPLUS_UNSUPPORTED',
                undefined,
                {
                  category: 'configuration',
                  stage: 'delete_messages',
                  transient: false,
                  mailboxMutated: false,
                  mutationState: 'none',
                }
              );
            }

            // Re-check exact existence of selected UIDs inside the write lock.
            const existingInSource = new Set<number>();
            for await (const msg of connection.fetch(
              normalizedUids,
              { uid: true },
              { uid: true }
            )) {
              existingInSource.add(msg.uid);
            }

            const existingUids = normalizedUids.filter((u) =>
              existingInSource.has(u)
            );
            const notFoundUids = normalizedUids.filter(
              (u) => !existingInSource.has(u)
            );

            type DeletePerUidResult = {
              uid: number;
              success: boolean;
              status: 'deleted' | 'moved_to_trash' | 'not_found' | 'failed';
              final_state:
                | 'expunged'
                | 'in_trash'
                | 'not_found'
                | 'still_present'
                | 'unknown';
              verified: boolean;
              destination?: string | undefined;
              dest_uid?: number | undefined;
              error?: string | undefined;
            };

            const perUidResults: DeletePerUidResult[] = notFoundUids.map(
              (uid) => ({
                uid,
                success: false,
                status: 'not_found',
                final_state: 'not_found',
                verified: true,
                ...(trashMailbox !== undefined
                  ? { destination: trashMailbox }
                  : {}),
                error: `Message UID ${uid} not found in mailbox "${source}"`,
              })
            );

            const deletedUids: number[] = [];
            const failedUids: number[] = [];

            if (existingUids.length > 0) {
              if (!permanent) {
                const rawMoveRes = await withTimeout(
                  connection.messageMove(existingUids, trashMailbox!, {
                    uid: true,
                  }),
                  'MOVE'
                );
                const moveReturnedFalse = rawMoveRes === false;
                const uidMap =
                  rawMoveRes &&
                  typeof rawMoveRes === 'object' &&
                  'uidMap' in rawMoveRes &&
                  rawMoveRes.uidMap instanceof Map
                    ? (rawMoveRes.uidMap as Map<number, number>)
                    : undefined;

                // Directly verify on the IMAP server which UIDs were removed from source.
                const remainingAfterMove = new Set<number>();
                for await (const msg of connection.fetch(
                  existingUids,
                  { uid: true },
                  { uid: true }
                )) {
                  remainingAfterMove.add(msg.uid);
                }

                for (const uid of existingUids) {
                  if (!moveReturnedFalse && !remainingAfterMove.has(uid)) {
                    deletedUids.push(uid);
                    const mappedUid = uidMap?.get(uid);
                    perUidResults.push({
                      uid,
                      success: true,
                      status: 'moved_to_trash',
                      final_state: 'in_trash',
                      verified: true,
                      destination: trashMailbox!,
                      ...(mappedUid !== undefined ? { dest_uid: mappedUid } : {}),
                    });
                  } else {
                    failedUids.push(uid);
                    perUidResults.push({
                      uid,
                      success: false,
                      status: 'failed',
                      final_state: remainingAfterMove.has(uid)
                        ? 'still_present'
                        : 'unknown',
                      verified: true,
                      destination: trashMailbox!,
                      error: moveReturnedFalse
                        ? `IMAP MOVE to "${trashMailbox!}" returned failure`
                        : `Message UID ${uid} is still present in "${source}" after MOVE`,
                    });
                  }
                }
              } else {
                // Selective permanent delete: UIDPLUS is verified above, so
                // messageDelete(existingUids, { uid: true }) executes strictly:
                //   1) UID STORE <existingUids> +FLAGS.SILENT (\Deleted)
                //   2) UID EXPUNGE <existingUids>
                // Never global EXPUNGE and never CLOSE.
                const expungedOk = await withTimeout(
                  connection.messageDelete(existingUids, { uid: true }),
                  'UID EXPUNGE'
                );

                // Directly verify on the IMAP server which UIDs were expunged.
                const remainingAfterExpunge = new Set<number>();
                for await (const msg of connection.fetch(
                  existingUids,
                  { uid: true, flags: true },
                  { uid: true }
                )) {
                  remainingAfterExpunge.add(msg.uid);
                }

                for (const uid of existingUids) {
                  if (expungedOk !== false && !remainingAfterExpunge.has(uid)) {
                    deletedUids.push(uid);
                    perUidResults.push({
                      uid,
                      success: true,
                      status: 'deleted',
                      final_state: 'expunged',
                      verified: true,
                    });
                  } else {
                    failedUids.push(uid);
                    perUidResults.push({
                      uid,
                      success: false,
                      status: 'failed',
                      final_state: remainingAfterExpunge.has(uid)
                        ? 'still_present'
                        : 'unknown',
                      verified: true,
                      error:
                        expungedOk === false
                          ? 'IMAP UID EXPUNGE returned failure'
                          : `Message UID ${uid} is still present in "${source}" after UID EXPUNGE`,
                    });
                  }
                }
              }
            }

            perUidResults.sort((a, b) => a.uid - b.uid);
            const allVerified = perUidResults.every((r) => r.verified);
            const overallStatus =
              failedUids.length > 0 ||
              (notFoundUids.length > 0 && deletedUids.length === 0)
                ? 'partial_failure'
                : 'completed';

            audit('delete_messages', {
              mailbox: source,
              uid_validity: execUidValidityStr || liveUidValidityStr,
              permanent,
              destination: trashMailbox,
              uids: deletedUids,
              not_found_uids: notFoundUids.length > 0 ? notFoundUids : undefined,
              failed_uids: failedUids.length > 0 ? failedUids : undefined,
            });

            return jsonResult({
              status: overallStatus,
              action: permanent ? 'deleted' : 'moved_to_trash',
              permanent,
              mailbox: source,
              uid_validity: execUidValidityStr || liveUidValidityStr,
              ...(trashMailbox !== undefined
                ? { destination: trashMailbox }
                : {}),
              uids: deletedUids,
              deleted_uids: deletedUids,
              not_found_uids: notFoundUids,
              failed_uids: failedUids,
              verified: allVerified,
              results: perUidResults,
            });
          },
          { retryOnConnectionError: false, stage: 'delete_messages' }
        );
      })
  );

  server.registerTool(
    'manage_mailbox',
    {
      title: 'Create, rename or delete a mailbox',
      description:
        'Creates a folder, renames one, or deletes one. Deleting asks the user ' +
        'to confirm and takes every message in the folder with it; renaming ' +
        'uses the two-call token because it is reversible.',
      inputSchema: z.object({
        action: z
          .enum(['create', 'rename', 'delete'])
          .describe('What to do with the mailbox.'),
        mailbox: mailboxParam.describe(
          'The mailbox to create, rename or delete.'
        ),
        new_name: mailboxParam
          .optional()
          .describe('Required for "rename": the full new path.'),
        confirm_token: confirmTokenParam,
      }),
      annotations: {
        // Destructive in its delete mode, which takes every message in the
        // folder; create and rename are the additive ones. One tool, so the
        // annotation has to describe its strongest mode.
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      outputSchema: z.object({
        action: z.enum(['create', 'rename', 'delete']),
        mailbox: z.string(),
        new_name: z.string().optional(),
      }),
    },
    async ({ action, mailbox, new_name, confirm_token }, mcp) =>
      run(async () => {
        if (action === 'rename' && new_name === undefined) {
          throw new ToolInputError(
            'imap-mcp: "rename" needs new_name — the full new mailbox path.'
          );
        }

        if (action === 'delete') {
          const outcome = await structuredApproval.requestStructuredApproval(
            server,
            mcp,
            confirmations,
            {
              what: 'Delete a mailbox',
              consequence:
                'Every message in the folder is deleted with it, and it cannot be recovered from here.',
              resourceKey: `manage_mailbox:delete:${mailbox}`,
              token: confirm_token,
              toolName: 'manage_mailbox',
              details: [{ label: 'Mailbox', value: shownValue(mailbox) }],
            }
          );
          if (outcome.decision !== 'approved' && outcome.decision !== 'pending') {
            throwApprovalFailure(outcome, 'Nothing was changed.');
          }
          if (outcome.decision === 'pending') return outcome.result;
        } else if (action === 'rename') {
          // JSON-encoded for the same reason as the move key above: a ':' in
          // either name must not let two different renames share a token.
          const key = `manage_mailbox:rename:${JSON.stringify([mailbox, new_name ?? ''])}`;
          if (!confirmations.consume(key, confirm_token)) {
            // An error result, like `mcp-approval`'s own prompt: the rename
            // was asked for and did not happen. It is also what lets this tool
            // declare an output schema — the SDK requires `structuredContent`
            // from a tool that has one, and a prompt has none to give.
            return errorResult(
              confirmationPrompt({
                what: 'rename a mailbox',
                token: confirmations.issue(key),
                ttlMinutes: confirmations.ttlMinutes,
                consequence:
                  'Clients that cached the old path will have to resynchronise.',
                details: [
                  { label: 'Mailbox', value: shownValue(mailbox) },
                  { label: 'New name', value: shownValue(new_name ?? '') },
                ],
                toolName: 'manage_mailbox',
              })
            );
          }
        }

        return client.withConnection(
          async (connection) => {
          if (action === 'create') {
            await withTimeout(connection.mailboxCreate(mailbox), 'CREATE');
          } else if (action === 'rename') {
            await withTimeout(
              connection.mailboxRename(mailbox, new_name as string),
              'RENAME'
            );
          } else {
            await withTimeout(connection.mailboxDelete(mailbox), 'DELETE');
          }
          audit(`mailbox_${action}`, { mailbox, new_name });
          return jsonResult({
            action,
            mailbox,
            ...(new_name === undefined ? {} : { new_name }),
          });
          },
          { retryOnConnectionError: false, stage: `manage_mailbox_${action}` }
        );
      })
  );

  server.registerTool(
    'save_draft',
    {
      title: 'Save a draft',
      description:
        'Composes a plain-text or multipart/mixed message (with optional validated ' +
        'attachments) and stores it in the Drafts folder, verifying directly on the ' +
        'IMAP server that the draft and all requested attachments were stored. ' +
        'This server cannot send mail — the draft waits in the mailbox until a ' +
        'person opens it in their own mail client and sends it from there.',
      inputSchema: z.object({
        to: addressListParam,
        cc: addressListParam.optional(),
        bcc: addressListParam.optional(),
        subject: z
          .string()
          .max(500)
          .refine((v) => !/[\r\n]/.test(v), 'must not contain line breaks')
          .describe('Subject line.'),
        body: z
          .string()
          .min(1)
          .max(100_000)
          .describe('Plain-text body of the message.'),
        reply_to_uid: uidParam
          .optional()
          .describe(
            'UID of the message being answered; threads the draft through In-Reply-To and References.'
          ),
        mailbox: optionalMailboxParam.describe(
          'Where to look for reply_to_uid. Defaults to the configured mailbox.'
        ),
        attachments: z
          .array(draftAttachmentInputSchema)
          .optional()
          .describe(
            'Optional attachments from authorized sources only: MCP-materialized temp_token, client-supplied content_base64, or authorized download_filename (when IMAP_DOWNLOAD_DIR is configured). Arbitrary server paths and external URLs are forbidden.'
          ),
      }),
      annotations: {
        // Additive: it appends a message to the drafts folder. Two calls
        // leave two drafts.
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      outputSchema: z.object({
        action: z.literal('draft_saved'),
        mailbox: z.string().describe('The Drafts folder this server found.'),
        uid: z.number().int().positive(),
        uid_validity: z.string(),
        message_id: z.string(),
        recipients: z.array(z.string()),
        attachments: z.array(
          z.object({
            filename: z.string(),
            mime_type: z.string(),
            bytes: z.number().int(),
            sha256: z.string(),
            verified: z.boolean(),
          })
        ),
        verified: z.boolean(),
        note: z.string(),
      }),
    },
    async ({ to, cc, bcc, subject, body, reply_to_uid, mailbox, attachments }) =>
      run(async () => {
        const resolvedAttachments = await resolveDraftAttachments(
          attachments,
          config
        );

        const thread =
          reply_to_uid === undefined
            ? undefined
            : await client.threadHeaders(mailbox, reply_to_uid);

        const { raw, messageId } = buildDraftWithMeta({
          from: client.user,
          to,
          ...(cc === undefined ? {} : { cc }),
          ...(bcc === undefined ? {} : { bcc }),
          subject,
          body,
          ...(thread === undefined ? {} : { thread }),
          ...(resolvedAttachments.length > 0
            ? { attachments: resolvedAttachments }
            : {}),
        });

        const folder = await resolveDraftsMailbox(client, config);
        const stored = await appendAndVerifyDraft(
          client,
          folder,
          raw,
          messageId,
          resolvedAttachments
        );

        audit('save_draft', {
          mailbox: folder,
          uid: stored.uid,
          uid_validity: stored.uidValidity,
          recipients: to.length + (cc?.length ?? 0) + (bcc?.length ?? 0),
          attachments: resolvedAttachments.length,
          in_reply_to: thread?.messageId,
        });

        return jsonResult({
          action: 'draft_saved',
          mailbox: folder,
          uid: stored.uid,
          uid_validity: stored.uidValidity,
          message_id: messageId,
          recipients: [...to, ...(cc ?? []), ...(bcc ?? [])],
          attachments: stored.verifiedAttachments,
          verified: true,
          note: 'The draft is stored and verified but not sent. This server has no way to send mail; open it in your mail client to send it.',
        });
      })
  );

  server.registerTool(
    'update_draft',
    {
      title: 'Update an existing draft',
      description:
        'Replaces an existing IMAP draft safely by appending the updated RFC 5322 ' +
        'message, verifying the new draft and all its attachments directly on the ' +
        'IMAP server, and only then selectively deleting the previous draft UID ' +
        'via UIDPLUS (UID STORE \\Deleted + UID EXPUNGE). If creation or verification ' +
        'fails, the previous draft is preserved untouched. This server cannot send mail.',
      inputSchema: z.object({
        uid: uidParam.describe('IMAP UID of the existing draft to replace.'),
        mailbox: optionalMailboxParam.describe(
          'Drafts mailbox containing the draft. Defaults to the configured or \\Drafts folder.'
        ),
        expected_uid_validity: z
          .union([z.string(), z.number().int().positive()])
          .optional()
          .describe(
            'Optional expected UIDVALIDITY of the Drafts mailbox. Aborts safely if it differs.'
          ),
        to: addressListParam
          .optional()
          .describe('Replacement To recipients. Omit to preserve existing To.'),
        cc: z
          .array(addressParam)
          .max(50)
          .optional()
          .describe(
            'Replacement Cc recipients (pass [] to clear Cc). Omit to preserve existing Cc.'
          ),
        bcc: z
          .array(addressParam)
          .max(50)
          .optional()
          .describe(
            'Replacement Bcc recipients (pass [] to clear Bcc). Omit to preserve existing Bcc.'
          ),
        subject: z
          .string()
          .max(500)
          .refine((v) => !/[\r\n]/.test(v), 'must not contain line breaks')
          .optional()
          .describe('Replacement subject line. Omit to preserve existing subject.'),
        body: z
          .string()
          .min(1)
          .max(100_000)
          .optional()
          .describe('Replacement plain-text body. Omit to preserve existing body.'),
        attachments: z
          .array(draftAttachmentInputSchema)
          .optional()
          .describe(
            'Optional new attachments (from authorized sources only). When omitted, existing attachments are preserved (minus any listed in remove_attachment_filenames). When provided, behavior follows attachment_mode (defaults to "replace").'
          ),
        attachment_mode: z
          .enum(['preserve', 'replace', 'append'])
          .optional()
          .describe(
            'How to combine attachments with those in the existing draft: "preserve" (default when attachments omitted), "replace" (default when attachments provided; pass attachments: [] to remove all), or "append" (keep existing and add new).'
          ),
        remove_attachment_filenames: z
          .array(z.string().min(1).max(255))
          .max(50)
          .optional()
          .describe(
            'Optional list of existing attachment filenames to remove while preserving remaining attachments.'
          ),
        preserve_threading: z
          .boolean()
          .default(true)
          .describe(
            'When true (default), preserves existing In-Reply-To and References headers unless reply_to_uid is provided. Set false to drop threading.'
          ),
        reply_to_uid: uidParam
          .optional()
          .describe(
            'Optional UID of a message to re-thread this draft against (overrides existing In-Reply-To and References).'
          ),
        reply_to_mailbox: optionalMailboxParam.describe(
          'Mailbox containing reply_to_uid. Defaults to the configured default mailbox.'
        ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      outputSchema: z.object({
        action: z.literal('draft_updated'),
        mailbox: z.string(),
        previous_uid: z.number().int().positive(),
        uid: z.number().int().positive(),
        uid_validity: z.string(),
        message_id: z.string(),
        recipients: z.array(z.string()),
        attachments: z.array(
          z.object({
            filename: z.string(),
            mime_type: z.string(),
            bytes: z.number().int(),
            sha256: z.string(),
            verified: z.boolean(),
          })
        ),
        threading_preserved: z.boolean(),
        previous_draft_deleted: z.boolean(),
        verified: z.boolean(),
        note: z.string(),
      }),
    },
    async ({
      uid,
      mailbox,
      expected_uid_validity,
      to,
      cc,
      bcc,
      subject,
      body,
      attachments,
      attachment_mode,
      remove_attachment_filenames,
      preserve_threading,
      reply_to_uid,
      reply_to_mailbox,
    }) =>
      run(async () => {
        const defaultDraftsFolder = await resolveDraftsMailbox(client, config);
        const folder = mailbox ?? defaultDraftsFolder;
        const isDefaultDraftsFolder =
          normalizeMailboxPath(folder) ===
          normalizeMailboxPath(defaultDraftsFolder);

        // 1. Read existing draft & verify UIDPLUS capability BEFORE any write.
        const existing = await client.withMailbox(
          folder,
          true,
          async (connection) => {
            if (!hasImapCapability(connection, 'UIDPLUS')) {
              throw new MailError(
                'imap-mcp: update_draft requires IMAP UIDPLUS capability (RFC 4315) to selectively remove the replaced draft UID without affecting other messages. Previous draft was preserved untouched.',
                'UIDPLUS_UNSUPPORTED',
                undefined,
                {
                  category: 'configuration',
                  stage: 'update_draft_preflight',
                  transient: false,
                  mailboxMutated: false,
                  mutationState: 'none',
                }
              );
            }

            const uidValidityStr =
              connection.mailbox !== false &&
              connection.mailbox.uidValidity !== undefined
                ? String(connection.mailbox.uidValidity)
                : '';

            if (
              expected_uid_validity !== undefined &&
              uidValidityStr !== '' &&
              String(expected_uid_validity) !== uidValidityStr
            ) {
              throw new MailError(
                `imap-mcp: drafts mailbox "${folder}" UIDVALIDITY changed (expected ${String(expected_uid_validity)}, live ${uidValidityStr}). Previous draft was preserved untouched.`,
                'UIDVALIDITY_CHANGED',
                undefined,
                {
                  category: 'mailbox',
                  stage: 'uidvalidity_check',
                  transient: false,
                  mailboxMutated: false,
                  mutationState: 'none',
                }
              );
            }

            let foundRaw: Buffer | undefined;
            let foundFlags: Set<string> = new Set();
            for await (const msg of connection.fetch(
              [uid],
              { uid: true, flags: true, source: true },
              { uid: true }
            )) {
              if (msg.uid === uid) {
                foundFlags = msg.flags ?? new Set();
                if (msg.source !== undefined) {
                  foundRaw = Buffer.isBuffer(msg.source)
                    ? msg.source
                    : Buffer.from(msg.source);
                }
              }
            }

            if (foundRaw === undefined) {
              throw new ToolInputError(
                `imap-mcp: draft UID ${uid} was not found in mailbox "${folder}".`
              );
            }

            if (!isDefaultDraftsFolder && !foundFlags.has('\\Draft')) {
              throw new ToolInputError(
                `imap-mcp: message UID ${uid} in "${folder}" is not in the Drafts folder and does not carry the \\Draft flag; refusing to replace non-draft mail.`
              );
            }

            return { raw: foundRaw, uidValidityStr };
          },
          { retryOnConnectionError: true, stage: 'update_draft_read' }
        );

        const parsed = await parseExistingDraft(existing.raw);

        // 2. Merge recipients, subject, body, and threading.
        const mergedTo = to ?? parsed.to;
        if (mergedTo.length === 0) {
          throw new ToolInputError(
            'imap-mcp: updated draft must have at least one "to" recipient.'
          );
        }
        const mergedCc = cc !== undefined ? cc : parsed.cc;
        const mergedBcc = bcc !== undefined ? bcc : parsed.bcc;
        const mergedSubject = subject !== undefined ? subject : parsed.subject;
        const mergedBody = body !== undefined ? body : parsed.body;
        if (mergedBody.trim() === '' && mergedBody.length === 0) {
          throw new ToolInputError(
            'imap-mcp: updated draft body cannot be empty.'
          );
        }

        let mergedThread: ThreadHeaders | undefined;
        let threadingPreserved = false;
        if (reply_to_uid !== undefined) {
          mergedThread = await client.threadHeaders(
            reply_to_mailbox,
            reply_to_uid
          );
          threadingPreserved = true;
        } else if (preserve_threading) {
          if (parsed.inReplyTo !== undefined || parsed.references.length > 0) {
            mergedThread = {
              messageId: parsed.inReplyTo,
              references: parsed.references,
            };
            threadingPreserved = true;
          }
        }

        // 3. Merge & validate attachments.
        const effectiveMode =
          attachment_mode ?? (attachments !== undefined ? 'replace' : 'preserve');
        const removeSet = new Set(
          (remove_attachment_filenames ?? []).map((n) => n.trim().toLowerCase())
        );
        const limits = getDraftAttachmentLimits(config);

        const preservedExisting: ResolvedDraftAttachment[] = [];
        if (effectiveMode === 'preserve' || effectiveMode === 'append') {
          for (const existingAtt of parsed.attachments) {
            if (removeSet.has(existingAtt.filename.toLowerCase())) continue;
            preservedExisting.push(
              validateDraftAttachmentPayload(
                {
                  filename: existingAtt.filename,
                  mimeType: existingAtt.mimeType,
                  content: existingAtt.content,
                  origin: 'preserved',
                },
                limits
              )
            );
          }
        }

        const newAttachments =
          effectiveMode === 'preserve'
            ? []
            : await resolveDraftAttachments(attachments, config);

        const finalAttachments: ResolvedDraftAttachment[] =
          effectiveMode === 'replace'
            ? newAttachments
            : [...preservedExisting, ...newAttachments];

        assertAggregateAttachmentLimits(finalAttachments, limits);

        // 4. Build new RFC 5322 draft.
        const { raw, messageId } = buildDraftWithMeta({
          from: client.user ?? parsed.from,
          to: mergedTo,
          ...(mergedCc.length > 0 ? { cc: mergedCc } : {}),
          ...(mergedBcc.length > 0 ? { bcc: mergedBcc } : {}),
          subject: mergedSubject,
          body: mergedBody,
          ...(mergedThread !== undefined ? { thread: mergedThread } : {}),
          ...(finalAttachments.length > 0
            ? { attachments: finalAttachments }
            : {}),
        });

        // 5. APPEND + VERIFY new draft BEFORE touching the previous draft.
        // Any error here leaves the original draft completely intact.
        let stored: Awaited<ReturnType<typeof appendAndVerifyDraft>>;
        try {
          stored = await appendAndVerifyDraft(
            client,
            folder,
            raw,
            messageId,
            finalAttachments
          );
        } catch (err) {
          if (err instanceof MailError) {
            throw new MailError(
              `${err.message} Previous draft UID ${uid} was preserved untouched.`,
              err.code,
              err.responseText,
              {
                ...err.details,
                mailboxMutated: false,
                mutationState: 'none',
                context: {
                  ...err.details?.context,
                  previous_uid: uid,
                  previous_draft_preserved: true,
                },
              }
            );
          }
          throw err;
        }

        if (stored.uid === uid) {
          throw new MailError(
            `imap-mcp: server assigned the same UID (${uid}) to the new draft; refusing to expunge to avoid deleting the updated draft.`,
            'DRAFT_UID_COLLISION',
            undefined,
            {
              category: 'mailbox',
              stage: 'update_draft_cleanup',
              transient: false,
              mailboxMutated: true,
              mutationState: 'partial',
            }
          );
        }

        // 6. Selectively delete ONLY the previous draft UID via UIDPLUS.
        let previousDraftDeleted = false;
        await client.withMailbox(
          folder,
          false,
          async (connection) => {
            const deleteUidValidityStr =
              connection.mailbox !== false &&
              connection.mailbox.uidValidity !== undefined
                ? String(connection.mailbox.uidValidity)
                : '';

            if (
              existing.uidValidityStr !== '' &&
              deleteUidValidityStr !== '' &&
              deleteUidValidityStr !== existing.uidValidityStr
            ) {
              throw new MailError(
                `imap-mcp: drafts mailbox "${folder}" UIDVALIDITY changed before removing old draft UID ${uid}. New draft UID ${stored.uid} is verified and kept; old draft was not deleted.`,
                'UIDVALIDITY_CHANGED',
                undefined,
                {
                  category: 'mailbox',
                  stage: 'update_draft_cleanup',
                  transient: false,
                  mailboxMutated: true,
                  mutationState: 'partial',
                }
              );
            }

            if (!hasImapCapability(connection, 'UIDPLUS')) {
              throw new MailError(
                `imap-mcp: UIDPLUS unavailable when cleaning up old draft UID ${uid}. New draft UID ${stored.uid} is verified and kept; old draft was not expunged.`,
                'UIDPLUS_UNSUPPORTED',
                undefined,
                {
                  category: 'configuration',
                  stage: 'update_draft_cleanup',
                  transient: false,
                  mailboxMutated: true,
                  mutationState: 'partial',
                }
              );
            }

            const expunged = await withTimeout(
              connection.messageDelete([uid], { uid: true }),
              'UID EXPUNGE'
            );

            // Verify old draft UID is gone AND new draft UID is still present.
            let oldStillPresent = false;
            let newStillPresent = false;
            for await (const msg of connection.fetch(
              [uid, stored.uid],
              { uid: true },
              { uid: true }
            )) {
              if (msg.uid === uid) oldStillPresent = true;
              if (msg.uid === stored.uid) newStillPresent = true;
            }

            if (!newStillPresent) {
              throw new MailError(
                `imap-mcp: verification failed — newly created draft UID ${stored.uid} was not found after cleanup.`,
                'DRAFT_VERIFICATION_FAILED',
                undefined,
                {
                  category: 'mailbox',
                  stage: 'update_draft_verify',
                  transient: false,
                  mailboxMutated: true,
                  mutationState: 'unknown',
                }
              );
            }

            previousDraftDeleted = expunged !== false && !oldStillPresent;
          },
          { retryOnConnectionError: false, stage: 'update_draft_cleanup' }
        );

        audit('update_draft', {
          mailbox: folder,
          previous_uid: uid,
          new_uid: stored.uid,
          uid_validity: stored.uidValidity,
          recipients: mergedTo.length + mergedCc.length + mergedBcc.length,
          attachments: finalAttachments.length,
          previous_draft_deleted: previousDraftDeleted,
        });

        return jsonResult({
          action: 'draft_updated',
          mailbox: folder,
          previous_uid: uid,
          uid: stored.uid,
          uid_validity: stored.uidValidity,
          message_id: messageId,
          recipients: [...mergedTo, ...mergedCc, ...mergedBcc],
          attachments: stored.verifiedAttachments,
          threading_preserved: threadingPreserved,
          previous_draft_deleted: previousDraftDeleted,
          verified: true,
          note: previousDraftDeleted
            ? 'The updated draft is stored and verified, and the previous draft was selectively removed. This server has no way to send mail; open the draft in your mail client to send it.'
            : 'The updated draft is stored and verified, but the previous draft UID could not be removed automatically. This server has no way to send mail.',
        });
      })
  );
}

function normalizeMailboxPath(path: string): string {
  const trimmed = path.trim();
  return trimmed.toUpperCase() === 'INBOX' ? 'INBOX' : trimmed;
}

function hasImapCapability(
  connection: ImapConnection,
  capability: string
): boolean {
  const target = capability.toUpperCase();
  for (const [key, value] of connection.capabilities.entries()) {
    if (key.toUpperCase() === target && value !== false) {
      return true;
    }
  }
  return false;
}

function formatEnvelopeSender(
  fromList: Array<{ name?: string; address?: string }> | undefined
): string {
  const first = fromList?.[0];
  if (first === undefined) return '(unknown sender)';
  const addr = first.address ? sanitizeText(first.address) : '';
  const name = first.name ? sanitizeText(first.name) : '';
  if (name !== '' && addr !== '') return `${name} <${addr}>`;
  if (addr !== '') return addr;
  if (name !== '') return name;
  return '(unknown sender)';
}

/**
 * Appends a built RFC 5322 draft to `folder` and verifies directly on the IMAP
 * server that the message exists with its UID, UIDVALIDITY, and every requested
 * attachment matching filename, MIME type, byte length, and SHA-256.
 */
async function appendAndVerifyDraft(
  client: ImapClient,
  folder: string,
  raw: Buffer,
  messageId: string,
  expectedAttachments: readonly ResolvedDraftAttachment[]
): Promise<{
  uid: number;
  uidValidity: string;
  verifiedAttachments: Array<{
    filename: string;
    mime_type: string;
    bytes: number;
    sha256: string;
    verified: boolean;
  }>;
}> {
  let appendedUid: number | undefined;
  let appendedUidValidity: string | undefined;

  await client.withConnection(
    async (connection) => {
      const appendRes = await withTimeout(
        connection.append(folder, raw, ['\\Draft', '\\Seen']),
        'APPEND'
      );
      if (appendRes === false) {
        throw new MailError(
          `imap-mcp: IMAP APPEND to "${folder}" returned failure.`,
          'APPEND_FAILED',
          undefined,
          {
            category: 'mailbox',
            stage: 'save_draft_append',
            transient: false,
            mailboxMutated: false,
            mutationState: 'none',
          }
        );
      }
      if (appendRes && typeof appendRes === 'object') {
        const obj = appendRes as {
          uid?: unknown;
          uidValidity?: unknown;
        };
        if (typeof obj.uid === 'number' && Number.isInteger(obj.uid) && obj.uid > 0) {
          appendedUid = obj.uid;
        }
        if (
          typeof obj.uidValidity === 'bigint' ||
          typeof obj.uidValidity === 'number' ||
          typeof obj.uidValidity === 'string'
        ) {
          appendedUidValidity = String(obj.uidValidity);
        }
      }
    },
    { retryOnConnectionError: false, stage: 'save_draft_append' }
  );

  // Verify the appended draft directly on the IMAP server.
  return client.withMailbox(
    folder,
    true,
    async (connection) => {
      const liveUidValidity =
        connection.mailbox !== false &&
        connection.mailbox.uidValidity !== undefined
          ? String(connection.mailbox.uidValidity)
          : appendedUidValidity ?? '';

      let targetUid = appendedUid;
      if (targetUid === undefined) {
        const matches = await client.search(connection, {
          header: { 'message-id': messageId },
        });
        if (matches.length > 0) {
          targetUid = Math.max(...matches);
        }
      }

      if (targetUid === undefined) {
        throw new MailError(
          `imap-mcp: draft was appended to "${folder}" but could not be located by UID or Message-ID for verification.`,
          'DRAFT_VERIFICATION_FAILED',
          undefined,
          {
            category: 'mailbox',
            stage: 'save_draft_verify',
            transient: false,
            mailboxMutated: 'unknown',
            mutationState: 'unknown',
          }
        );
      }

      let storedRaw: Buffer | undefined;
      for await (const msg of connection.fetch(
        [targetUid],
        { uid: true, flags: true, source: true },
        { uid: true }
      )) {
        if (msg.uid === targetUid && msg.source !== undefined) {
          storedRaw = Buffer.isBuffer(msg.source)
            ? msg.source
            : Buffer.from(msg.source);
        }
      }

      if (storedRaw === undefined) {
        throw new MailError(
          `imap-mcp: draft UID ${targetUid} could not be fetched from "${folder}" after APPEND.`,
          'DRAFT_VERIFICATION_FAILED',
          undefined,
          {
            category: 'mailbox',
            stage: 'save_draft_verify',
            transient: false,
            mailboxMutated: 'unknown',
            mutationState: 'unknown',
          }
        );
      }

      const parsedStored = await parseExistingDraft(storedRaw);
      const remainingStored = [...parsedStored.attachments];
      const verifiedAttachments: Array<{
        filename: string;
        mime_type: string;
        bytes: number;
        sha256: string;
        verified: boolean;
      }> = [];

      for (const expected of expectedAttachments) {
        const matchIdx = remainingStored.findIndex(
          (candidate) =>
            candidate.sha256 === expected.sha256 &&
            candidate.bytes === expected.bytes &&
            candidate.mimeType === expected.mimeType
        );
        if (matchIdx < 0) {
          throw new MailError(
            `imap-mcp: post-APPEND verification failed — expected attachment "${expected.filename}" (${expected.mimeType}, ${expected.bytes} bytes) was not found intact in stored draft UID ${targetUid}.`,
            'DRAFT_VERIFICATION_FAILED',
            undefined,
            {
              category: 'mailbox',
              stage: 'save_draft_verify',
              transient: false,
              mailboxMutated: true,
              mutationState: 'partial',
            }
          );
        }
        remainingStored.splice(matchIdx, 1);
        verifiedAttachments.push({
          filename: expected.filename,
          mime_type: expected.mimeType,
          bytes: expected.bytes,
          sha256: expected.sha256,
          verified: true,
        });
      }

      return {
        uid: targetUid,
        uidValidity: liveUidValidity,
        verifiedAttachments,
      };
    },
    { retryOnConnectionError: true, stage: 'save_draft_verify' }
  );
}

/**
 * Finds the Trash folder dynamically using the IMAP `\Trash` special-use flag.
 */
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

/**
 * Finds the Drafts folder.
 *
 * The `\Drafts` special-use flag is the right answer where the server reports
 * it, because folder names are localised — "Entwürfe", "Brouillons" — and
 * guessing wrong creates a stray folder rather than failing loudly.
 */
async function resolveDraftsMailbox(
  client: ImapClient,
  config: Config
): Promise<string> {
  if (config.imap.draftsMailbox !== undefined) {
    return config.imap.draftsMailbox;
  }
  const { mailboxes } = await client.listMailboxes();
  const found = mailboxes.find((box) => box.specialUse === '\\Drafts');
  if (found === undefined) {
    throw new ToolInputError(
      'imap-mcp: this account does not advertise a \\Drafts folder. Call ' +
        'list_mailboxes to find the right one and set IMAP_DRAFTS_MAILBOX to it.'
    );
  }
  return found.path;
}
