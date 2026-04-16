# AGENTS.md-Driven Compaction Policy Design

## Summary

Add an extension-managed compaction policy that lets users define compaction behavior inside a dedicated `<compaction-policy>` block in `AGENTS.md`. The extension reads and parses the raw context file, applies the policy during `session_before_compact`, and falls back to default compaction on parse or runtime failure.

The first version targets manual and auto compaction only. Branch summarization via `/tree` is intentionally out of scope for v1.

## Problem

Pi already supports custom compaction through extensions, but the policy currently lives in code. Users need a project-local way to declare what must survive compaction without editing extension code.

For this project, the required policy is:

1. Architecture decisions must not be abstracted away.
2. Modified files and key changes must survive.
3. Validation status must be explicit as pass/fail.
4. Unresolved TODOs and rollback notes must survive.
5. Tool output can be compressed to conclusions only.
6. Identifiers must remain exact. UUIDs, hashes, IPs, ports, URLs, PR numbers, commit hashes, and filenames must never drift.

## Goals

- Allow users to configure compaction behavior in `AGENTS.md`.
- Keep the configuration human-readable and stable to parse.
- Preserve continuation-critical state in a structured summary.
- Guarantee identifier retention through mechanical checks, not prompt wording alone.
- Fail safely by falling back to Pi's default compaction.

## Non-Goals

- Replacing Pi core compaction implementation.
- Supporting arbitrary user-defined schemas in v1.
- Applying the policy to `/tree` branch summarization in v1.
- Making the LLM infer policy from freeform prose alone.

## Recommended User-Facing Syntax

Users add a dedicated block to `AGENTS.md`:

```md
<compaction-policy>
version: 1
scope: compact
format: structured-markdown

preserve:
  architecture-decisions: verbatim
  modified-files: required
  key-changes: required
  validation-status: required
  unresolved-todos: required
  rollback-notes: required
  identifiers: verbatim

tool-output:
  mode: key-conclusions-only

identifier-types:
  - uuid
  - hash
  - ip
  - port
  - url
  - filename
  - pr-number
  - commit-hash

sections:
  - Architecture Decisions
  - Modified Files and Key Changes
  - Validation Status
  - Unresolved TODOs
  - Rollback Notes
  - Key Tool Conclusions
  - Preserved Identifiers

instructions: |
  Preserve architecture decisions exactly when present.
  Keep validation results explicitly marked as PASS or FAIL.
  Tool output should be reduced to conclusions only unless exact values are required to continue.
  Never alter identifiers. UUIDs, hashes, IPs, ports, URLs, PR numbers, commit hashes, and filenames must remain byte-for-byte unchanged.
</compaction-policy>
```

## Why This Syntax

- The outer tag is easy to locate with a deterministic parser.
- The inside remains familiar YAML-like text for humans.
- `version` gives an upgrade path.
- `instructions` gives users project-specific flexibility without opening the whole format.
- The config is explicit enough to avoid brittle natural-language inference.

## Parsing Contract

V1 does not use an informal “YAML-like” parser. It uses a strict two-step contract:

1. Extract the first `<compaction-policy>...</compaction-policy>` block from the winning source file.
2. Parse the inner body with the repository's existing `yaml` dependency as a strict YAML subset.

V1 parser rules:

- exactly one policy block is allowed in the winning file
- duplicate top-level or nested keys make the block invalid
- tab indentation is invalid
- comments are allowed only if supported by the YAML parser without changing key meaning
- `instructions: |` multiline block syntax is supported
- quoted and unquoted scalar values are supported
- missing required fields make the block invalid
- unknown optional fields are ignored with a warning

If extraction or YAML parsing fails, custom compaction is disabled for that session and Pi falls back to default compaction.

## Configuration Semantics

### `version`

- Required.
- `1` is the only accepted value in v1.
- Unknown versions trigger fallback to default compaction plus a warning.

### `scope`

- Required.
- `compact` is the only supported value in v1.
- Future values may include `tree` or `compact-and-tree`.

### `format`

- Required.
- `structured-markdown` is the only supported value in v1.
- The summary must use a predictable section-based markdown layout.

### `preserve`

Defines which semantic buckets are mandatory. v1 supports these keys only:

- `architecture-decisions`
- `modified-files`
- `key-changes`
- `validation-status`
- `unresolved-todos`
- `rollback-notes`
- `identifiers`

Allowed values in v1:

- `required`
- `verbatim`

Interpretation:

- `required`: the section or data class must appear in the summary.
- `verbatim`: the extension must bias the summarizer toward exact carry-forward. For identifiers, this is enforced programmatically after generation.

### `tool-output.mode`

Supported values in v1:

- `key-conclusions-only`

This means the summary should omit raw logs and verbose output unless exact values are continuation-critical.

### `identifier-types`

Determines which exact-value classes the extension must extract and preserve. Supported values in v1:

