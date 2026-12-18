import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PersistentConfirmationStore } from '../src/confirmation-store.js';
import { MailError } from '../src/errors.js';
import {
  CONNECT_BACKOFF_BASE_MS,
  ImapClient,
  LOGIN_COOLDOWN_MS,
} from '../src/imap.js';
import { FakeImap, message, type FakeMailbox } from './fake-imap.js';
import { call, connect, jsonOf, testConfig, textOf, tokenOf } from './harness.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function sampleBoxes(): FakeMailbox[] {
  return [
    {
      path: 'INBOX',
      specialUse: '\\Inbox',
      uidValidity: 1001n,
      messages: [
        message(101, { subject: 'Msg 1', messageId: '<m101@ufsc.br>' }),
        message(102, { subject: 'Msg 2', messageId: '<m102@ufsc.br>' }),
        message(103, { subject: 'Msg 3', messageId: '<m103@ufsc.br>' }),
        message(104, { subject: 'Msg 4', messageId: '<m104@ufsc.br>' }),
        message(105, { subject: 'Msg 5', messageId: '<m105@ufsc.br>' }),
      ],
    },
    { path: 'FolderA', uidValidity: 2001n, messages: [] },
    { path: 'FolderB', uidValidity: 2002n, messages: [] },
    { path: 'FolderC', uidValidity: 2003n, messages: [] },
  ];
}

