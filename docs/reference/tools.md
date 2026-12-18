# Tools

Seventeen tools: nine read, eight write. The write tools are **not registered** unless
`IMAP_READ_ONLY=false` — and it defaults to `true`, so an unconfigured server offers
the six read tools alone.

Beyond that, `IMAP_ALLOW_TOOLS` and `IMAP_DENY_TOOLS` narrow the list further, and
`IMAP_ALLOW_TOOLS=essential` selects the six marked **essential** below — see
[choosing the tools that load](/guide/configuration#choosing-the-tools-that-load).

## Read tools

Registered always.

| Tool                   | Description                                                                                              |
| ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `list_mailboxes`       | The folder tree, with the special-use flags the server reports (`\Drafts`, `\Sent`, …). **essential**     |
| `list_new_messages`    | What the assistant has not seen yet, tracked with its own IMAP keyword rather than `\Seen`. **essential** |
| `list_messages`        | Search and list a mailbox: by sender, subject, date range, flags. **essential**                           |
| `get_message`          | One message, body fenced as untrusted content. **essential**                                             |
| `get_attachments`      | Attachment metadata, small ones inline, controlled downloads, and document text with `mode: "text"`      |
| `list_archive_entries` | Inspect files inside a ZIP attachment with magic-byte and ZIP-bomb checks                                |
| `read_archive_entry`   | Extract paginated text (with PDF page markers) or materialize a file from inside a ZIP attachment        |
| `get_server_info`      | Server version, build commit, SDK version, confirmation mode (`ELICITATION`), capabilities, limits, selective permanent delete (`UIDPLUS`), draft attachments, draft updates, batch operations, and whether write tools are registered |
| `diagnose_imap_connection` | Read-only step-by-step diagnostics for DNS, TCP, TLS, IMAP authentication, and backoff state         |

## Write tools

Registered only when `IMAP_READ_ONLY=false`.

| Tool                   | Description                                                                             |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `set_message_flags`    | Set or clear flags and keywords — read, flagged, and the assistant's own. **essential**  |
| `mark_messages_read`   | Mark messages as read (\Seen) or unread by UID with server verification.                 |
| `move_messages` 👤     | Move or copy messages between folders. **essential**                                     |
| `delete_messages` 👤   | Move to `\Trash` (`permanent=false`, default) or selectively expunge via `UIDPLUS` (`permanent=true`), with 5-minute preview confirmation and post-delete verification |
| `batch_mailbox_operations` 👤 | Prepare and execute heterogeneous batches (multi-folder moves, spam recovery, Trash/permanent deletes with `UIDPLUS`, draft deletion, read/unread flags) under one immutable SHA-256 manifest, one `confirm_token`, live `UIDVALIDITY` checks, and direct IMAP verification |
| `save_draft`           | Append a plain-text or `multipart/mixed` draft (with optional validated attachments) to Drafts and verify it on IMAP. This server never **sends** anything |
| `update_draft`         | Safely replace an existing draft via `APPEND`, verification, and selective `UID EXPUNGE` (`UIDPLUS`), preserving the previous draft on failure. Never **sends** mail |
| `manage_mailbox` 👤    | Create, rename and delete folders — 👤 for `delete`, 🔒 for `rename`, nothing for `create` |

👤 **asks a person** through MCP elicitation, a dialog the model cannot answer on its
behalf. 🔒 uses the two-call `confirm_token` only. Where a 👤 tool's client cannot show
a dialog it falls back to 🔒, and `ELICITATION=false` takes that fallback deliberately.
See [Asking a person](/guide/approval).

Every tool declares an `outputSchema` and answers with `structuredContent` beside
the text block, so a client can use a result without parsing prose. Every tool
that reports anything out of the mailbox carries `untrusted: true` and
`source: "imap"` as fields — only `get_server_info` and the six write tools are
without it. `get_message` and a text attachment keep the nonce fence in the text
block and state the same fields in the structured half; an image attachment
keeps its bytes in the content block rather than repeating the base64.

Every tool declares all four MCP annotations — `readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint`. `get_attachments` carries the only *computed* one in
the family: it is `readOnlyHint: true` until `IMAP_DOWNLOAD_DIR` is set, because from
then on it writes files.

## Reading a document

`get_attachments` takes a `mode`. `auto` reads small text and images inline, saves to
disk where `IMAP_DOWNLOAD_DIR` is set, and otherwise extracts the text of a PDF, Word,
Excel, PowerPoint or OpenDocument file. `inline` always returns the content, `file`
always saves it, and `text` always extracts.

`mode: "text"` is the only way to read a document from a client that cannot reach this
server's filesystem — which is every remote one. It returns the text fenced as untrusted
content, with `offset` and `max_chars` to page through anything longer than one result
can hold; the answer carries `next_offset`, `total_chars` and `returned_chars`, and the
notes spell out the exact follow-up call. The listing marks each part `extractable`, so
the choice can be made before anything is fetched.

Spreadsheets come back as tab-separated values with a `== Sheet: name ==` heading per
tab; presentations get a heading per slide.

There is no OCR. A scanned PDF has no text layer, and the refusal says so and names the
two ways to get the bytes instead — rather than returning an empty string that reads
like an empty document.

## Resources, which the filter does not cover

Attachments are also exposed as MCP **resources**. `IMAP_ALLOW_TOOLS` narrows
`tools/list`, not `resources/list`, so a filtered server still serves those.
`IMAP_DOWNLOAD_DIR` and the attachment type allowlist are what constrain them. Note that
resources carry the raw bytes: the text extraction above is on the tool only, because
extracted text is the sender's text and belongs inside the nonce fence, which a resource
has nowhere to put.

## Selective deletion and draft lifecycle

### Selective deletion

- `permanent: false` (default): dynamically resolves the `\Trash` special-use folder and moves only the selected UIDs there, verifying removal from the source folder.
- `permanent: true`: requires IMAP `UIDPLUS` (RFC 4315), validates `UIDVALIDITY`, marks only the selected UIDs with `\Deleted` (`UID STORE`), and expunges strictly those UIDs (`UID EXPUNGE`). Never runs global `EXPUNGE` or `CLOSE`, and fails safely without modifying any messages if `UIDPLUS` is absent.
- Two-phase confirmation: first call returns a non-destructive preview (senders, subjects, UIDs, mailbox, `UIDVALIDITY`) and a single-use `confirm_token` valid for 5 minutes bound to account, mailbox, `UIDVALIDITY`, normalized UIDs, operation, and `permanent` mode.

Example (permanent delete):
```json
{ "mailbox": "Trash", "uids": [101, 102], "permanent": true }
```
Then confirm with the returned `confirm_token` and identical arguments.

### Draft attachments

Accepts an optional `attachments` array from authorized sources only:
- `temp_token`: a file previously materialized by this MCP (`get_attachments` / `read_archive_entry`).
- `content_base64` with `filename` and `mime_type`: inline bytes supplied by the client.
- `download_filename`: a single filename inside `IMAP_DOWNLOAD_DIR` (only when configured).

Arbitrary server paths and external URLs are refused. Builds RFC 2046 `multipart/mixed` preserving `In-Reply-To` and `References`, verifies all attachments on IMAP after `APPEND`, and returns `uid` and `uid_validity`.

### Consolidated heterogeneous batches (`batch_mailbox_operations`)

Combines moves/copies across multiple folders, spam recovery to `INBOX`, moves to `\Trash`, selective permanent deletions (`UIDPLUS`), draft removals, and read/unread updates under a single immutable SHA-256 `manifest_hash` and a single-use `confirm_token` (5-minute TTL). Any change to UIDs, destinations, mailboxes, `UIDVALIDITY`, or operation types invalidates the token. Every operation is verified directly on IMAP without blind retries on connection drops.

### Updating existing drafts

Replaces an existing draft safely without risking data loss: reads and parses the existing draft, merges recipients, subject, body, threading, and attachments (`preserve`, `replace`, `append`, or `remove_attachment_filenames`), appends and verifies the new draft, and only then selectively removes the old draft UID via `UIDPLUS` (`UID EXPUNGE`). If creation or verification fails, the previous draft remains untouched.
