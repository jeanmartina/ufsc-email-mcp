import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  call,
  connect,
  connectModern,
  jsonOf,
  testConfig,
  textOf,
  tokenOf,
} from './harness.js';
import { FakeImap, message, type FakeMailbox } from './fake-imap.js';
import { PersistentConfirmationStore } from '../src/confirmation-store.js';
import { loadConfig } from '../src/config.js';
import { ImapClient } from '../src/imap.js';

function makeMailboxes(): FakeMailbox[] {
  return [
    {
      path: 'INBOX',
      specialUse: '\\Inbox',
      uidValidity: 1686332577n,
      messages: [
        message(101, {
          subject: 'Relatorio FEESC',
          messageId: '<msg-101@ufsc.br>',
        }),
        message(102, {
          subject: 'Convite Pesquisa',
          messageId: '<msg-102@ufsc.br>',
        }),
        message(103, {
          subject: 'Newsletter Promo',
          messageId: '<msg-103@example.com>',
        }),
        message(104, {
          subject: 'Keep Me Safe',
          messageId: '<msg-104@ufsc.br>',
        }),
      ],
    },
    {
      path: 'SPAM.Filtrados',
      uidValidity: 1402082932n,
      messages: [
        message(201, {
          subject: 'False Positive Important',
          messageId: '<msg-201@ufsc.br>',
        }),
        message(202, {
          subject: 'Real Spam 1',
          messageId: '<msg-202@spam.test>',
        }),
        message(203, {
          subject: 'Real Spam 2',
          messageId: '<msg-203@spam.test>',
        }),
      ],
    },
    {
      path: 'Drafts',
      specialUse: '\\Drafts',
      uidValidity: 1367328644n,
      messages: [
        message(301, {
          subject: 'Obsolete Draft',
          flags: new Set(['\\Draft', '\\Seen']),
          messageId: '<draft-301@ufsc.br>',
        }),
        message(302, {
          subject: 'Active Draft',
          flags: new Set(['\\Draft', '\\Seen']),
          messageId: '<draft-302@ufsc.br>',
        }),
      ],
    },
    { path: 'Trash', specialUse: '\\Trash', uidValidity: 9001n, messages: [] },
    { path: 'FEESC', uidValidity: 9002n, messages: [] },
    { path: 'Pesquisa', uidValidity: 9003n, messages: [] },
  ];
}

function parseErrorDetails(result: unknown): Record<string, unknown> {
  const txt = textOf(result as never);
  const marker = 'Error details: ';
  const idx = txt.lastIndexOf(marker);
  expect(idx).toBeGreaterThanOrEqual(0);
  return JSON.parse(txt.slice(idx + marker.length)) as Record<string, unknown>;
}