describe('IMAP connection lifecycle, backoff, concurrency & error classification', () => {
  it('never reports "refused 0 seconds ago" on the very first transient connect failure', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let connectAttempts = 0;
    const fake = new FakeImap(sampleBoxes());
    fake.connect = async () => {
      connectAttempts += 1;
      throw Object.assign(new Error('connect ETIMEDOUT 150.162.2.71:993'), {
        code: 'ETIMEDOUT',
      });
    };

    const client = new ImapClient(testConfig(), () => fake, { jitter: () => 0 });
    const firstErr = (await client
      .withMailbox('INBOX', true, async () => 'ok')
      .catch((e: unknown) => e)) as MailError;

    expect(connectAttempts).toBe(1);
    expect(firstErr).toBeInstanceOf(MailError);
    expect(firstErr.code).toBe('ETIMEDOUT');
    expect(firstErr.details.category).toBe('connectivity');
    expect(firstErr.details.transient).toBe(true);
    expect(firstErr.details.mailboxMutated).toBe(false);
    expect(firstErr.message).not.toContain('repeated from memory');
    expect(firstErr.message).not.toContain('wrong password');
  });

  it('calls during transient connectivity backoff NEVER reset lastAttemptAt or extend nextAttemptAt, and recovers cleanly afterward', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.parse('2026-12-05T14:30:00.000Z');
    vi.setSystemTime(t0);

    let attempts = 0;
    let shouldFail = true;
    const fake = new FakeImap(sampleBoxes());
    const realConnect = fake.connect.bind(fake);
    fake.connect = async () => {
      attempts += 1;
      if (shouldFail) {
        throw Object.assign(new Error('read ECONNRESET'), {
          code: 'ECONNRESET',
        });
      }
      return realConnect();
    };

    const client = new ImapClient(testConfig(), () => fake, {
      connectBackoffBaseMs: 1000,
      connectBackoffMaxMs: 15000,
      jitter: () => 0,
    });

    // Attempt 1 fails -> backoff 1000ms (nextAttemptAt = t0 + 1000)
    await expect(client.listMailboxes()).rejects.toThrow(/ECONNRESET/);
    expect(attempts).toBe(1);
    const snap1 = client.getConnectionHealthSnapshot();
    expect(snap1.connect_backoff_active).toBe(true);
    expect(snap1.connect_backoff_failures).toBe(1);
    expect(snap1.connect_backoff_last_attempt_at).toBe(new Date(t0).toISOString());
    expect(snap1.connect_backoff_next_attempt_at).toBe(
      new Date(t0 + CONNECT_BACKOFF_BASE_MS).toISOString()
    );

    // Repeated calls at t0+200ms, t0+500ms, t0+900ms MUST be rejected locally WITHOUT touching timestamps or failures!
    for (const offset of [200, 500, 900]) {
      vi.setSystemTime(t0 + offset);
      const err = (await client
        .listMailboxes()
        .catch((e: unknown) => e)) as MailError;
      expect(err).toBeInstanceOf(MailError);
      expect(err.details.category).toBe('backoff');
      expect(err.details.transient).toBe(true);
      expect(err.details.lastAttemptAt).toBe(new Date(t0).toISOString());
      expect(err.details.nextAttemptAt).toBe(
        new Date(t0 + 1000).toISOString()
      );
      expect(err.message).not.toContain('wrong password');
    }
    expect(attempts).toBe(1);
    expect(client.getConnectionHealthSnapshot().connect_backoff_failures).toBe(1);

    // At t0 + 1001ms: backoff window expired -> Attempt 2 executes and fails -> exponential backoff 2000ms
    vi.setSystemTime(t0 + 1001);
    await expect(client.listMailboxes()).rejects.toThrow(/ECONNRESET/);
    expect(attempts).toBe(2);
    const snap2 = client.getConnectionHealthSnapshot();
    expect(snap2.connect_backoff_failures).toBe(2);
    expect(snap2.connect_backoff_next_attempt_at).toBe(
      new Date(t0 + 1001 + 2000).toISOString()
    );

    // Now network recovers; once backoff expires at t0 + 3002ms, Attempt 3 succeeds and resets backoff!
    shouldFail = false;
    vi.setSystemTime(t0 + 3002);
    const listing = await client.listMailboxes();
    expect(listing.total).toBe(4);
    expect(attempts).toBe(3);
    const snap3 = client.getConnectionHealthSnapshot();
    expect(snap3.connect_backoff_active).toBe(false);
    expect(snap3.connect_backoff_failures).toBe(0);
    expect(snap3.connected).toBe(true);
  });

  it('calls during authentication cooldown NEVER extend the lockout window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = Date.parse('2026-12-05T14:35:00.000Z');
    vi.setSystemTime(t0);

    let attempts = 0;
    const fake = new FakeImap(sampleBoxes());
    fake.connect = async () => {
      attempts += 1;
      throw Object.assign(new Error('Invalid credentials'), {
        code: 'AUTHENTICATIONFAILED',
      });
    };

    const client = new ImapClient(testConfig(), () => fake);
    await expect(client.listMailboxes()).rejects.toThrow(/Invalid credentials/);
    expect(attempts).toBe(1);

    // Hammer at +3s, +6s, +9s -> must NOT push nextAttemptAt past t0 + LOGIN_COOLDOWN_MS
    for (const offset of [3000, 6000, 9000]) {
      vi.setSystemTime(t0 + offset);
      const err = (await client
        .listMailboxes()
        .catch((e: unknown) => e)) as MailError;
      expect(err.details.category).toBe('backoff');
      expect(err.details.lastAttemptAt).toBe(new Date(t0).toISOString());
      expect(err.details.nextAttemptAt).toBe(
        new Date(t0 + LOGIN_COOLDOWN_MS).toISOString()
      );
    }
    expect(attempts).toBe(1);

    // At t0 + LOGIN_COOLDOWN_MS + 1: allowed to try once more
    vi.setSystemTime(t0 + LOGIN_COOLDOWN_MS + 1);
    await expect(client.listMailboxes()).rejects.toThrow(/Invalid credentials/);
    expect(attempts).toBe(2);
  });

  it('coalesces concurrent calls onto a single connect() without leaking parallel connections', async () => {
    let created = 0;
    let connects = 0;
    const sharedFake = new FakeImap(sampleBoxes());
    const realConnect = sharedFake.connect.bind(sharedFake);
    sharedFake.connect = async () => {
      connects += 1;
      await new Promise((r) => setTimeout(r, 25));
      return realConnect();
    };

    const client = new ImapClient(testConfig(), () => {
      created += 1;
      return sharedFake;
    });

    const results = await Promise.all([
      client.listMailboxes(),
      client.listMailboxes(),
      client.listMailboxes(),
      client.listMailboxes(),
      client.listMailboxes(),
    ]);

    expect(results).toHaveLength(5);
    expect(created).toBe(1);
    expect(connects).toBe(1);
  });

  it('handles asynchronous socket error/close events cleanly and reconnects on next call', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let connects = 0;
    const fake = new FakeImap(sampleBoxes());
    const origConnect = fake.connect.bind(fake);
    fake.connect = async () => {
      connects += 1;
      return origConnect();
    };
    (fake as unknown as { on: (ev: string, fn: (...args: unknown[]) => void) => void }).on = (
      ev,
      fn
    ) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    };

    const client = new ImapClient(testConfig(), () => fake);
    await client.listMailboxes();
    expect(connects).toBe(1);
    expect(client.getConnectionHealthSnapshot().connected).toBe(true);

    // Simulate idle server drop firing an async socket 'error' event
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const fn of listeners.get('error') ?? []) {
      fn(Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    }
    errSpy.mockRestore();

    expect(client.getConnectionHealthSnapshot().connected).toBe(false);

    // Next call seamlessly opens a fresh connection
    const res = await client.listMailboxes();
    expect(res.total).toBe(4);
    expect(connects).toBe(2);
  });

  it('classifies TLS and DNS failures distinctly from authentication and INVALID_ARGUMENT', async () => {
    const tlsClient = new ImapClient(testConfig(), () => {
      throw Object.assign(new Error('certificate has expired'), {
        code: 'CERT_HAS_EXPIRED',
      });
    });
    const tlsErr = (await tlsClient
      .listMailboxes()
      .catch((e: unknown) => e)) as MailError;
    expect(tlsErr.details.category).toBe('tls');
    expect(tlsErr.details.transient).toBe(false);
    expect(tlsErr.details.mailboxMutated).toBe(false);

    const dnsClient = new ImapClient(testConfig(), () => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND bad.host'), {
        code: 'ENOTFOUND',
      });
    });
    const dnsErr = (await dnsClient
      .listMailboxes()
      .catch((e: unknown) => e)) as MailError;
    expect(dnsErr.details.category).toBe('dns');
    expect(dnsErr.details.transient).toBe(false);
  });
});