- `uuid`
- `hash` (generic non-git hashes or opaque hex identifiers)
- `ip`
- `port`
- `url`
- `filename`
- `pr-number` (pull-request references only; issue references are out of scope in v1 unless explicitly promoted later)
- `commit-hash` (git commit SHA values)

### `sections`

Defines the required output order. In v1, the extension validates the section names against a known allowlist.

- duplicate section names are invalid
- unknown section names are invalid if listed explicitly in `sections`
- required but empty sections must still be emitted with a canonical empty marker such as `- None recorded.`

### `instructions`

Optional freeform prompt text appended after the extension's default policy prompt.

## Source Resolution and Precedence

The extension must read raw context files directly instead of reverse-parsing `ctx.getSystemPrompt()`.

Directory scan order mirrors current context-file loading semantics:

1. global agent dir
2. ancestors from repository root toward `cwd`

Within each directory, file preference mirrors core behavior:

1. `AGENTS.md`
2. `CLAUDE.md`

Policy precedence then becomes local-last: the last valid matching policy discovered in that scan wins.

Resolution order at the policy level therefore becomes:

1. Closest project-local `AGENTS.md`
2. Closest project-local `CLAUDE.md`
3. Nearest ancestor `AGENTS.md` / `CLAUDE.md`
4. Global `~/.pi/agent/AGENTS.md`

Behavior:

- If both `AGENTS.md` and `CLAUDE.md` exist in the same directory, `AGENTS.md` wins.
- If multiple files contain a policy block, the nearest valid one wins and lower-priority matches emit a warning.
- If no policy block is found, the extension does nothing and Pi uses default compaction.
- In v1, policy discovery is independent of `--no-context-files`; this is intentional because the policy is treated as extension configuration, not prompt context.
- `/reload` must invalidate the cached parsed policy regardless of mtime heuristics.

## Runtime Architecture

### Extension Entry Point

The feature lives entirely in an extension loaded from `.pi/extensions/` or `~/.pi/agent/extensions/`.

Primary hook:

- `session_before_compact`

The extension returns a custom `compaction` result when the policy is valid and summary generation succeeds.

### Lifecycle

1. On `session_start` or first compaction attempt, discover the active policy source file.
2. Parse and validate the `<compaction-policy>` block.
3. Cache the parsed result keyed by source file path and mtime.
4. On `session_before_compact`, build the summarization input from:
   - `preparation.messagesToSummarize`
   - `preparation.turnPrefixMessages`
   - `preparation.previousSummary`
   - `preparation.fileOps`
   - `preparation.tokensBefore`
   - `preparation.firstKeptEntryId`
   - `event.customInstructions`
5. Extract identifiers from the conversation text before the LLM call.
6. Compute modified/read file lists from `preparation.fileOps`; this is the canonical source for the `Modified Files and Key Changes` section.
7. Build the structured prompt using the validated policy.
8. Call the summarization model.
9. Post-validate the summary for structure and required identifiers.
10. Append any missing identifiers under `## Preserved Identifiers`.
11. Return `compaction` to Pi.

## Prompt Construction

The extension owns a fixed prompt skeleton in code. User policy augments this skeleton but does not replace it.

Base prompt requirements:

- Output structured markdown only.
- Use the exact configured section order.
- Preserve architecture decisions.
- List modified files with key change summaries.
- Mark validation entries as `PASS`, `FAIL`, or `NOT RUN`.
- Keep unresolved TODOs and rollback notes.
- Compress tool outputs to conclusions only.
- Preserve identifiers exactly.

The extension appends:

1. The validated `instructions` text.
2. Manual `/compact <custom instructions>` text, if provided, after policy instructions so ad-hoc focus can narrow the current run without replacing the policy.
3. A machine-generated list of exact identifiers that must survive.
4. Canonical modified/read file lists derived from `fileOps`.
5. The serialized conversation text.

Manual `customInstructions` never override the policy contract. They only refine emphasis for the current compaction call.

## Identifier Preservation Strategy

Identifier retention must not depend on the model alone.

### Pre-Extraction

Before summarization, the extension extracts identifiers from the summarization input using regex and path heuristics.

Initial extraction set:

- UUIDs
- git commit SHAs
- generic opaque hashes when they are clearly standalone identifiers rather than ordinary prose
- URLs
- IPv4 addresses
- `host:port` and plain port mentions where confidence is high
- repo-relative paths and filenames
- PR references such as `#123` only when surrounding context indicates a pull request

### Prompt Injection

The extracted identifiers are included in a mandatory checklist section in the summarization prompt.

### Post-Validation

After generation, the extension verifies that all extracted high-confidence identifiers appear in the summary.

If any are missing:

- The summary is not discarded.
- The extension appends a `## Preserved Identifiers` section containing the missing values verbatim.

Normalization rules:

- preserve original casing
- deduplicate exact repeated values
- maintain stable output ordering by first appearance in source text

