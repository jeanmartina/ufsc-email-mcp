import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildCanonicalDeleteResourceKey,
  PersistentConfirmationStore,
} from '../src/confirmation-store.js';
import { buildDraftWithMeta, parseExistingDraft } from '../src/draft.js';
import { cleanupAllTempFiles, materializeTempFile } from '../src/temp-store.js';

import { call, connect, defaultMailboxes, jsonOf, textOf, tokenOf } from './harness.js';
import { message, type FakeMailbox } from './fake-imap.js';

const writeConfig = { readOnly: false };

afterEach(async () => {
  await cleanupAllTempFiles();
  vi.restoreAllMocks();
});

describe('delete_messages — Trash mode (permanent=false default)', () => {
  it('defaults to permanent=false, dynamically resolves localized \\Trash, previews, moves, and verifies per UID', async () => {
    const mailboxes: FakeMailbox[] = [
      {
        path: 'INBOX',
        specialUse: '\\Inbox',
        uidValidity: 4242,
        messages: [
          message(10, {
            subject: 'Keep me',
            from: { name: 'Bob', address: 'bob@example.net' },
          }),
          message(11, {
            subject: 'Trash me',
            from: { name: 'Alice', address: 'alice@example.net' },
          }),
        ],
      },
      { path: 'Lixeira', specialUse: '\\Trash', uidValidity: 99, messages: [] },
    ];
    const harness = await connect({ config: writeConfig, mailboxes });

    // Phase 1: non-destructive preview
    const first = await call(harness.client, 'delete_messages', {
      mailbox: 'INBOX',
      uids: [11, 999],
    });
    const preview = jsonOf(first) as {
      status: string;
      confirm_token: string;
      expires_in_seconds: number;
      operation_summary: {
        permanent: boolean;
        mailbox: string;
        destination: string;
        uid_validity: string;
        requested_count: number;
        found_count: number;
        not_found_count: number;
        found_uids: number[];
        not_found_uids: number[];
      };
      preview: Array<{ uid: number; from: string; subject: string }>;
    };
    expect(preview.status).toBe('confirmation_required');
    expect(preview.expires_in_seconds).toBe(300);
    expect(preview.operation_summary).toMatchObject({
      permanent: false,
      mailbox: 'INBOX',
      destination: 'Lixeira',
      uid_validity: '4242',
      requested_count: 2,
      found_count: 1,
      not_found_count: 1,
      found_uids: [11],
      not_found_uids: [999],
    });
    expect(preview.preview).toEqual([
      { uid: 11, from: 'Alice <alice@example.net>', subject: 'Trash me' },
    ]);
    // Must not have mutated IMAP yet
    expect(harness.imap.calls.some((c) => c.name === 'messageMove')).toBe(false);
    expect(harness.imap.calls.some((c) => c.name === 'messageDelete')).toBe(false);

    // Phase 2: confirm with exact token
    const second = await call(harness.client, 'delete_messages', {
      mailbox: 'INBOX',
      uids: [11, 999],
      confirm_token: preview.confirm_token,
    });
    expect(second.isError).not.toBe(true);
    const result = jsonOf(second) as {
      action: string;
      permanent: boolean;
      destination: string;
      uid_validity: string;
      deleted_uids: number[];
      not_found_uids: number[];
      verified: boolean;
      results: Array<{ uid: number; status: string; final_state: string; verified: boolean }>;
    };
    expect(result).toMatchObject({
      action: 'moved_to_trash',
      permanent: false,
      destination: 'Lixeira',
      uid_validity: '4242',
      deleted_uids: [11],
      not_found_uids: [999],
      verified: true,
    });
    expect(result.results).toEqual([
      expect.objectContaining({
        uid: 11,
        status: 'moved_to_trash',
        final_state: 'in_trash',
        verified: true,
      }),
      expect.objectContaining({
        uid: 999,
        status: 'not_found',
        final_state: 'not_found',
        verified: true,
      }),
    ]);

    // Unselected UID 10 remains untouched in INBOX; UID 11 is now in Lixeira
    expect(mailboxes[0]!.messages.map((m) => m.uid)).toEqual([10]);
    expect(mailboxes[1]!.messages.map((m) => m.uid)).toEqual([11]);
    await harness.close();
  });

  it('fails safely without mutating when \\Trash is not advertised', async () => {
    const mailboxes: FakeMailbox[] = [
      { path: 'INBOX', messages: [message(1)] },
    ];
    const harness = await connect({ config: writeConfig, mailboxes });
    const res = await call(harness.client, 'delete_messages', { uids: [1] });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('\\Trash');
    expect(mailboxes[0]!.messages.map((m) => m.uid)).toEqual([1]);
    await harness.close();
  });

  it('refuses permanent=false when source mailbox is already \\Trash', async () => {
    const mailboxes: FakeMailbox[] = [
      { path: 'Trash', specialUse: '\\Trash', messages: [message(5)] },
    ];
    const harness = await connect({ config: writeConfig, mailboxes });
    const res = await call(harness.client, 'delete_messages', {
      mailbox: 'Trash',
      uids: [5],
      permanent: false,
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('permanent=true');
    expect(mailboxes[0]!.messages.map((m) => m.uid)).toEqual([5]);
    await harness.close();
  });
});

describe('delete_messages — Selective permanent deletion (UIDPLUS)', () => {
  it('fails safely without modifying messages when server lacks UIDPLUS', async () => {
    const mailboxes = defaultMailboxes();
    const harness = await connect({ config: writeConfig, mailboxes });
    harness.imap.capabilities.delete('UIDPLUS');

    const res = await call(harness.client, 'delete_messages', {
      mailbox: 'INBOX',
      uids: [2],
      permanent: true,
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('UIDPLUS');
    expect(harness.imap.calls.some((c) => c.name === 'messageFlagsAdd')).toBe(false);
    expect(harness.imap.calls.some((c) => c.name === 'messageDelete')).toBe(false);
    expect(mailboxes[0]!.messages.map((m) => m.uid)).toEqual([1, 2, 3]);
    await harness.close();
  });

  it('selectively expunges ONLY requested UIDs and preserves unselected messages even if already flagged \\Deleted', async () => {
    const mailboxes: FakeMailbox[] = [
      {
        path: 'INBOX',
        specialUse: '\\Inbox',
        uidValidity: 777,
        messages: [
          message(1, { flags: new Set(['\\Deleted']), subject: 'Previously marked deleted — MUST survive' }),
          message(2, { subject: 'Target A' }),
          message(3, { subject: 'Unselected normal' }),
          message(4, { subject: 'Target B' }),
        ],
      },
      { path: 'Trash', specialUse: '\\Trash', messages: [] },
    ];
    const harness = await connect({ config: writeConfig, mailboxes });

    const first = await call(harness.client, 'delete_messages', {
      mailbox: 'INBOX',
      uids: [4, 2, 2], // intentionally unsorted & duplicated
      permanent: true,
    });
    const token = tokenOf(first);

    const second = await call(harness.client, 'delete_messages', {
      mailbox: 'INBOX',
      uids: [2, 4],
      permanent: true,
      confirm_token: token,
    });
    expect(second.isError).not.toBe(true);
    const body = jsonOf(second) as {
      action: string;
      permanent: boolean;
      deleted_uids: number[];
      verified: boolean;
      results: Array<{ uid: number; status: string; final_state: string }>;
    };
    expect(body).toMatchObject({
      action: 'deleted',
      permanent: true,
      deleted_uids: [2, 4],
      verified: true,
    });
    expect(body.results).toEqual([
      expect.objectContaining({ uid: 2, status: 'deleted', final_state: 'expunged' }),
      expect.objectContaining({ uid: 4, status: 'deleted', final_state: 'expunged' }),
    ]);

    // Verify UID-mode call was used exclusively on [2, 4]
    const deleteCall = harness.imap.calls.find((c) => c.name === 'messageDelete');
    expect(deleteCall).toBeDefined();
    expect(deleteCall?.args[0]).toEqual([2, 4]);
    expect(deleteCall?.args[1]).toEqual({ uid: true });

    // UID 1 (even with \Deleted flag!) and UID 3 MUST remain untouched
    expect(mailboxes[0]!.messages.map((m) => m.uid)).toEqual([1, 3]);
    expect(mailboxes[0]!.messages[0]!.flags.has('\\Deleted')).toBe(true);
    await harness.close();
  });

  it('reports per-UID failure when IMAP fails to expunge a UID', async () => {
    const mailboxes: FakeMailbox[] = [
      {
        path: 'INBOX',
        uidValidity: 100,
        messages: [message(10), message(20)],
      },
    ];
    const harness = await connect({ config: writeConfig, mailboxes });
    const first = await call(harness.client, 'delete_messages', {
      uids: [10, 20],
      permanent: true,
    });
    harness.imap.failDeleteForUids = new Set([20]);
    const second = await call(harness.client, 'delete_messages', {
      uids: [10, 20],
      permanent: true,
      confirm_token: tokenOf(first),
    });
    const body = jsonOf(second) as {
      status: string;
      deleted_uids: number[];
      failed_uids: number[];
      results: Array<{ uid: number; status: string; final_state: string }>;
    };
    expect(body.status).toBe('partial_failure');
    expect(body.deleted_uids).toEqual([10]);
    expect(body.failed_uids).toEqual([20]);
    expect(body.results).toEqual([
      expect.objectContaining({ uid: 10, status: 'deleted', final_state: 'expunged' }),
      expect.objectContaining({ uid: 20, status: 'failed', final_state: 'still_present' }),
    ]);
    await harness.close();
  });
});

describe('delete_messages — Confirmation token binding, expiry, UIDVALIDITY, and audit safety', () => {
  it('rejects changing permanent flag from false to true with the same token', async () => {
    const harness = await connect({ config: writeConfig });
    const first = await call(harness.client, 'delete_messages', {
      mailbox: 'INBOX',
      uids: [2],
      permanent: false,
    });
    const token = tokenOf(first);

    const tampered = await call(harness.client, 'delete_messages', {
      mailbox: 'INBOX',
      uids: [2],
      permanent: true,
      confirm_token: token,
    });
    expect(tampered.isError).toBe(true);
    expect(textOf(tampered)).toContain('invalid, expired');
    expect(harness.imap.calls.some((c) => c.name === 'messageDelete')).toBe(false);
    await harness.close();
  });

  it('aborts with UIDVALIDITY_CHANGED when UIDVALIDITY changes between prepare and confirm', async () => {
    const mailboxes = defaultMailboxes();
    mailboxes[0]!.uidValidity = 1001;
    const tempDir = mkdtempSync(join(tmpdir(), 'ufsc-del-tok-'));
    try {
      const store = new PersistentConfirmationStore(5 * 60 * 1000, tempDir);
      const harness = await connect({
        config: writeConfig,
        mailboxes,
        confirmations: store,
      });

      const first = await call(harness.client, 'delete_messages', {
        mailbox: 'INBOX',
        uids: [2],
        permanent: true,
      });
      const token = tokenOf(first);

      // Simulate mailbox rebuild changing UIDVALIDITY
      mailboxes[0]!.uidValidity = 2002;

      const second = await call(harness.client, 'delete_messages', {
        mailbox: 'INBOX',
        uids: [2],
        permanent: true,
        confirm_token: token,
      });
      expect(second.isError).toBe(true);
      expect(textOf(second)).toContain('UIDVALIDITY');
      expect(harness.imap.calls.some((c) => c.name === 'messageDelete')).toBe(false);
      expect(mailboxes[0]!.messages.map((m) => m.uid)).toEqual([1, 2, 3]);
      await harness.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('binds account identity into the canonical delete resource key', () => {
    const keyA = buildCanonicalDeleteResourceKey({
      account: 'alice@ufsc.br',
      mailbox: 'inbox',
      uidValidity: '500',
      uids: [3, 1, 3],
      permanent: true,
    });
    const keyB = buildCanonicalDeleteResourceKey({
      account: 'bob@ufsc.br',
      mailbox: 'INBOX',
      uidValidity: '500',
      uids: [1, 3],
      permanent: true,
    });
    const keyANormalized = buildCanonicalDeleteResourceKey({
      account: 'ALICE@ufsc.br',
      mailbox: 'INBOX',
      uidValidity: '500',
      uids: [1, 3],
      permanent: true,
    });
    expect(keyA).toBe(keyANormalized);
    expect(keyA).not.toBe(keyB);
  });

  it('enforces 5-minute TTL expiry on delete confirmation tokens', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ufsc-del-exp-'));
    try {
      // 1 ms TTL to simulate expiration cleanly
      const store = new PersistentConfirmationStore(1, tempDir);
      const harness = await connect({
        config: writeConfig,
        confirmations: store,
      });
      const first = await call(harness.client, 'delete_messages', {
        uids: [2],
        permanent: true,
      });
      const token = tokenOf(first);
      await new Promise((r) => setTimeout(r, 20));
      const second = await call(harness.client, 'delete_messages', {
        uids: [2],
        permanent: true,
        confirm_token: token,
      });
      expect(second.isError).toBe(true);
      expect(textOf(second)).toContain('invalid, expired');
      expect(harness.imap.calls.some((c) => c.name === 'messageDelete')).toBe(false);
      await harness.close();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('audits deletions without leaking credentials, confirm_token, subjects, or senders', async () => {
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    const mailboxes: FakeMailbox[] = [
      {
        path: 'INBOX',
        uidValidity: 88,
        messages: [
          message(7, {
            subject: 'TopSecretSubjectXYZ',
            from: { name: 'ConfidentialSender', address: 'secret@example.net' },
          }),
        ],
      },
    ];
    const harness = await connect({ config: writeConfig, mailboxes });
    const first = await call(harness.client, 'delete_messages', {
      uids: [7],
      permanent: true,
    });
    const token = tokenOf(first);
    await call(harness.client, 'delete_messages', {
      uids: [7],
      permanent: true,
      confirm_token: token,
    });
    await harness.close();
    spy.mockRestore();

    const auditLine = lines.find((l) => l.includes('imap-mcp audit'));
    expect(auditLine).toBeDefined();
    expect(auditLine).toContain('delete_messages');
    expect(auditLine).toContain('uids=[7]');
    expect(auditLine).not.toContain(token);
    expect(auditLine).not.toContain('secret');
    expect(auditLine).not.toContain('TopSecretSubjectXYZ');
    expect(auditLine).not.toContain('ConfidentialSender');
  });
});

describe('save_draft — Attachments, MIME multipart/mixed, threading, and verification', () => {
  it('saves a multipart/mixed draft with both materialized MCP temp_token and inline base64 attachments, preserves In-Reply-To/References, verifies on IMAP, and returns UID + UIDVALIDITY', async () => {
    const mailboxes = defaultMailboxes();
    mailboxes[0]!.messages.push(
      message(50, {
        subject: 'Original thread',
        messageId: '<orig-50@example.net>',
        headers: ['References: <root-1@example.net>'],
      })
    );
    mailboxes[2]!.uidValidity = 31337;

    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'utf-8');
    const staged = await materializeTempFile({
      bytes: pdfBytes,
      filename: 'relatorio.pdf',
      mimeType: 'application/pdf',
      ttlSeconds: 300,
    });

    const csvBytes = Buffer.from('col1,col2\n1,2\n', 'utf-8');

    const harness = await connect({ config: writeConfig, mailboxes });
    const res = await call(harness.client, 'save_draft', {
      to: ['anna@example.net'],
      cc: ['bob@example.net'],
      subject: 'Re: Original thread',
      body: 'Segue anexo solicitado.',
      reply_to_uid: 50,
      mailbox: 'INBOX',
      attachments: [
        { temp_token: staged.token },
        {
          filename: 'dados.csv',
          mime_type: 'text/csv',
          content_base64: csvBytes.toString('base64'),
        },
      ],
    });
    expect(res.isError).not.toBe(true);
    const out = jsonOf(res) as {
      action: string;
      mailbox: string;
      uid: number;
      uid_validity: string;
      verified: boolean;
      attachments: Array<{ filename: string; mime_type: string; bytes: number; verified: boolean }>;
    };
    expect(out).toMatchObject({
      action: 'draft_saved',
      mailbox: 'Drafts',
      uid_validity: '31337',
      verified: true,
    });
    expect(out.uid).toBeGreaterThan(0);
    expect(out.attachments).toHaveLength(2);
    expect(out.attachments[0]).toMatchObject({
      filename: 'relatorio.pdf',
      mime_type: 'application/pdf',
      bytes: pdfBytes.length,
      verified: true,
    });
    expect(out.attachments[1]).toMatchObject({
      filename: 'dados.csv',
      mime_type: 'text/csv',
      bytes: csvBytes.length,
      verified: true,
    });

    // Inspect raw RFC 5322 MIME stored on IMAP
    const raw = harness.imap.appended[0]!.content;
    expect(raw.toString('utf-8')).toContain('Content-Type: multipart/mixed;');
    const parsed = await parseExistingDraft(raw);
    expect(parsed.inReplyTo).toBe('<orig-50@example.net>');
    expect(parsed.references).toEqual(['<root-1@example.net>', '<orig-50@example.net>']);
    expect(parsed.body).toContain('Segue anexo solicitado.');
    expect(parsed.attachments).toHaveLength(2);
    expect(parsed.attachments[0]!.content.equals(pdfBytes)).toBe(true);
    expect(parsed.attachments[1]!.content.equals(csvBytes)).toBe(true);

    await harness.close();
  });

  it('accepts authorized download_dir reference and blocks traversal or symlink escape', async () => {
    const dlDir = mkdtempSync(join(tmpdir(), 'ufsc-dl-auth-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'ufsc-dl-out-'));
    try {
      const okFile = join(dlDir, 'notes.txt');
      writeFileSync(okFile, 'Authorized note content');
      const secretFile = join(outsideDir, 'secret.txt');
      writeFileSync(secretFile, 'DO NOT READ');
      symlinkSync(secretFile, join(dlDir, 'escape.txt'));

      const harness = await connect({
        config: {
          readOnly: false,
          imap: { downloadDir: dlDir } as never,
        },
      });

      const okRes = await call(harness.client, 'save_draft', {
        to: ['anna@example.net'],
        subject: 'Authorized file',
        body: 'Attached.',
        attachments: [{ download_filename: 'notes.txt' }],
      });
      expect(okRes.isError).not.toBe(true);

      const travRes = await call(harness.client, 'save_draft', {
        to: ['anna@example.net'],
        subject: 'Traversal',
        body: 'No.',
        attachments: [{ download_filename: '../secret.txt' }],
      });
      expect(travRes.isError).toBe(true);

      const symRes = await call(harness.client, 'save_draft', {
        to: ['anna@example.net'],
        subject: 'Symlink escape',
        body: 'No.',
        attachments: [{ download_filename: 'escape.txt' }],
      });
      expect(symRes.isError).toBe(true);
      expect(textOf(symRes)).toContain('outside IMAP_DOWNLOAD_DIR');

      await harness.close();
    } finally {
      rmSync(dlDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('refuses arbitrary server paths, external URLs, executables, disguised magic bytes, and size limit violations', async () => {
    const harness = await connect({
      config: {
        readOnly: false,
        imap: {
          maxDraftAttachmentBytes: 64,
          maxDraftTotalAttachmentBytes: 100,
          maxDraftAttachments: 2,
        } as never,
      },
    });

    // Arbitrary server path
    const pathRes = await call(harness.client, 'save_draft', {
      to: ['a@example.net'],
      subject: 'Path test',
      body: 'Body',
      attachments: [{ file_path: '/etc/passwd' }],
    });
    expect(pathRes.isError).toBe(true);
    expect(textOf(pathRes)).toContain('forbidden');

    // Arbitrary external URL
    const urlRes = await call(harness.client, 'save_draft', {
      to: ['a@example.net'],
      subject: 'URL test',
      body: 'Body',
      attachments: [{ url: 'https://attacker.example/file.pdf' }],
    });
    expect(urlRes.isError).toBe(true);
    expect(textOf(urlRes)).toContain('forbidden');

    // Executable extension
    const exeRes = await call(harness.client, 'save_draft', {
      to: ['a@example.net'],
      subject: 'Exe test',
      body: 'Body',
      attachments: [
        {
          filename: 'script.sh',
          mime_type: 'text/plain',
          content_base64: Buffer.from('echo hi').toString('base64'),
        },
      ],
    });
    expect(exeRes.isError).toBe(true);
    expect(textOf(exeRes)).toContain('executable');

    // Disguised ELF magic bytes renamed to .txt
    const elfRes = await call(harness.client, 'save_draft', {
      to: ['a@example.net'],
      subject: 'ELF test',
      body: 'Body',
      attachments: [
        {
          filename: 'harmless.txt',
          mime_type: 'text/plain',
          content_base64: Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]).toString('base64'),
        },
      ],
    });
    expect(elfRes.isError).toBe(true);
    expect(textOf(elfRes)).toContain('executable format');

    // Single attachment over limit (> 64 bytes)
    const bigRes = await call(harness.client, 'save_draft', {
      to: ['a@example.net'],
      subject: 'Big test',
      body: 'Body',
      attachments: [
        {
          filename: 'big.txt',
          mime_type: 'text/plain',
          content_base64: Buffer.from('A'.repeat(80)).toString('base64'),
        },
      ],
    });
    expect(bigRes.isError).toBe(true);
    expect(textOf(bigRes)).toContain('per-attachment size limit');

    // Aggregate over limit (60 + 60 = 120 > 100 bytes)
    const aggRes = await call(harness.client, 'save_draft', {
      to: ['a@example.net'],
      subject: 'Aggregate test',
      body: 'Body',
      attachments: [
        {
          filename: 'a.txt',
          mime_type: 'text/plain',
          content_base64: Buffer.from('A'.repeat(60)).toString('base64'),
        },
        {
          filename: 'b.txt',
          mime_type: 'text/plain',
          content_base64: Buffer.from('B'.repeat(60)).toString('base64'),
        },
      ],
    });
    expect(aggRes.isError).toBe(true);
    expect(textOf(aggRes)).toContain('aggregate limit');

    expect(harness.imap.appended).toHaveLength(0);
    await harness.close();
  });

  it('fails explicitly if post-APPEND verification detects missing attachment', async () => {
    const harness = await connect({ config: writeConfig });
    harness.imap.corruptNextAppend = true;

    const res = await call(harness.client, 'save_draft', {
      to: ['anna@example.net'],
      subject: 'Verify fail',
      body: 'Body',
      attachments: [
        {
          filename: 'doc.txt',
          mime_type: 'text/plain',
          content_base64: Buffer.from('hello').toString('base64'),
        },
      ],
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('verification failed');
    await harness.close();
  });
});

describe('update_draft — Safe replacement preserving previous draft on failure', () => {
  it('updates body and appends an attachment while preserving recipients, threading, existing attachment, and other drafts', async () => {
    const mailboxes = defaultMailboxes();
    mailboxes[2]!.uidValidity = 555;
    const otherDraft = buildDraftWithMeta({
      from: 'me@example.net',
      to: ['other@example.net'],
      subject: 'Other unrelated draft',
      body: 'Do not touch me',
    });
    mailboxes[2]!.messages.push({
      uid: 700,
      flags: new Set(['\\Draft', '\\Seen', '\\Deleted']),
      subject: 'Other unrelated draft',
      from: { address: 'me@example.net' },
      to: [{ address: 'other@example.net' }],
      date: new Date('2026-08-26T10:00:00Z'),
      body: '',
      messageId: otherDraft.messageId,
      rawSource: otherDraft.raw,
    });

    const harness = await connect({ config: writeConfig, mailboxes });

    // Create initial draft with 1 attachment and threading
    mailboxes[0]!.messages.push(
      message(60, {
        subject: 'Thread Root',
        messageId: '<thread-60@example.net>',
      })
    );
    const created = jsonOf(
      await call(harness.client, 'save_draft', {
        to: ['anna@example.net'],
        cc: ['carol@example.net'],
        subject: 'Re: Thread Root',
        body: 'Version 1',
        reply_to_uid: 60,
        mailbox: 'INBOX',
        attachments: [
          {
            filename: 'v1.txt',
            mime_type: 'text/plain',
            content_base64: Buffer.from('first file').toString('base64'),
          },
        ],
      })
    ) as { uid: number };

    // Update draft: change body, append second attachment, preserve everything else
    const updatedRes = await call(harness.client, 'update_draft', {
      uid: created.uid,
      body: 'Version 2 updated',
      attachment_mode: 'append',
      attachments: [
        {
          filename: 'v2.csv',
          mime_type: 'text/csv',
          content_base64: Buffer.from('a,b\n1,2\n').toString('base64'),
        },
      ],
    });
    expect(updatedRes.isError).not.toBe(true);
    const updated = jsonOf(updatedRes) as {
      action: string;
      previous_uid: number;
      uid: number;
      uid_validity: string;
      threading_preserved: boolean;
      previous_draft_deleted: boolean;
      verified: boolean;
      attachments: Array<{ filename: string; verified: boolean }>;
    };
    expect(updated).toMatchObject({
      action: 'draft_updated',
      previous_uid: created.uid,
      uid_validity: '555',
      threading_preserved: true,
      previous_draft_deleted: true,
      verified: true,
    });
    expect(updated.uid).not.toBe(created.uid);
    expect(updated.attachments.map((a) => a.filename)).toEqual(['v1.txt', 'v2.csv']);

    // Old draft UID gone; new draft UID present; unrelated draft UID 700 STILL present!
    const draftUids = mailboxes[2]!.messages.map((m) => m.uid);
    expect(draftUids).not.toContain(created.uid);
    expect(draftUids).toContain(updated.uid);
    expect(draftUids).toContain(700);

    // Inspect stored updated draft content
    const newMsg = mailboxes[2]!.messages.find((m) => m.uid === updated.uid)!;
    const parsed = await parseExistingDraft(newMsg.rawSource!);
    expect(parsed.to).toEqual(['anna@example.net']);
    expect(parsed.cc).toEqual(['carol@example.net']);
    expect(parsed.subject).toBe('Re: Thread Root');
    expect(parsed.body).toContain('Version 2 updated');
    expect(parsed.inReplyTo).toBe('<thread-60@example.net>');
    expect(parsed.attachments.map((a) => a.filename)).toEqual(['v1.txt', 'v2.csv']);

    await harness.close();
  });

  it('preserves the previous draft untouched if APPEND or post-APPEND verification fails', async () => {
    const mailboxes = defaultMailboxes();
    const harness = await connect({ config: writeConfig, mailboxes });
    const created = jsonOf(
      await call(harness.client, 'save_draft', {
        to: ['anna@example.net'],
        subject: 'Keep safe',
        body: 'Original body',
      })
    ) as { uid: number };

    // Case A: APPEND fails
    harness.imap.failNextAppend = true;
    const failAppend = await call(harness.client, 'update_draft', {
      uid: created.uid,
      body: 'New body that fails append',
    });
    expect(failAppend.isError).toBe(true);
    expect(mailboxes[2]!.messages.some((m) => m.uid === created.uid)).toBe(true);

    // Case B: APPEND succeeds but verification fails (corrupted attachment)
    harness.imap.corruptNextAppend = true;
    const failVerify = await call(harness.client, 'update_draft', {
      uid: created.uid,
      body: 'New body that fails verify',
      attachments: [
        {
          filename: 'important.txt',
          mime_type: 'text/plain',
          content_base64: Buffer.from('must exist').toString('base64'),
        },
      ],
    });
    expect(failVerify.isError).toBe(true);
    expect(textOf(failVerify)).toContain('preserved untouched');
    // Original draft MUST STILL BE PRESENT!
    expect(mailboxes[2]!.messages.some((m) => m.uid === created.uid)).toBe(true);
    expect(harness.imap.calls.some((c) => c.name === 'messageDelete')).toBe(false);

    await harness.close();
  });

  it('refuses update_draft safely when UIDPLUS is unavailable, preserving the original draft', async () => {
    const mailboxes = defaultMailboxes();
    const harness = await connect({ config: writeConfig, mailboxes });
    const created = jsonOf(
      await call(harness.client, 'save_draft', {
        to: ['anna@example.net'],
        subject: 'No UIDPLUS',
        body: 'Original',
      })
    ) as { uid: number };

    harness.imap.capabilities.delete('UIDPLUS');
    const res = await call(harness.client, 'update_draft', {
      uid: created.uid,
      body: 'Changed',
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain('UIDPLUS');
    expect(mailboxes[2]!.messages.map((m) => m.uid)).toEqual([created.uid]);
    await harness.close();
  });
});

describe('get_server_info — Capability reporting', () => {
  it('reports selective_permanent_delete, draft_attachments, draft_update, and can_send_mail=false accurately', async () => {
    const harness = await connect({ config: writeConfig });
    const info = jsonOf(await call(harness.client, 'get_server_info')) as {
      can_send_mail: boolean;
      selective_permanent_delete: {
        available: boolean;
        requires_uidplus: boolean;
        uidplus_supported: boolean;
        default_permanent: boolean;
        trash_mailbox?: string;
        confirmation_required: boolean;
        confirmation_ttl_seconds: number;
      };
      draft_attachments: {
        available: boolean;
        supported_sources: string[];
        arbitrary_server_paths_allowed: boolean;
        arbitrary_external_urls_allowed: boolean;
        max_attachments: number;
        max_attachment_bytes: number;
        max_total_attachment_bytes: number;
      };
      draft_update: {
        available: boolean;
        requires_uidplus: boolean;
        uidplus_supported: boolean;
        strategy: string;
        preserves_previous_on_failure: boolean;
      };
    };

    expect(info.can_send_mail).toBe(false);
    expect(info.selective_permanent_delete).toMatchObject({
      available: true,
      requires_uidplus: true,
      uidplus_supported: true,
      default_permanent: false,
      trash_mailbox: 'Trash',
      confirmation_required: true,
      confirmation_ttl_seconds: 300,
    });
    expect(info.draft_attachments).toMatchObject({
      available: true,
      supported_sources: ['temp_file', 'base64'],
      arbitrary_server_paths_allowed: false,
      arbitrary_external_urls_allowed: false,
      max_attachments: 10,
    });
    expect(info.draft_update).toMatchObject({
      available: true,
      requires_uidplus: true,
      uidplus_supported: true,
      strategy: 'append_verify_then_uid_expunge',
      preserves_previous_on_failure: true,
    });

    // When UIDPLUS is absent, selective_permanent_delete and draft_update report available=false
    harness.imap.capabilities.delete('UIDPLUS');
    const infoNoUidPlus = jsonOf(await call(harness.client, 'get_server_info')) as typeof info;
    expect(infoNoUidPlus.selective_permanent_delete.available).toBe(false);
    expect(infoNoUidPlus.selective_permanent_delete.uidplus_supported).toBe(false);
    expect(infoNoUidPlus.draft_update.available).toBe(false);
    expect(infoNoUidPlus.draft_update.uidplus_supported).toBe(false);

    await harness.close();
  });
});
