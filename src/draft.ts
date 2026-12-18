import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { simpleParser } from 'mailparser';

import { isMediaType, sanitizeFilename } from './attachments.js';
import { ToolInputError } from './errors.js';

/** Headers linking a draft into an existing conversation. */
export interface ThreadHeaders {
  messageId: string | undefined;
  references: string[];
}

export interface DraftAttachment {
  filename: string;
  mimeType: string;
  content: Buffer;
}

export interface DraftInput {
  from: string | undefined;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  thread?: ThreadHeaders;
  attachments?: DraftAttachment[];
  /** Optional explicit Message-ID; generated automatically when omitted. */
  messageId?: string;
  /** Injected by the tests; real calls stamp the current time. */
  date?: Date;
}

export interface BuiltDraft {
  raw: Buffer;
  messageId: string;
}

export interface ParsedDraftAttachment {
  filename: string;
  mimeType: string;
  content: Buffer;
  bytes: number;
  sha256: string;
}

export interface ParsedDraft {
  from: string | undefined;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  messageId: string | undefined;
  inReplyTo: string | undefined;
  references: string[];
  attachments: ParsedDraftAttachment[];
}

/** Encoded-words must not exceed 75 characters including the delimiters. */
const ENCODED_WORD_PAYLOAD = 45;

export function generateDraftMessageId(): string {
  return `<${randomUUID()}@imap-mcp.invalid>`;
}

/**
 * Builds an RFC 5322 / RFC 2046 message for `APPEND`, returning both the raw
 * wire bytes and the generated `Message-ID`.
 *
 * Written by hand rather than pulled from a library because every header needs
 * the same CRLF-injection protection: a bare CR or LF in a header value would
 * let the caller append headers of its own — a Bcc, a Reply-To pointing
 * elsewhere — to a message a human will later send under their own name.
 */
export function buildDraftWithMeta(input: DraftInput): BuiltDraft {
  const from = input.from;
  if (from === undefined || from === '') {
    throw new ToolInputError(
      'imap-mcp: no sender address available — IMAP_USER is not set.'
    );
  }

  const messageId = input.messageId ?? generateDraftMessageId();
  const attachments = input.attachments ?? [];

  const headers: Array<[string, string]> = [
    ['From', from],
    ['To', input.to.join(', ')],
  ];
  if (input.cc !== undefined && input.cc.length > 0) {
    headers.push(['Cc', input.cc.join(', ')]);
  }
  if (input.bcc !== undefined && input.bcc.length > 0) {
    headers.push(['Bcc', input.bcc.join(', ')]);
  }
  headers.push(['Subject', encodeHeaderValue(input.subject)]);
  headers.push(['Date', (input.date ?? new Date()).toUTCString()]);
  headers.push(['Message-ID', messageId]);

  if (input.thread?.messageId !== undefined) {
    headers.push(['In-Reply-To', input.thread.messageId]);
  }
  if (input.thread !== undefined && input.thread.references.length > 0) {
    headers.push(['References', foldReferences(input.thread.references)]);
  }

  headers.push(['MIME-Version', '1.0']);

  // Single-part plain text when there are no attachments (preserves exact
  // historical wire format).
  if (attachments.length === 0) {
    headers.push(['Content-Type', 'text/plain; charset=utf-8']);
    headers.push(['Content-Transfer-Encoding', 'base64']);

    const lines = headers.map(([name, value]) => {
      assertHeaderSafe(name, value);
      return `${name}: ${value}`;
    });

    const encodedBody = wrapBase64(Buffer.from(input.body, 'utf-8'));
    return {
      raw: Buffer.from(`${lines.join('\r\n')}\r\n\r\n${encodedBody}\r\n`, 'utf-8'),
      messageId,
    };
  }

  // RFC 2046 multipart/mixed when one or more attachments are present.
  const boundary = `----=_imap_mcp_${randomBytes(16).toString('hex')}`;
  headers.push(['Content-Type', `multipart/mixed; boundary="${boundary}"`]);

  const headerLines = headers.map(([name, value]) => {
    assertHeaderSafe(name, value);
    return `${name}: ${value}`;
  });

  const parts: string[] = [];

  // Part 1: plain-text message body.
  const encodedBody = wrapBase64(Buffer.from(input.body, 'utf-8'));
  parts.push(
    [
      `--${boundary}`,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      encodedBody,
    ].join('\r\n')
  );

  // Parts 2..N: validated attachments.
  for (const attachment of attachments) {
    const mimeType = attachment.mimeType.trim().toLowerCase();
    if (!isMediaType(mimeType)) {
      throw new ToolInputError(
        `imap-mcp: invalid attachment MIME type "${attachment.mimeType}".`
      );
    }
    const safeName = formatMimeFilename(attachment.filename);
    const contentTypeHeader = `${mimeType}; name="${safeName}"`;
    const dispositionHeader = `attachment; filename="${safeName}"`;
    assertHeaderSafe('Content-Type', contentTypeHeader);
    assertHeaderSafe('Content-Disposition', dispositionHeader);

    const encodedAttachment = wrapBase64(attachment.content);
    parts.push(
      [
        `--${boundary}`,
        `Content-Type: ${contentTypeHeader}`,
        `Content-Disposition: ${dispositionHeader}`,
        'Content-Transfer-Encoding: base64',
        '',
        encodedAttachment,
      ].join('\r\n')
    );
  }

  const rawText =
    `${headerLines.join('\r\n')}\r\n\r\n` +
    `${parts.join('\r\n')}\r\n` +
    `--${boundary}--\r\n`;

  return {
    raw: Buffer.from(rawText, 'utf-8'),
    messageId,
  };
}