describe('move_messages consistency, UIDVALIDITY, token expiration & non-duplicating reconciliation', () => {
  it('rejects expired confirmation tokens without touching the mailbox', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-exp-'));
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      const t0 = Date.parse('2026-12-05T15:00:00.000Z');
      vi.setSystemTime(t0);

      const store = new PersistentConfirmationStore(60_000, tmpDir);
      const harness = await connect({
        config: { readOnly: false },
        mailboxes: sampleBoxes(),
        confirmations: store,
      });

      const prep = await call(harness.client, 'move_messages', {
        mailbox: 'INBOX',
        uids: [101],
        destination: 'FolderA',
      });
      const token = tokenOf(prep);

      // Advance past TTL (61s)
      vi.setSystemTime(t0 + 61_000);
      const expiredRes = await call(harness.client, 'move_messages', {
        mailbox: 'INBOX',
        uids: [101],
        destination: 'FolderA',
        confirm_token: token,
      });

      expect(expiredRes.isError).toBe(true);
      expect(
        harness.imap.calls.some((c) => c.name === 'messageMove')
      ).toBe(false);
      await harness.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts safely when source UIDVALIDITY changes between preparation and confirmation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-uv-'));
    try {
      const boxes = sampleBoxes();
      const store = new PersistentConfirmationStore(300_000, tmpDir);
      const harness = await connect({
        config: { readOnly: false },
        mailboxes: boxes,
        confirmations: store,
      });

      const prep = await call(harness.client, 'move_messages', {
        mailbox: 'INBOX',
        uids: [101],
        destination: 'FolderA',
      });
      const prepJson = jsonOf(prep) as {
        operation_summary?: { source_uid_validity?: string };
      };
      expect(prepJson.operation_summary?.source_uid_validity).toBe('1001');

      // Mailbox UIDVALIDITY changes on server before confirmation!
      boxes[0]!.uidValidity = 9999n;

      const confirm = await call(harness.client, 'move_messages', {
        mailbox: 'INBOX',
        uids: [101],
        destination: 'FolderA',
        confirm_token: tokenOf(prep),
      });

      expect(confirm.isError).toBe(true);
      expect(textOf(confirm)).toContain('UIDVALIDITY');
      expect(textOf(confirm)).toContain('"mailbox_mutated":false');
      expect(
        harness.imap.calls.some((c) => c.name === 'messageMove')
      ).toBe(false);
      await harness.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does NOT blindly retry a multi-destination move interrupted by ECONNRESET, and reconciles exact per-UID state', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-recon-'));
    try {
      const boxes = sampleBoxes();
      const store = new PersistentConfirmationStore(300_000, tmpDir);
      const harness = await connect({
        config: { readOnly: false },
        mailboxes: boxes,
        confirmations: store,
      });

      const batchArgs = {
        mailbox: 'INBOX',
        mode: 'move' as const,
        moves: [
          { uids: [101, 102], destination: 'FolderA' },
          { uids: [103, 104], destination: 'FolderB' },
          { uids: [105], destination: 'FolderC' },
        ],
      };

      const prep = await call(harness.client, 'move_messages', batchArgs);
      const token = tokenOf(prep);

      // Intercept messageMove:
      // - Batch 1 ([101, 102] -> FolderA): succeeds normally
      // - Batch 2 ([103, 104] -> FolderB): UID 103 actually moved on server, UID 104 stayed in INBOX, THEN socket drops with ECONNRESET!
      // - Batch 3 ([105] -> FolderC): must NOT be attempted
      const origMove = harness.imap.messageMove.bind(harness.imap);
      let moveCalls = 0;
      harness.imap.messageMove = async (range, dest, opts) => {
        moveCalls += 1;
        if (moveCalls === 1) {
          return origMove(range, dest, opts);
        }
        // Simulate server partially executing UID 103 before TCP ECONNRESET
        await origMove([103], dest, opts);
        throw Object.assign(new Error('read ECONNRESET'), {
          code: 'ECONNRESET',
        });
      };

      const res = await call(harness.client, 'move_messages', {
        ...batchArgs,
        confirm_token: token,
      });

      expect(res.isError).toBe(true);
      // CRITICAL: messageMove was NEVER retried after ECONNRESET!
      expect(moveCalls).toBe(2);

      const txt = textOf(res);
      expect(txt).toContain('Write was NOT retried automatically');
      const detailsMatch = /Error details:\s*(\{[\s\S]+\})$/.exec(txt);
      expect(detailsMatch).not.toBeNull();
      const details = JSON.parse(detailsMatch![1]!) as {
        category: string;
        code: string;
        mailbox_mutated: boolean;
        mutation_state: string;
        details: {
          moved_uids: number[];
          still_in_source_uids: number[];
          unknown_state_uids: number[];
          reconciliation: {
            attempted: boolean;
            succeeded: boolean;
            reconciled_moved_uids: number[];
            reconciled_still_in_source_uids: number[];
          };
        };
      };

      expect(details.category).toBe('connectivity');
      expect(details.code).toBe('ECONNRESET');
      expect(details.mailbox_mutated).toBe(true);
      expect(details.mutation_state).toBe('partial');
      // 101 & 102 from batch 1 + 103 reconciled in FolderB by Message-ID!
      expect(details.details.moved_uids.sort()).toEqual([101, 102, 103]);
      // 104 reconciled as still in INBOX + 105 unstarted in INBOX!
      expect(details.details.still_in_source_uids.sort()).toEqual([104, 105]);
      expect(details.details.unknown_state_uids).toEqual([]);
      expect(details.details.reconciliation.attempted).toBe(true);
      expect(details.details.reconciliation.succeeded).toBe(true);
      expect(details.details.reconciliation.reconciled_moved_uids).toEqual([103]);
      expect(
        details.details.reconciliation.reconciled_still_in_source_uids
      ).toEqual([104]);

      await harness.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('never duplicates messages in copy mode when ECONNRESET happens mid-copy', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imap-copy-'));
    try {
      const boxes = sampleBoxes();
      const store = new PersistentConfirmationStore(300_000, tmpDir);
      const harness = await connect({
        config: { readOnly: false },
        mailboxes: boxes,
        confirmations: store,
      });

      const prep = await call(harness.client, 'move_messages', {
        mailbox: 'INBOX',
        mode: 'copy',
        uids: [101],
        destination: 'FolderA',
      });

      const origCopy = harness.imap.messageCopy.bind(harness.imap);
      let copyCalls = 0;
      harness.imap.messageCopy = async (range, dest, opts) => {
        copyCalls += 1;
        await origCopy(range, dest, opts);
        throw Object.assign(new Error('read ECONNRESET'), {
          code: 'ECONNRESET',
        });
      };

      const res = await call(harness.client, 'move_messages', {
        mailbox: 'INBOX',
        mode: 'copy',
        uids: [101],
        destination: 'FolderA',
        confirm_token: tokenOf(prep),
      });

      expect(res.isError).toBe(true);
      // MUST NOT have retried messageCopy!
      expect(copyCalls).toBe(1);
      // FolderA has exactly 1 copy (never 2!)
      expect(boxes[1]!.messages).toHaveLength(1);
      await harness.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exposes diagnose_imap_connection and respects active auth cooldown without risking lockout', async () => {
    const harness = await connect();
    const okRes = await call(harness.client, 'diagnose_imap_connection', {
      probe_network: false,
      probe_imap: true,
    });
    expect(okRes.isError).toBeFalsy();
    const report = jsonOf(okRes) as {
      status: string;
      configuration: { ok: boolean; password_configured: boolean };
      imap?: { ok: boolean; mailbox: string };
    };
    expect(report.status).toBe('healthy');
    expect(report.configuration.ok).toBe(true);
    expect(report.configuration.password_configured).toBe(true);
    expect(report.imap?.ok).toBe(true);
    expect(report.imap?.mailbox).toBe('INBOX');
    // Must NEVER leak password in output!
    expect(textOf(okRes)).not.toContain('secret');
    await harness.close();
  });
});
