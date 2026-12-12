# Publy Agent CLI contract (development build)

[简体中文](agent-cli.zh-CN.md) · English

Publy CLI is the **editor-independent automation interface** for a saved
Markdown file. Obsidian is the recommended writing experience;
other programs or Agents may invoke the same CLI against an ordinary Markdown
file. **WeChat Official Account drafts are the only delivery destination.**
No cross-platform publishing, automatic mass-send, or public posting.

> This documents a developer-built TypeScript CLI, not an already released
> standalone Racket/native installer. Supported retail installation and real
> account acceptance remain open under #18, #25, #7 and #12.

## Discover capabilities before calling commands

```sh
publy capabilities --json
publy check "/path/to/article.md" --json
publy preview "/path/to/article.md" --json --out "/tmp/publy-review.html"
publy render "/path/to/article.md" --json
publy theme ls --json
publy theme preview medium --json
publy account list --json
publy account add Work --theme claude --json  # explicit local mutation; user approval required
publy quota --json
publy jobs list --json
publy history --json
publy tunnel --json  # explicit network action; starts/configures SSH
```

`capabilities --json` runs without a network connection, account, browser or
side effects and returns a **versioned** manifest. Each command declares its
`json` support, `network` behavior, `effect`, `usage` example,
`prerequisites` (stable tokens such as `markdown-file`, `configured-server`,
`api-key`, `wechat-account`, `config.tunnel`) and `requiresUserApproval`.
Every advertised command currently supports `--json`; treat the manifest, not
this document, as the source of truth for a given build.
`account add <name> --json` returns an `account-add` object with `ACCOUNT_SAVED`, `ACCOUNT_NAME_INVALID`, `CONFIG_INVALID` or `CONFIG_WRITE_FAILED`. It does not echo App IDs, author metadata or configuration contents; omitted options preserve existing fields. This local mutation requires explicit user approval.

`publy tunnel --json` reports `status:"up"` with `localPort`, `remotePort` and
`server`, or `ok:false` with `TUNNEL_NOT_CONFIGURED` (no config; exit 1) or
`TUNNEL_UNREACHABLE` (exit 5). `startedByThisCall` and `networkUsed` are false
when the local port was already listening, so a read does not claim network
use. The command may start SSH and therefore requires explicit user approval.

A `DRAFT_OUTCOME_UNKNOWN` response to `publish --json` is reported as
`status:"unknown"` with the original request ID (exit 5). The server keeps an
unresolved keyed immediate request blocked after restart; query its result and
inspect WeChat drafts rather than replaying it. This is a development-source
contract, not an exactly-once guarantee. A specific `WECHAT_<code>` response
from the server is an explicit rejection and is reported as `rejected`;
unrecognized server failures remain unknown.

`config set <key> <value> --json` returns a single `config-set` object (`CONFIG_SAVED`, `CONFIG_KEY_INVALID`, `CONFIG_INVALID` or `CONFIG_WRITE_FAILED`) without ever echoing values, including API keys or credential-bearing URLs. Use `config set api_key --stdin --json` to read one key from a pipe with no positional value. Invalid input returns `CONFIG_STDIN_INVALID`. A missing value without `--stdin` returns `CONFIG_VALUE_REQUIRED`. This is a local mutation and requires the operator's approval.
`jobs cancel --json` and `jobs retry --json` now return structured results,
but are **mutating operations requiring explicit user approval**. If their
network outcome is uncertain, they return `status:"unknown"` with the original
job ID; query `jobs list --json` before deciding what to do next.
An interrupted draft job is never blindly re-submitted: retry only reconciles
an exact confirmed local record, or re-admits a proven pre-submission failure.
HTTP 409 `DRAFT_OUTCOME_UNKNOWN` / `IDEMPOTENCY_CONFLICT` requires remote
draft inspection; retain the original account, job and request identity.
Those remaining commands' `json:false` entry is deliberate, not hidden implementation detail.

## Structured local review

```sh
publy check article.md --json
publy preview article.md --json
publy preview image-post.md --json
```

For `preview --json`, stdout is exactly **one JSON object** with
`schemaVersion:1`, `kind:"local-preview"`, `ok`, `source`, `output`
(on success), `problems` and `submitted:false`, `networkUsed:false`.
It **never launches the browser**, even without `--no-open`. It writes a
private self-contained HTML file (which may contain confidential note/image
bytes). Clean up the preview file/directory after reviewing it.

For `--format cards`, the generated review contains the actual PNG cards;
if a font is unavailable it **fails without fetching fonts**. A preview with
blocking problems may still be written for human review, but exits with 4
and has `ok:false` in JSON mode. Neither `check` nor `preview` creates
a WeChat draft.

### Publication format