This converts identifier preservation from a best-effort prompt rule into a deterministic guarantee.

## Split-Turn Behavior

If `preparation.isSplitTurn` is true, the extension still emits the same canonical section layout.

- context from `turnPrefixMessages` is merged into the normal sections rather than creating a split-turn-only section
- early decisions and progress from the oversized turn feed into `Architecture Decisions`, `Modified Files and Key Changes`, and `Key Tool Conclusions`
- the validator still enforces the same output contract

## Summary Output Contract

For the current project policy, the summary must use this section shape:

```md
## Architecture Decisions
- ...

## Modified Files and Key Changes
- `path/to/file.ts`: ...

## Validation Status
- PASS — `npm run check`
- FAIL — `npx tsx ...`
- NOT RUN — ...

## Unresolved TODOs
- ...

## Rollback Notes
- ...

## Key Tool Conclusions
- ...

## Preserved Identifiers
- `7d1f0b7e-...`
- `abc1234`
- `https://...`
```

Rules:

- File paths must be rendered in code formatting.
- Validation states must be explicit and normalized.
- Tool output must never include long raw logs in this format.
- The `Preserved Identifiers` section may be empty only if no identifiers were extracted.
- Required sections with no data must contain `- None recorded.` or another single canonical empty marker chosen by the implementation and used consistently.

## Post-Generation Validation

The extension must validate the model output before returning custom compaction.

Required checks:

- all required section headings are present
- section order matches the configured `sections`
- validation entries use only `PASS`, `FAIL`, or `NOT RUN`
- the modified files section includes canonical file paths from `fileOps` when any were recorded
- extracted identifiers are present or re-appended

If structural validation fails and deterministic repair is not sufficient, the extension must fall back to default compaction.

## Error Handling and Fallback

### Missing Policy Block

- No custom compaction.
- Pi falls back to default behavior.

### Malformed Policy Block

- Emit a warning.
- Pi falls back to default compaction.

### Unsupported Version or Fields

- Emit a warning.
- Pi falls back to default compaction if core required fields are invalid.
- Ignore unknown optional fields when safe.

### Structurally Invalid Summary

- Attempt deterministic repair only for missing identifiers and empty required sections.
- If section order, required headings, or validation normalization cannot be repaired safely, fall back to default compaction.

### Model/Auth Failure During Custom Summary

- Emit a warning.
- Return `undefined` so Pi falls back to default compaction.

### Partial Identifier Loss

- Do not fail compaction.
- Append missing identifiers under `## Preserved Identifiers`.

## Observability

The extension should notify in interactive mode when:

- A custom policy is loaded, including the source file path.
- The policy is invalid and default compaction is used.
- Missing identifiers were re-appended after summary generation.

These notifications should be informational and non-blocking.

## Testing Strategy

### Parser Tests

- Valid `<compaction-policy>` block parses correctly.
- Missing end tag fails gracefully.
- Unsupported `version` falls back.
- Duplicate keys fail parsing.
- Unknown optional fields do not crash parsing.
- Multiple candidate files follow nearest-first precedence.
- `AGENTS.md` beats `CLAUDE.md` in the same directory.
- Multiple policy blocks in one file fail safely.

### Prompt Construction Tests

- Required sections appear in the right order.
- User `instructions` are appended.
- Manual `/compact <custom instructions>` are appended after policy instructions.
- Identifier checklist is included.
- Canonical file lists from `fileOps` are included.

### Compaction Behavior Tests

- Conversation containing UUIDs, commit hashes, URLs, and file paths preserves them in output.
- Validation output is normalized to `PASS` / `FAIL` / `NOT RUN`.
- Tool-heavy transcripts are compressed to conclusions.
- If the summarization model is unavailable, default compaction still runs.
- Required empty sections are emitted with the canonical empty marker.
- Structurally invalid model output falls back safely.

### Regression Tests

- Repeated compactions preserve identifier continuity.
- Split-turn compaction still honors the custom policy.
- Cache invalidation on `/reload` re-reads the active policy.

## Implementation Notes

- Reuse Pi exports for serialization where possible:
  - `convertToLlm(...)`
  - `serializeConversation(...)`
- Follow the supported extension pattern used by `examples/extensions/custom-compaction.ts`.
- Keep this entirely out of core for v1.
- Store any extension-specific metadata in `details` only if later iterations need traceability.

## Future Extensions

Potential v2 work:

- Apply the same policy to `session_before_tree`.
- Add a stricter structured schema for architecture decisions.
- Add an optional `identifier-policy: strict|best-effort` mode.
- Add session-level metrics for custom compaction success and fallback rate.

## Acceptance Criteria

- Users can define a compaction policy in `AGENTS.md` using a dedicated block.
- The extension applies the policy during manual and auto compaction.
- The summary preserves the project's required continuation state.
- Identifiers survive compaction exactly even if the LLM omits them.
- Failure cases safely fall back to Pi's default compaction.
