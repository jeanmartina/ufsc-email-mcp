import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { basename, join, sep } from 'node:path';
import { z } from 'zod';

import {
  EXECUTABLE_EXTENSIONS,
  extensionOf,
  hasDoubleExtensionBait,
  inferMimeFromExtension,
  isMediaType,
  sanitizeFilename,
  sniffContent,
} from './attachments.js';
import {
  DEFAULT_MAX_DRAFT_ATTACHMENT_BYTES,
  DEFAULT_MAX_DRAFT_ATTACHMENTS,
  DEFAULT_MAX_DRAFT_TOTAL_ATTACHMENT_BYTES,
  type Config,
} from './config.js';
import type { DraftAttachment } from './draft.js';
import { ToolInputError } from './errors.js';
import { resolveTempDownload } from './temp-store.js';

const URL_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;
// eslint-disable-next-line no-control-regex
const FILENAME_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * Input schema for a single attachment passed to `save_draft` or `update_draft`.
 *
 * Strictly allows ONLY three safe sources:
 * 1. `temp_token`: a capability token (`dl_<64 hex>`) previously materialized by
 *    this MCP server (`get_attachments` or `read_archive_entry`).
 * 2. `content_base64`: base64-encoded bytes explicitly supplied by the client.
 * 3. `download_filename`: a single filename inside `IMAP_DOWNLOAD_DIR` (only
 *    when `IMAP_DOWNLOAD_DIR` is configured; no path separators or symlinks out).
 *
 * Arbitrary server file paths (`file_path`, `path`) and arbitrary external URLs
 * (`url`) are strictly forbidden.
 */
export const draftAttachmentInputSchema = z
  .object({
    source: z
      .enum(['temp_file', 'base64', 'download_dir'])
      .optional()
      .describe(
        'Optional explicit source discriminator: "temp_file" (MCP temp_token), "base64" (client-supplied content_base64), or "download_dir" (authorized IMAP_DOWNLOAD_DIR basename).'
      ),
    temp_token: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Capability token (dl_<64 hex>) of a file previously materialized by this MCP server.'
      ),
    content_base64: z
      .string()
      .min(1)
      .optional()
      .describe('Base64-encoded bytes supplied directly by the MCP client.'),
    download_filename: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe(
        'Single filename inside the authorized IMAP_DOWNLOAD_DIR (only available when IMAP_DOWNLOAD_DIR is configured; path separators are forbidden).'
      ),
    filename: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe(
        'Attachment filename presented in the draft (required for base64; optional override for temp_file/download_dir).'
      ),
    mime_type: z
      .string()
      .min(3)
      .max(255)
      .optional()
      .describe(
        'Validated MIME media type (required for base64; optional override for temp_file/download_dir).'
      ),
    // Explicitly declared optional fields that are immediately rejected in
    // validation so callers attempting arbitrary paths or URLs get a clear
    // security refusal instead of silent stripping.
    url: z
      .string()
      .optional()
      .describe('Forbidden: arbitrary external URLs are not permitted.'),
    file_path: z
      .string()
      .optional()
      .describe('Forbidden: arbitrary server filesystem paths are not permitted.'),
    path: z
      .string()
      .optional()
      .describe('Forbidden: arbitrary server filesystem paths are not permitted.'),
  })
  .strict();

export type DraftAttachmentInput = z.infer<typeof draftAttachmentInputSchema>;

export interface ResolvedDraftAttachment extends DraftAttachment {
  bytes: number;
  sha256: string;
  origin: 'temp_file' | 'base64' | 'download_dir' | 'preserved';
}

export interface DraftAttachmentLimits {
  maxAttachments: number;
  maxAttachmentBytes: number;
  maxTotalAttachmentBytes: number;
  allowedTypes: string[];
}