When `capabilities --json` advertises `publicationFormats`, pass the same `--format article|image|cards` to `check`, `preview`, and `publish` to choose one operation without modifying the Markdown. `formatSource` is `choice` or `default`; frontmatter never controls publication. `publish` requires an explicit `--format` (`FORMAT_REQUIRED`, exit 2). Common operation options are `--title`, `--cover`, `--theme`, `--author`, `--digest`, `--caption` / `--caption-file`; reuse them for check, preview and publish. Invalid values return `FORMAT_INVALID` before submission. Inspect the preview for the selected format; do not infer it from length or images. Without `--theme`, `publish` applies the selected account's saved theme (`account add --theme`) when it fits the format; a saved theme that does not fit is reported in `warnings` and the default theme is used. `check`, `preview`, `render` and `card` read no account, so pass `--theme` to them explicitly when the draft must match the preview. The reusable [Publy publishing skill](../skills/publy-publish/SKILL.md) describes the agent workflow.

## Raw HTML export and bundled theme discovery

`render --json` creates a permission-limited local HTML file and returns
`kind:"html-render"`, `output`, `attachmentCount`, `problems`, and
`containsAttachmentReferences`. Unlike `preview`, this is **raw WeChat
render HTML**: `attachment://` placeholders still require the Publy media
submission workflow; it is not automatically paste-ready. The source never
changes, an existing output requires explicit `--force`, and the command
never uploads or publishes anything.

`theme ls --json` returns bundled article/card names plus `installedArticleThemes` metadata with `source:"bundled"` and `networkUsed:false`. Listing remains offline. `theme pack`, `add`, `update` and `remove` write local files and require the user's approval. Pack refuses to overwrite an output. HTTPS add/update requires a caller-supplied full-file `--sha256`, does not follow redirects and reports `networkUsed`; local sources remain offline. Successful mutations return `kind:"theme-bundle"`, `ok:true` and a stable `code`; invalid bundles or failed writes return specific `THEME_*` codes (exit 2), including `THEME_HASH_MISMATCH`, `THEME_UNSAFE_CSS`, `THEME_EXISTS` and `THEME_NOT_FOUND`. A checksum does not authenticate an author. `theme pack --sign-key <pem>` can emit a signed `publy-theme-v2` bundle (Ed25519 over the metadata and CSS hash), and `theme add/update --trusted-key <base64>` refuses anything not signed by that exact key; the signature proves possession of the key, not identity. See the [theme instructions](USER-GUIDE.md#use-a-standalone-article-theme-cli-development-build).

`theme preview <name> --json` renders a private HTML sample without network
access or opening a browser, returning `kind:"theme-preview"`, `output`, the
theme type, and `networkUsed:false`. Unknown themes return `UNKNOWN_THEME`
(exit 2); rendering failures return `THEME_PREVIEW_FAILED` (exit 3). If an
article and card theme share a name, the existing card-first rule applies.

## Network submission and reconciliation

```sh
# This command CREATES a WeChat draft after explicit user approval.
publy publish article.md --format article --account "my-wechat-account" --json

# When a request has unknown outcome, query the SAME id:
publy publish-result <requestId> --json
```

A successful publish returns `kind:"publish-result"`, `ok:true`,
`status:"confirmed"|"scheduled"`, `requestId` and the named account.
Offline failures return `ok:false`, `status:"not_submitted"` and a code.
A network exception returns `status:"unknown"`, `submitted:null`,
`requestId`. HTTP 5xx is also conservatively an unknown outcome;
HTTP 4xx is `status:"rejected"`. **Never treat unknown as failed** and
blindly retry as a new submission. The original idempotency key is part of
the recovery protocol, not a guarantee of end-to-end exactly once.

Server lookup (`publish-result --json`) returns the same server state;
an unknown result exits with code 4, even in JSON mode. Check the WeChat
draft backend where necessary.

## Draft box evidence and cleanup

```sh
# Read-only listing of the real WeChat draft box (never creates anything):
publy draft list --account "my-wechat-account" --json

# Delete one draft by media_id (irreversible on WeChat's side):
publy draft delete <mediaId> --account "my-wechat-account" --json
```

`draft list` returns `kind:"draft-list"`, the account, `totalCount`,
`complete` (whether the listing covers the whole box) and `drafts[]` with
`mediaId`, `title` and `updateTime`. This is the live evidence for
reconciling an unknown publish outcome against what actually landed, and
for telling re-published batches apart by time instead of guessing. A lost
DELETE response reports `status:"unknown"` — the draft may or may not be
gone on WeChat's side; re-check with `draft list` before acting again.
Deleting is a state-changing action: pick the target from a listing with
the user's approval, never by guessing media IDs.

## Tool-use safety and exit statuses

- Reading, checking and previewing are safe autonomous operations, but
  do not copy or upload source notes without the user's knowledge.
- Before `publish`, show the user the **source file, account and draft-only
  destination**; obtain approval for creating that draft. Scheduling or
  cancelling jobs are separate explicit actions.
- Agent-mode JSON belongs on **stdout**; diagnostics belong on **stderr**.
  Never parse human wording or rely only on exit status.
- Exit status: `0` success; `1` usage/config input; `2` bad file/output;
  `3` local renderer unavailable; `4` media/card blockers or unknown
  lookup; `5` server/network issue. These are the implemented statuses
  of the described commands, not a promise that every old command is uniform.
- No current MCP server is being claimed by this contract. CLI subprocess
  calls are the stable integration seam; an MCP adapter can be added only
  as a thin translation layer when needed.

Agent call flow: **discover → check → preview → user approves selected
account → publish → verify/reconcile**.