/** Builds an RFC 5322 message buffer for `APPEND`. */
export function buildDraft(input: DraftInput): Buffer {
  return buildDraftWithMeta(input).raw;
}

/**
 * Parses a raw RFC 5322 draft message back into structured fields and
 * attachments for verification and safe replacement (`update_draft`).
 */
type ParsedAddressField =
  | { value: Array<{ address?: string | undefined }> }
  | Array<{ value: Array<{ address?: string | undefined }> }>
  | undefined;

function extractAddresses(field: ParsedAddressField): string[] {
  if (field === undefined) return [];
  const list = Array.isArray(field) ? field : [field];
  const addresses: string[] = [];
  for (const group of list) {
    for (const entry of group.value) {
      if (entry.address !== undefined && entry.address.trim() !== '') {
        addresses.push(entry.address.trim());
      }
    }
  }
  return addresses;
}

export async function parseExistingDraft(raw: Buffer): Promise<ParsedDraft> {
  const parsed = await simpleParser(raw);

  const fromList = extractAddresses(parsed.from);
  const inReplyTo =
    typeof parsed.inReplyTo === 'string' && parsed.inReplyTo.trim() !== ''
      ? parsed.inReplyTo.trim()
      : undefined;

  const rawRefs = parsed.references;
  const references: string[] =
    typeof rawRefs === 'string'
      ? rawRefs
          .split(/\s+/)
          .map((s) => s.trim())
          .filter((s) => s !== '')
      : Array.isArray(rawRefs)
        ? rawRefs.map((s) => s.trim()).filter((s) => s !== '')
        : [];

  const attachments: ParsedDraftAttachment[] = parsed.attachments.map((att) => {
    const content = Buffer.isBuffer(att.content)
      ? att.content
      : Buffer.from(att.content);
    const mimeType = (att.contentType || 'application/octet-stream')
      .split(';')[0]!
      .trim()
      .toLowerCase();
    return {
      filename: sanitizeFilename(att.filename),
      mimeType: isMediaType(mimeType) ? mimeType : 'application/octet-stream',
      content,
      bytes: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    };
  });

  const body =
    typeof parsed.text === 'string'
      ? parsed.text
      : typeof parsed.html === 'string'
        ? parsed.html
        : '';

  return {
    from: fromList[0],
    to: extractAddresses(parsed.to),
    cc: extractAddresses(parsed.cc),
    bcc: extractAddresses(parsed.bcc),
    subject: parsed.subject ?? '',
    body,
    messageId:
      typeof parsed.messageId === 'string' && parsed.messageId.trim() !== ''
        ? parsed.messageId.trim()
        : undefined,
    inReplyTo,
    references,
    attachments,
  };
}

function wrapBase64(buffer: Buffer): string {
  // base64 survives any charset/binary payload, cannot contain header-like
  // lines, and keeps every line well inside the 998-octet RFC 5322 limit.
  const b64 = buffer.toString('base64');
  if (b64.length === 0) return '';
  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    chunks.push(b64.slice(i, i + 76));
  }
  return chunks.join('\r\n');
}

function formatMimeFilename(raw: string): string {
  if (/[\r\n]/.test(raw)) {
    throw new ToolInputError(
      'imap-mcp: attachment filename must not contain line breaks.'
    );
  }
  const cleaned = sanitizeFilename(raw).replace(/["\\]/g, '_');
  if (cleaned === '' || cleaned === '(unnamed)') {
    throw new ToolInputError('imap-mcp: attachment filename is required.');
  }
  if (/[^ -~]/.test(cleaned)) {
    // RFC 2047 single-line encoded-word for quoted parameter compatibility.
    return `=?UTF-8?B?${Buffer.from(cleaned, 'utf-8').toString('base64')}?=`;
  }
  return cleaned;
}

/** Keep every folded header line under the RFC 5322 hard limit of 998 octets. */
const MAX_HEADER_LINE = 900;

/**
 * Joins the References chain, folding onto continuation lines as needed.
 */
function foldReferences(references: string[]): string {
  const lines: string[] = [];
  let line = '';
  for (const reference of references) {
    if (line === '') {
      line = reference;
    } else if (line.length + 1 + reference.length > MAX_HEADER_LINE) {
      lines.push(line);
      line = reference;
    } else {
      line = `${line} ${reference}`;
    }
  }
  if (line !== '') lines.push(line);
  return lines.join('\r\n ');
}

/**
 * A CRLF is only legal in a header when the next line starts with whitespace —
 * that is folding. Anything else ends the header and starts a new one, which is
 * exactly the injection this guards against.
 */
function assertHeaderSafe(name: string, value: string): void {
  if (/\r(?!\n)|(?<!\r)\n|\r\n(?![ \t])/.test(value)) {
    throw new ToolInputError(
      `imap-mcp: the ${name} header must not contain line breaks.`
    );
  }
}

/**
 * Encodes a header value as MIME encoded-words when it is not plain ASCII.
 */
export function encodeHeaderValue(value: string): string {
  if (!/[^ -~]/.test(value)) return value;

  const words: string[] = [];
  let chunk = '';
  for (const character of value) {
    const candidate = chunk + character;
    if (Buffer.byteLength(candidate, 'utf-8') > ENCODED_WORD_PAYLOAD) {
      words.push(chunk);
      chunk = character;
    } else {
      chunk = candidate;
    }
  }
  if (chunk !== '') words.push(chunk);

  return words
    .map(
      (word) => `=?UTF-8?B?${Buffer.from(word, 'utf-8').toString('base64')}?=`
    )
    .join('\r\n ');
}