export function getDraftAttachmentLimits(config: Config): DraftAttachmentLimits {
  return {
    maxAttachments:
      config.imap.maxDraftAttachments ?? DEFAULT_MAX_DRAFT_ATTACHMENTS,
    maxAttachmentBytes:
      config.imap.maxDraftAttachmentBytes ?? DEFAULT_MAX_DRAFT_ATTACHMENT_BYTES,
    maxTotalAttachmentBytes:
      config.imap.maxDraftTotalAttachmentBytes ??
      DEFAULT_MAX_DRAFT_TOTAL_ATTACHMENT_BYTES,
    allowedTypes: config.imap.allowedAttachmentTypes,
  };
}

/** Validates a single attachment name, MIME type, content bytes and size cap. */
export function validateDraftAttachmentPayload(
  params: {
    filename: string;
    mimeType: string;
    content: Buffer;
    origin: ResolvedDraftAttachment['origin'];
  },
  limits: DraftAttachmentLimits
): ResolvedDraftAttachment {
  const rawName = params.filename;
  if (
    rawName.trim() === '' ||
    FILENAME_CONTROL_CHARS.test(rawName) ||
    rawName.includes('/') ||
    rawName.includes('\\') ||
    rawName.includes('..') ||
    URL_SCHEME_PATTERN.test(rawName.trim())
  ) {
    throw new ToolInputError(
      'imap-mcp: invalid attachment filename — must be a plain filename without path separators, control characters, traversal segments, or URL schemes.'
    );
  }

  const filename = sanitizeFilename(rawName);
  if (filename === '' || filename === '(unnamed)') {
    throw new ToolInputError('imap-mcp: attachment filename is required.');
  }

  if (hasDoubleExtensionBait(filename)) {
    throw new ToolInputError(
      `imap-mcp: attachment "${filename}" refused — double-extension filename is not permitted.`
    );
  }

  const ext = extensionOf(filename);
  if (ext !== '' && EXECUTABLE_EXTENSIONS.has(ext)) {
    throw new ToolInputError(
      `imap-mcp: attachment "${filename}" refused — .${ext} executable file types are not permitted.`
    );
  }

  const mimeType = params.mimeType.trim().toLowerCase();
  if (!isMediaType(mimeType)) {
    throw new ToolInputError(
      `imap-mcp: invalid attachment MIME type "${params.mimeType}" for "${filename}".`
    );
  }

  if (!limits.allowedTypes.includes(mimeType)) {
    throw new ToolInputError(
      `imap-mcp: attachment "${filename}" refused — MIME type "${mimeType}" is not in the allowlist (IMAP_ATTACHMENT_TYPES).`
    );
  }

  if (params.content.length === 0) {
    throw new ToolInputError(
      `imap-mcp: attachment "${filename}" is empty (0 bytes).`
    );
  }

  if (params.content.length > limits.maxAttachmentBytes) {
    throw new ToolInputError(
      `imap-mcp: attachment "${filename}" (${params.content.length} bytes) exceeds the per-attachment limit of ${limits.maxAttachmentBytes} bytes (IMAP_MAX_DRAFT_ATTACHMENT_BYTES).`
    );
  }

  const verdict = sniffContent(params.content);
  if (verdict.executable) {
    throw new ToolInputError(
      `imap-mcp: attachment "${filename}" refused — content bytes match an executable format (${verdict.detectedType ?? 'executable'}).`
    );
  }

  return {
    filename,
    mimeType,
    content: params.content,
    bytes: params.content.length,
    sha256: createHash('sha256').update(params.content).digest('hex'),
    origin: params.origin,
  };
}

/** Enforces aggregate attachment count and combined byte limits. */
export function assertAggregateAttachmentLimits(
  attachments: readonly ResolvedDraftAttachment[],
  limits: DraftAttachmentLimits
): void {
  if (attachments.length > limits.maxAttachments) {
    throw new ToolInputError(
      `imap-mcp: too many draft attachments (${attachments.length}); maximum allowed is ${limits.maxAttachments} (IMAP_MAX_DRAFT_ATTACHMENTS).`
    );
  }
  let totalBytes = 0;
  for (const att of attachments) {
    totalBytes += att.bytes;
  }
  if (totalBytes > limits.maxTotalAttachmentBytes) {
    throw new ToolInputError(
      `imap-mcp: combined draft attachment size (${totalBytes} bytes) exceeds the aggregate limit of ${limits.maxTotalAttachmentBytes} bytes (IMAP_MAX_DRAFT_TOTAL_ATTACHMENT_BYTES).`
    );
  }
}

