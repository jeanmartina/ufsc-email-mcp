import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { connect, call } from './harness.js';
import { message } from './fake-imap.js';
import { runWithRequestContext } from '../src/temp-store.js';

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

describe('Email UFSC MCP v0.6.2 — get_attachments image delivery regression', () => {
  it('returns both MCP image content block AND base64 data + sha256 + download_url in structuredContent for inline PNG', async () => {
    const harness = await connect({
      mailboxes: [
        {
          path: 'Archives.2026',
          messages: [
            message(3564, {
              subject: 'Evidências',
              attachments: [
                {
                  partId: '2',
                  filename: 'blockchain_colleague_1.png',
                  contentType: 'image/png',
                  content: TINY_PNG,
                },
              ],
            }),
          ],
        },
      ],
    });

    try {
      const result = await runWithRequestContext(
        { baseUrl: 'https://n8n.labsec.ufsc.br/mcp/email' },
        () =>
          call(harness.client, 'get_attachments', {
            mailbox: 'Archives.2026',
            uid: 3564,
            part_id: '2',
            mode: 'inline',
          })
      );

      // 1. Multimodal MCP image block present
      const imgBlock = (result.content as any[]).find((p) => p.type === 'image');
      expect(imgBlock).toBeDefined();
      expect(imgBlock.mimeType).toBe('image/png');
      expect(Buffer.from(imgBlock.data, 'base64').equals(TINY_PNG)).toBe(true);

      // 2. structuredContent ALSO contains base64 data, sha256, original_preserved, resized, and download_url
      const sc = result.structuredContent as Record<string, any>;
      expect(sc.action).toBe('returned');
      expect(sc.encoding).toBe('image');
      expect(sc.filename).toBe('blockchain_colleague_1.png');
      expect(sc.original_preserved).toBe(true);
      expect(sc.resized).toBe(false);
      expect(sc.sha256).toBe(createHash('sha256').update(TINY_PNG).digest('hex'));
      expect(typeof sc.data).toBe('string');
      expect(Buffer.from(sc.data, 'base64').equals(TINY_PNG)).toBe(true);
      expect(typeof sc.download_url).toBe('string');
      expect(sc.download_url).toContain('https://n8n.labsec.ufsc.br/mcp/email/files/dl_');
    } finally {
      await harness.close();
    }
  });

  it('materializes oversized inline images securely over HTTP instead of returning empty image metadata', async () => {
    // 90 KB PNG (> 100,000 base64 chars budget)
    const bigPng = Buffer.concat([TINY_PNG.subarray(0, 8), Buffer.alloc(90_000, 0x41)]);
    const harness = await connect({
      mailboxes: [
        {
          path: 'Archives.2026',
          messages: [
            message(3565, {
              subject: 'Big PNG',
              attachments: [
                {
                  partId: '2',
                  filename: 'large_evidence.png',
                  contentType: 'image/png',
                  content: bigPng,
                },
              ],
            }),
          ],
        },
      ],
    });

    try {
      const result = await runWithRequestContext(
        { baseUrl: 'https://n8n.labsec.ufsc.br/mcp/email' },
        () =>
          call(harness.client, 'get_attachments', {
            mailbox: 'Archives.2026',
            uid: 3565,
            part_id: '2',
            mode: 'inline',
          })
      );

      const sc = result.structuredContent as Record<string, any>;
      expect(sc.action).toBe('materialized');
      expect(sc.original_preserved).toBe(true);
      expect(sc.resized).toBe(false);
      expect(typeof sc.download_url).toBe('string');
      expect(sc.download_url).toContain('/files/dl_');
      expect(sc.sha256).toBe(createHash('sha256').update(bigPng).digest('hex'));
    } finally {
      await harness.close();
    }
  });
});