describe('Structured approval flow, elicitation classification, and ChatGPT automation profile', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ufsc-imap-v090-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  });

  it('supports service-scoped IMAP_ELICITATION=false without requiring global ELICITATION=false', () => {
    const cfgDefault = loadConfig({
      IMAP_HOST: 'imap.ufsc.br',
      IMAP_USER: 'docente@ufsc.br',
      IMAP_READ_ONLY: 'false',
    });
    expect(cfgDefault.elicitation).toBe(true);

    const cfgScopedOff = loadConfig({
      IMAP_HOST: 'imap.ufsc.br',
      IMAP_USER: 'docente@ufsc.br',
      IMAP_READ_ONLY: 'false',
      ELICITATION: 'true',
      IMAP_ELICITATION: 'false',
    });
    expect(cfgScopedOff.elicitation).toBe(false);

    const cfgGlobalOff = loadConfig({
      IMAP_HOST: 'imap.ufsc.br',
      IMAP_USER: 'docente@ufsc.br',
      IMAP_READ_ONLY: 'false',
      ELICITATION: 'false',
    });
    expect(cfgGlobalOff.elicitation).toBe(false);
  });

  it('uses two-step confirm_token without opening dialogs when ELICITATION=false even if client advertises elicitation', async () => {
    const store = new PersistentConfirmationStore(300_000, tempDir);
    const harness = await connect({
      config: { readOnly: false, elicitation: false },
      mailboxes: makeMailboxes(),
      elicit: 'decline', // would decline if a dialog were ever attempted!
      confirmations: store,
    });

    const prep = await call(harness.client, 'move_messages', {
      mailbox: 'INBOX',
      uids: [101],
      destination: 'FEESC',
      mark_as_read: true,
    });
    expect(harness.prompts).toHaveLength(0);
    const prepJson = jsonOf(prep) as Record<string, unknown>;
    expect(prepJson.status).toBe('confirmation_required');
    expect(prepJson.confirmation_mode).toBe('two_step_token');
    const token = tokenOf(prep);
    expect(token).toBeTruthy();

    const exec = await call(harness.client, 'move_messages', {
      mailbox: 'INBOX',
      uids: [101],
      destination: 'FEESC',
      mark_as_read: true,
      confirm_token: token,
    });
    expect(exec.isError).not.toBe(true);
    expect(jsonOf(exec)).toMatchObject({
      status: 'completed',
      action: 'moved',
      uids: [101],
    });
    expect(harness.prompts).toHaveLength(0);
    await harness.close();
  });

  it('falls back cleanly to two-step token when ELICITATION=true and client lacks elicitation support', async () => {
    const store = new PersistentConfirmationStore(300_000, tempDir);
    const harness = await connect({
      config: { readOnly: false, elicitation: true },
      mailboxes: makeMailboxes(),
      confirmations: store,
    });

    const prep = await call(harness.client, 'delete_messages', {
      mailbox: 'INBOX',
      uids: [103],
      permanent: false,
    });
    const prepJson = jsonOf(prep) as Record<string, unknown>;
    expect(prepJson.status).toBe('confirmation_required');
    expect(prepJson.confirmation_mode).toBe('two_step_token');
    expect(textOf(prep)).toContain('cannot ask the user directly');

    const exec = await call(harness.client, 'delete_messages', {
      mailbox: 'INBOX',
      uids: [103],
      permanent: false,
      confirm_token: tokenOf(prep),
    });
    expect(jsonOf(exec)).toMatchObject({
      action: 'moved_to_trash',
      destination: 'Trash',
      deleted_uids: [103],
    });
    await harness.close();
  });

  it('distinguishes explicit decline from cancel, timeout, and malformed transport responses (never misreporting them as user declined)', async () => {
    const harness = await connectModern({
      config: { readOnly: false, elicitation: true },
      mailboxes: makeMailboxes(),
    });

    // 1. Explicit decline -> APPROVAL_DECLINED, non-transient, contains "declined"
    const ask1 = await harness.del({ mailbox: 'INBOX', uids: [103], permanent: true });
    const resDecline = await harness.del(
      { mailbox: 'INBOX', uids: [103], permanent: true },
      {
        inputResponses: { confirm: { action: 'decline' } },
        requestState: ask1.requestState,
      }
    );
    expect(resDecline.isError).toBe(true);
    expect(textOf(resDecline as never)).toContain('the user declined');
    expect(parseErrorDetails(resDecline)).toMatchObject({
      error_type: 'APPROVAL_ERROR',
      category: 'approval',
      code: 'APPROVAL_DECLINED',
      transient: false,
      mailbox_mutated: false,
      details: { approval_outcome: 'declined_explicit' },
    });

    // 2. Host/client cancel -> APPROVAL_CANCELLED, transient, NOT "the user declined"
    const ask2 = await harness.del({ mailbox: 'INBOX', uids: [103], permanent: true });
    const resCancel = await harness.del(
      { mailbox: 'INBOX', uids: [103], permanent: true },
      {
        inputResponses: { confirm: { action: 'cancel' } },
        requestState: ask2.requestState,
      }
    );
    expect(resCancel.isError).toBe(true);
    expect(textOf(resCancel as never)).not.toContain('the user declined');
    expect(parseErrorDetails(resCancel)).toMatchObject({
      error_type: 'APPROVAL_ERROR',
      category: 'approval',
      code: 'APPROVAL_CANCELLED',
      transient: true,
      mailbox_mutated: false,
      details: { approval_outcome: 'cancelled' },
    });

    // 3. Timeout payload -> ELICITATION_TIMEOUT, transient, NOT "the user declined"
    const ask3 = await harness.del({ mailbox: 'INBOX', uids: [103], permanent: true });
    const resTimeout = await harness.del(
      { mailbox: 'INBOX', uids: [103], permanent: true },
      {
        inputResponses: { confirm: { timeout: true } },
        requestState: ask3.requestState,
      }
    );
    expect(resTimeout.isError).toBe(true);
    expect(textOf(resTimeout as never)).not.toContain('the user declined');
    expect(parseErrorDetails(resTimeout)).toMatchObject({
      error_type: 'APPROVAL_ERROR',
      category: 'approval',
      code: 'ELICITATION_TIMEOUT',
      transient: true,
      mailbox_mutated: false,
      details: { approval_outcome: 'elicitation_timeout' },
    });

    // 4. Malformed accept (missing boolean confirm) -> APPROVAL_TRANSPORT_ERROR
    const ask4 = await harness.del({ mailbox: 'INBOX', uids: [103], permanent: true });
    const resMalformed = await harness.del(
      { mailbox: 'INBOX', uids: [103], permanent: true },
      {
        inputResponses: { confirm: { action: 'accept', content: {} } },
        requestState: ask4.requestState,
      }
    );
    expect(resMalformed.isError).toBe(true);
    expect(textOf(resMalformed as never)).not.toContain('the user declined');
    expect(parseErrorDetails(resMalformed)).toMatchObject({
      error_type: 'APPROVAL_ERROR',
      category: 'approval',
      code: 'APPROVAL_TRANSPORT_ERROR',
      transient: true,
      mailbox_mutated: false,
      details: { approval_outcome: 'transport_error' },
    });

    // Zero IMAP deletions occurred across all four refusals/errors
    expect(harness.imap.calls.some((c) => c.name === 'messageDelete')).toBe(
      false
    );
    await harness.close();
  });

  it('persists confirmation tokens across distinct server instances and client reconnects, and rejects replay, expiry, invalid, and argument mismatch distinctly', async () => {
    const sharedImap = new FakeImap(makeMailboxes());

    // Session 1 prepares the move and disconnects
    const store1 = new PersistentConfirmationStore(300_000, tempDir);
    const harness1 = await connect({
      config: { readOnly: false, elicitation: false },
      imap: sharedImap,
      confirmations: store1,
    });
    const prep = await call(harness1.client, 'move_messages', {
      mailbox: 'INBOX',
      uids: [101],
      destination: 'FEESC',
    });
    const token = tokenOf(prep);
    await harness1.close();

    // Session 2 reconnects (new MCP server + new PersistentConfirmationStore pointing to same disk dir)
    const store2 = new PersistentConfirmationStore(300_000, tempDir);
    const harness2 = await connect({
      config: { readOnly: false, elicitation: false },
      imap: sharedImap,
      confirmations: store2,
    });

    // Argument mismatch (changed destination) -> CONFIRM_TOKEN_MISMATCH, does NOT consume valid token
    const mismatch = await call(harness2.client, 'move_messages', {
      mailbox: 'INBOX',
      uids: [101],
      destination: 'Pesquisa',
      confirm_token: token,
    });
    expect(mismatch.isError).toBe(true);
    expect(parseErrorDetails(mismatch)).toMatchObject({
      code: 'CONFIRM_TOKEN_MISMATCH',
      mailbox_mutated: false,
      details: { approval_outcome: 'token_arguments_mismatch' },
    });

    // Unknown token -> CONFIRM_TOKEN_INVALID
    const invalid = await call(harness2.client, 'move_messages', {
      mailbox: 'INBOX',
      uids: [101],
      destination: 'FEESC',
      confirm_token: 'deadbeef000000000000000000000000',
    });
    expect(invalid.isError).toBe(true);
    expect(parseErrorDetails(invalid)).toMatchObject({
      code: 'CONFIRM_TOKEN_INVALID',
      mailbox_mutated: false,
      details: { approval_outcome: 'token_invalid' },
    });

    // Original valid token still works across reconnect!
    const ok = await call(harness2.client, 'move_messages', {
      mailbox: 'INBOX',
      uids: [101],
      destination: 'FEESC',
      confirm_token: token,
    });
    expect(ok.isError).not.toBe(true);
    expect(jsonOf(ok)).toMatchObject({ status: 'completed', uids: [101] });

    // Replaying the same token -> CONFIRM_TOKEN_REPLAYED
    const replay = await call(harness2.client, 'move_messages', {
      mailbox: 'INBOX',
      uids: [101],
      destination: 'FEESC',
      confirm_token: token,
    });
    expect(replay.isError).toBe(true);
    expect(parseErrorDetails(replay)).toMatchObject({
      code: 'CONFIRM_TOKEN_REPLAYED',
      mailbox_mutated: false,
      details: { approval_outcome: 'token_replayed' },
    });
    await harness2.close();

    // Expired token -> CONFIRM_TOKEN_EXPIRED
    const shortStore = new PersistentConfirmationStore(20, tempDir);
    const harness3 = await connect({
      config: { readOnly: false, elicitation: false },
      imap: sharedImap,
      confirmations: shortStore,
    });
    const prepExp = await call(harness3.client, 'move_messages', {
      mailbox: 'INBOX',
      uids: [102],
      destination: 'Pesquisa',
    });
    const expToken = tokenOf(prepExp);
    await new Promise((r) => setTimeout(r, 40));
    const expired = await call(harness3.client, 'move_messages', {
      mailbox: 'INBOX',
      uids: [102],
      destination: 'Pesquisa',
      confirm_token: expToken,
    });
    expect(expired.isError).toBe(true);
    expect(parseErrorDetails(expired)).toMatchObject({
      code: 'CONFIRM_TOKEN_EXPIRED',
      transient: true,
      mailbox_mutated: false,
      details: { approval_outcome: 'token_expired' },
    });
    await harness3.close();
  });

  it('executes a consolidated heterogeneous batch (multi-folder move, spam recovery to INBOX, Trash delete, selective UIDPLUS permanent delete, draft deletion) under ONE immutable manifest and token', async () => {
    const store = new PersistentConfirmationStore(300_000, tempDir);
    const boxes = makeMailboxes();
    const imap = new FakeImap(boxes);
    const messagesIn = (boxPath: string) =>
      boxes.find((b) => b.path === boxPath)?.messages ?? [];
    const errLines: string[] = [];
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => {
        errLines.push(args.map(String).join(' '));
      });

    const baseCfg = testConfig({ readOnly: false, elicitation: false });
    const harness = await connect({
      config: {
        ...baseCfg,
        imap: { ...baseCfg.imap, user: 'jean.martina@ufsc.br' },
      },
      imap,
      confirmations: store,
    });

    const operations = [
      // 1. Spam recovery to INBOX (keep unread)
      {
        type: 'move' as const,
        mailbox: 'SPAM.Filtrados',
        uids: [201],
        destination: 'INBOX',
        mark_as_read: false,
      },
      // 2. Multi-folder filing from INBOX (mark as read)
      {
        type: 'move' as const,
        mailbox: 'INBOX',
        uids: [101],
        destination: 'FEESC',
        mark_as_read: true,
      },
      {
        type: 'move' as const,
        mailbox: 'INBOX',
        uids: [102],
        destination: 'Pesquisa',
        mark_as_read: true,
      },
      // 3. Delete to Trash (permanent=false)
      {
        type: 'delete' as const,
        mailbox: 'INBOX',
        uids: [103],
        permanent: false,
      },
      // 4. Selective permanent delete in SPAM.Filtrados (UIDPLUS)
      {
        type: 'delete' as const,
        mailbox: 'SPAM.Filtrados',
        uids: [202, 203],
        permanent: true,
      },
      // 5. Obsolete draft removal (leaving active draft 302 untouched!)
      {
        type: 'delete' as const,
        mailbox: 'Drafts',
        uids: [301],
        permanent: true,
      },
    ];

    // Phase 1: prepare
    const prep = await call(harness.client, 'batch_mailbox_operations', {
      operations,
    });
    const prepJson = jsonOf(prep) as Record<string, any>;
    expect(prepJson.status).toBe('confirmation_required');
    expect(prepJson.confirmation_mode).toBe('two_step_token');
    expect(prepJson.manifest_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(prepJson.operation_summary.operations_count).toBe(6);
    expect(prepJson.operation_summary.includes_permanent_delete).toBe(true);
    const token = prepJson.confirm_token as string;
    expect(token).toBeTruthy();

    // Tampering with ANY part of the manifest (e.g. adding UID 104) invalidates the token
    const tamperedOps = operations.map((op, i) =>
      i === 3 ? { ...op, uids: [103, 104] } : op
    );
    const tampered = await call(harness.client, 'batch_mailbox_operations', {
      operations: tamperedOps,
      confirm_token: token,
    });
    expect(tampered.isError).toBe(true);
    expect(parseErrorDetails(tampered)).toMatchObject({
      code: 'CONFIRM_TOKEN_MISMATCH',
      mailbox_mutated: false,
    });

    // Phase 2: execute with exact manifest and token
    const exec = await call(harness.client, 'batch_mailbox_operations', {
      operations,
      confirm_token: token,
    });
    expect(exec.isError).not.toBe(true);
    const execJson = jsonOf(exec) as Record<string, any>;
    expect(execJson.status).toBe('completed');
    expect(execJson.manifest_hash).toBe(prepJson.manifest_hash);
    expect(execJson.verified).toBe(true);
    expect(execJson.mutation_state).toBe('complete');
    expect(execJson.totals).toMatchObject({
      operations_total: 6,
      operations_succeeded: 6,
      operations_failed: 0,
      uids_succeeded: 7,
    });

    // Verify real IMAP state:
    // - INBOX keeps 104 + rescued 201 (and no 101/102/103)
    const inboxSubjects = messagesIn('INBOX').map((m) => m.subject);
    expect(inboxSubjects).toContain('Keep Me Safe');
    expect(inboxSubjects).toContain('False Positive Important');
    expect(inboxSubjects).not.toContain('Relatorio FEESC');
    expect(inboxSubjects).not.toContain('Newsletter Promo');
    // - FEESC, Pesquisa, Trash received their exact messages
    expect(messagesIn('FEESC').map((m) => m.subject)).toEqual([
      'Relatorio FEESC',
    ]);
    expect(messagesIn('Pesquisa').map((m) => m.subject)).toEqual([
      'Convite Pesquisa',
    ]);
    expect(messagesIn('Trash').map((m) => m.subject)).toEqual([
      'Newsletter Promo',
    ]);
    // - SPAM.Filtrados is now empty
    expect(messagesIn('SPAM.Filtrados')).toHaveLength(0);
    // - Drafts removed 301 and preserved 302!
    expect(messagesIn('Drafts').map((m) => m.uid)).toEqual([302]);

    // Privacy check: stderr logs never contain the raw token or message subjects
    const allLogs = errLines.join('\n');
    expect(allLogs).toContain('imap-mcp approval');
    expect(allLogs).not.toContain(token);
    expect(allLogs).not.toContain('Relatorio FEESC');
    expect(allLogs).not.toContain('False Positive Important');

    spy.mockRestore();
    await harness.close();
  });

  it('aborts batch_mailbox_operations safely when UIDVALIDITY changes between prepare and confirm or when UIDPLUS is missing', async () => {
    // 1. UIDVALIDITY drift
    const store = new PersistentConfirmationStore(300_000, tempDir);
    const boxes = makeMailboxes();
    const imap = new FakeImap(boxes);
    const harness = await connect({
      config: { readOnly: false, elicitation: false },
      imap,
      confirmations: store,
    });

    const ops = [
      {
        type: 'move' as const,
        mailbox: 'INBOX',
        uids: [101],
        destination: 'FEESC',
      },
    ];
    const prep = await call(harness.client, 'batch_mailbox_operations', {
      operations: ops,
    });
    const token = tokenOf(prep);

    // Mutate INBOX UIDVALIDITY before execution
    boxes[0]!.uidValidity = 9999999999n;

    const exec = await call(harness.client, 'batch_mailbox_operations', {
      operations: ops,
      confirm_token: token,
    });
    expect(exec.isError).toBe(true);
    expect(parseErrorDetails(exec)).toMatchObject({
      code: 'UIDVALIDITY_CHANGED',
      mailbox_mutated: false,
    });
    expect(boxes[0]!.messages.some((m) => m.uid === 101)).toBe(true);
    await harness.close();

    // 2. Missing UIDPLUS refuses permanent delete safely without touching mailbox
    const boxesNoUidplus = makeMailboxes();
    const imapNoUidplus = new FakeImap(boxesNoUidplus);
    imapNoUidplus.capabilities.delete('UIDPLUS');
    const harnessNoUidplus = await connect({
      config: { readOnly: false, elicitation: false },
      imap: imapNoUidplus,
      confirmations: new PersistentConfirmationStore(300_000, tempDir),
    });
    const noUidplusRes = await call(
      harnessNoUidplus.client,
      'batch_mailbox_operations',
      {
        operations: [
          {
            type: 'delete',
            mailbox: 'SPAM.Filtrados',
            uids: [202],
            permanent: true,
          },
        ],
      }
    );
    expect(noUidplusRes.isError).toBe(true);
    expect(parseErrorDetails(noUidplusRes)).toMatchObject({
      code: 'UIDPLUS_UNSUPPORTED',
      mailbox_mutated: false,
    });
    expect(
      boxesNoUidplus.find((b) => b.path === 'SPAM.Filtrados')?.messages
    ).toHaveLength(3);
    await harnessNoUidplus.close();
  });

  it('reconciles partial failures cleanly without blind retry when a batch move drops with ECONNRESET', async () => {
    const imap = new FakeImap(makeMailboxes());
    let moveAttempts = 0;
    const origMove = imap.messageMove.bind(imap);
    imap.messageMove = async (range, dest, opts) => {
      moveAttempts++;
      if (dest === 'Pesquisa') {
        // Simulate: IMAP server actually performed the move, then TCP dropped before reply!
        await origMove(range, dest, opts);
        const err = new Error('read ECONNRESET') as Error & { code?: string };
        err.code = 'ECONNRESET';
        throw err;
      }
      return origMove(range, dest, opts);
    };

    const store = new PersistentConfirmationStore(300_000, tempDir);
    const config = loadConfig({
      IMAP_HOST: 'imap.ufsc.br',
      IMAP_USER: 'docente@ufsc.br',
      IMAP_PASSWORD: 'secret',
      IMAP_READ_ONLY: 'false',
      ELICITATION: 'false',
    });
    const client = new ImapClient(config, () => imap as never);
    const harness = await connect({
      config: { readOnly: false, elicitation: false },
      imapClient: client,
      confirmations: store,
    });

    const ops = [
      { type: 'move' as const, mailbox: 'INBOX', uids: [101], destination: 'FEESC' },
      { type: 'move' as const, mailbox: 'INBOX', uids: [102], destination: 'Pesquisa' },
    ];
    const prep = await call(harness.client, 'batch_mailbox_operations', {
      operations: ops,
    });
    const exec = await call(harness.client, 'batch_mailbox_operations', {
      operations: ops,
      confirm_token: tokenOf(prep),
    });

    expect(exec.isError).not.toBe(true);
    // Must NEVER blindly retry the interrupted write!
    expect(moveAttempts).toBe(2);
    const execJson = jsonOf(exec) as Record<string, any>;
    expect(execJson.status).toBe('partial');
    expect(execJson.operations[0]).toMatchObject({
      status: 'completed',
      succeeded_uids: [101],
    });
    expect(execJson.operations[1]).toMatchObject({
      succeeded_uids: [102], // reconciled via Message-ID in destination!
      still_in_source_uids: [],
      unknown_state_uids: [],
      reconciliation: { attempted: true, succeeded: true },
    });
    await harness.close();
  });

  it('exposes version, commit, SDK version, and effective confirmation mode in get_server_info', async () => {
    const harness = await connect({
      config: { readOnly: false, elicitation: false },
      mailboxes: makeMailboxes(),
    });
    const info = jsonOf(await call(harness.client, 'get_server_info', {})) as Record<
      string,
      any
    >;
    expect(info.server_version).toBe('0.9.0');
    expect(typeof info.build_commit).toBe('string');
    expect(typeof info.sdk_version).toBe('string');
    expect(info.confirmation).toMatchObject({
      elicitation_enabled: false,
      effective_mode: 'two_step_token',
      token_ttl_seconds: 300,
      persistent_store: true,
      batch_operations_supported: true,
    });
    await harness.close();
  });
});