/**
 * Resolves and validates a list of draft attachment inputs from authorized
 * sources only (MCP materialized temp files, client base64, or authorized
 * IMAP_DOWNLOAD_DIR basenames).
 */
export async function resolveDraftAttachments(
  inputs: readonly DraftAttachmentInput[] | undefined,
  config: Config
): Promise<ResolvedDraftAttachment[]> {
  if (inputs === undefined || inputs.length === 0) return [];

  const limits = getDraftAttachmentLimits(config);
  if (inputs.length > limits.maxAttachments) {
    throw new ToolInputError(
      `imap-mcp: too many draft attachments (${inputs.length}); maximum allowed is ${limits.maxAttachments} (IMAP_MAX_DRAFT_ATTACHMENTS).`
    );
  }

  const resolved: ResolvedDraftAttachment[] = [];

  for (const item of inputs) {
    // Reject forbidden fields immediately with explicit security messages.
    if (item.url !== undefined) {
      throw new ToolInputError(
        'imap-mcp: downloading attachments from arbitrary external URLs is forbidden. Supply a materialized MCP temp_token, inline content_base64, or an authorized download_filename.'
      );
    }
    if (item.file_path !== undefined || item.path !== undefined) {
      throw new ToolInputError(
        'imap-mcp: reading arbitrary server file paths is forbidden. Supply a materialized MCP temp_token, inline content_base64, or an authorized download_filename.'
      );
    }

    const kind = inferAttachmentSource(item);

    if (kind === 'temp_file') {
      const token = item.temp_token?.trim() ?? '';
      if (URL_SCHEME_PATTERN.test(token) || token.includes('/') || token.includes('\\')) {
        throw new ToolInputError(
          'imap-mcp: invalid temp_token — must be a capability token (dl_<64 hex>) materialized by this MCP server.'
        );
      }
      const staged = await resolveTempDownload(token);
      if (staged === undefined) {
        throw new ToolInputError(
          'imap-mcp: temp_token is unknown, expired, or no longer available. Materialize the attachment again with get_attachments or read_archive_entry.'
        );
      }
      const info = await stat(staged.tempPath);
      if (!info.isFile()) {
        throw new ToolInputError('imap-mcp: materialized temp file is not a regular file.');
      }
      if (info.size > limits.maxAttachmentBytes) {
        throw new ToolInputError(
          `imap-mcp: materialized attachment "${staged.filename}" (${info.size} bytes) exceeds the per-attachment limit of ${limits.maxAttachmentBytes} bytes.`
        );
      }
      const content = await readFile(staged.tempPath);
      const filename = item.filename ?? staged.filename;
      const mimeType =
        item.mime_type ??
        (staged.mimeType !== 'application/octet-stream'
          ? staged.mimeType
          : inferMimeFromExtension(extensionOf(filename)));

      resolved.push(
        validateDraftAttachmentPayload(
          { filename, mimeType, content, origin: 'temp_file' },
          limits
        )
      );
      continue;
    }

    if (kind === 'base64') {
      if (item.filename === undefined || item.mime_type === undefined) {
        throw new ToolInputError(
          'imap-mcp: inline base64 draft attachments require both "filename" and "mime_type".'
        );
      }
      const rawB64 = item.content_base64!.replace(/\s+/g, '');
      const maxEncodedChars = Math.ceil((limits.maxAttachmentBytes * 4) / 3) + 16;
      if (rawB64.length > maxEncodedChars) {
        throw new ToolInputError(
          `imap-mcp: inline base64 attachment "${item.filename}" exceeds the per-attachment size limit of ${limits.maxAttachmentBytes} bytes.`
        );
      }
      if (rawB64.length === 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(rawB64) || rawB64.length % 4 !== 0) {
        throw new ToolInputError(
          `imap-mcp: invalid base64 payload for attachment "${item.filename}".`
        );
      }
      const content = Buffer.from(rawB64, 'base64');
      resolved.push(
        validateDraftAttachmentPayload(
          {
            filename: item.filename,
            mimeType: item.mime_type,
            content,
            origin: 'base64',
          },
          limits
        )
      );
      continue;
    }

    // kind === 'download_dir'
    if (config.imap.downloadDir === undefined) {
      throw new ToolInputError(
        'imap-mcp: download_dir attachments are disabled because IMAP_DOWNLOAD_DIR is not configured.'
      );
    }
    const rawRef = item.download_filename?.trim() ?? '';
    if (
      rawRef === '' ||
      rawRef.includes('/') ||
      rawRef.includes('\\') ||
      rawRef.includes('..') ||
      FILENAME_CONTROL_CHARS.test(rawRef) ||
      URL_SCHEME_PATTERN.test(rawRef) ||
      basename(rawRef) !== rawRef
    ) {
      throw new ToolInputError(
        'imap-mcp: download_filename must be a single filename inside IMAP_DOWNLOAD_DIR without path separators, traversal segments, or URL schemes.'
      );
    }
    const baseDirReal = await realpath(config.imap.downloadDir);
    const candidatePath = join(baseDirReal, rawRef);
    let resolvedPath: string;
    try {
      resolvedPath = await realpath(candidatePath);
    } catch {
      throw new ToolInputError(
        `imap-mcp: authorized download file "${rawRef}" was not found in IMAP_DOWNLOAD_DIR.`
      );
    }
    const expectedPrefix = baseDirReal.endsWith(sep)
      ? baseDirReal
      : `${baseDirReal}${sep}`;
    if (!resolvedPath.startsWith(expectedPrefix)) {
      throw new ToolInputError(
        'imap-mcp: refusing to read file outside IMAP_DOWNLOAD_DIR.'
      );
    }
    const info = await stat(resolvedPath);
    if (!info.isFile()) {
      throw new ToolInputError(
        `imap-mcp: "${rawRef}" is not a regular file.`
      );
    }
    if (info.size > limits.maxAttachmentBytes) {
      throw new ToolInputError(
        `imap-mcp: file "${rawRef}" (${info.size} bytes) exceeds the per-attachment limit of ${limits.maxAttachmentBytes} bytes.`
      );
    }
    const content = await readFile(resolvedPath);
    const filename = item.filename ?? rawRef;
    const mimeType =
      item.mime_type ?? inferMimeFromExtension(extensionOf(filename));

    resolved.push(
      validateDraftAttachmentPayload(
        { filename, mimeType, content, origin: 'download_dir' },
        limits
      )
    );
  }

  assertAggregateAttachmentLimits(resolved, limits);
  return resolved;
}

function inferAttachmentSource(
  item: DraftAttachmentInput
): 'temp_file' | 'base64' | 'download_dir' {
  const present: Array<'temp_file' | 'base64' | 'download_dir'> = [];
  if (item.temp_token !== undefined) present.push('temp_file');
  if (item.content_base64 !== undefined) present.push('base64');
  if (item.download_filename !== undefined) present.push('download_dir');

  if (present.length === 0) {
    throw new ToolInputError(
      'imap-mcp: each draft attachment must specify exactly one source: "temp_token", "content_base64", or "download_filename".'
    );
  }
  if (present.length > 1) {
    throw new ToolInputError(
      'imap-mcp: each draft attachment must specify only one of "temp_token", "content_base64", or "download_filename".'
    );
  }
  const detected = present[0]!;
  if (item.source !== undefined && item.source !== detected) {
    throw new ToolInputError(
      `imap-mcp: attachment source "${item.source}" does not match the provided field ("${detected}").`
    );
  }
  return detected;
}
