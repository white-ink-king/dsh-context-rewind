import { TOOL_NAMES } from './tool-shared.js'

export function createToolDefinitions({ wrapExecute, output, ...handlers }) {
  const { handleOutline, handleExtract, handleSearch, handlePrepare, handleCommit, handleOneStep } = handlers

  const definitions = [
    {
      name: TOOL_NAMES.outline,
      description: [
        'Inspect this session\'s rewind lineage and history. Shows the ancestor chain, this session, and descendant branches; stable rewind boundaries; recent checkpoints; existing rewind plans; and a window of session events with previews.',
        'Read-only. Use it before any rewind to find a stable target_seq, or to decide which context range/event to extract or search.',
        'Set compact=true for a smaller result shape (fewer records, shorter previews, fewer lineage/checkpoint entries). Ancestors and descendants of the current branch are visible, but sibling branches are deliberately isolated.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string', description: 'Optional session id inside the current lineage; defaults to the current session.' },
          around_seq: { type: 'integer', minimum: 0, description: 'Optional event seq to center the outline/boundaries window on.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Number of event records in the outline window (default 60).' },
          types: { type: 'array', items: { type: 'string' }, description: 'Optional event type filter, e.g. ["message","tool"] or exact types like "user/message".' },
          compact: { type: 'boolean', description: 'Return a smaller outline (default false). Stable boundaries and seqs remain accurate for rewind targets.' },
        },
      },
      output,
      execute: wrapExecute(TOOL_NAMES.outline, handleOutline),
    },
    {
      name: TOOL_NAMES.extract,
      description: [
        'Extract full text of a single event, a seq range, or a whole session inside the current lineage for precise recall of earlier decisions, requirements, discussions, tool arguments, and results.',
        'Read-only and lossless up to max_chars; chunks can be paged with char_offset. Use this for exact quoting or recovery, not for mutating state.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: { type: 'string', description: 'Optional session id inside the current lineage; defaults to the current session.' },
          seq: { type: 'integer', minimum: 0, description: 'Exact event seq to extract.' },
          from_seq: { type: 'integer', minimum: 0, description: 'Start seq of an inclusive range.' },
          to_seq: { type: 'integer', minimum: 0, description: 'End seq of an inclusive range (with from_seq; defaults to session end when omitted).' },
          types: { type: 'array', items: { type: 'string' }, description: 'Optional event type filter.' },
          max_chars: { type: 'integer', minimum: 1, maximum: 200000, description: 'Maximum returned text characters (server caps this at the configured maxExtractChars).' },
          char_offset: { type: 'integer', minimum: 0, description: 'Character offset for paging through a large extraction.' },
        },
      },
      output,
      execute: wrapExecute(TOOL_NAMES.extract, handleExtract),
    },
    {
      name: TOOL_NAMES.search,
      description: [
        'Search session event text for keywords or a regular expression without extracting whole events. Searches message text, tool calls/results, and todo writes (reasoning blocks are excluded).',
        'Read-only. Searches the current session by default, another session inside the current lineage with session_id, or the whole lineage with all_lineage=true. Returns seqs; follow with context_history_extract for full text.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 500, description: 'Keyword or regular expression (when regex=true).' },
          session_id: { type: 'string', description: 'Optional session id inside the current lineage. Do not combine with all_lineage=true.' },
          all_lineage: { type: 'boolean', description: 'Search the whole current lineage (up to 50 sessions); cannot be combined with session_id (default false).' },
          regex: { type: 'boolean', description: 'Treat query as a regular expression (default false: literal text). Regex length is limited to 200 (longer queries return INVALID_REGEX); backreferences, nested quantifiers and repetition bounds above 1000 return UNSAFE_REGEX. Use a literal query or simplify the expression.' },
          case_sensitive: { type: 'boolean', description: 'Case-sensitive matching (default false).' },
          types: { type: 'array', items: { type: 'string' }, description: 'Optional event type filter, e.g. ["message"] or exact types like "user/message".' },
          from_seq: { type: 'integer', minimum: 0, description: 'Optional inclusive start seq filter.' },
          to_seq: { type: 'integer', minimum: 0, description: 'Optional inclusive end seq filter.' },
          max_results: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum matching events to return across all searched sessions (default 20).' },
        },
        required: ['query'],
      },
      output,
      execute: wrapExecute(TOOL_NAMES.search, handleSearch),
    },
    {
      name: TOOL_NAMES.prepare,
      description: [
        'Prepare a rewind plan targeting a stable boundary seq in the current session. Does NOT fork, retire, or modify any file.',
        'With restore_files=true (default) it selects a checkpoint covering all mutating tool calls up to the retained boundary, scans the workspace, checks drift, and records a complete file-restore preview and validation. With restore_files=false it plans a conversation-only branch.',
        'Sensitive files (for example .env, private keys and credentials files) are excluded by default, along with .git, configured excludeGlobs and rules in each root .dshignore. Sensitive files must be captured with config.includeSensitive=true before snapshots are taken; include_sensitive=true can restore only sensitive files already captured in the chosen snapshot and never recovers or deletes secrets that were never stored.',
        'Always show the returned plan to the user and wait for explicit confirmation before calling context_rewind_commit or context_rewind.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target_seq: { type: 'integer', minimum: 0, description: 'Stable boundary seq to rewind to. For a before-user boundary, the parent keeps events up to target_seq-1 and the user message at target_seq is discarded.' },
          restore_files: { type: 'boolean', description: 'Whether the plan must restore workspace files after branching (default true).' },
          checkpoint_id: { type: 'string', description: 'Optional explicit checkpoint id; normally omit to auto-select the latest adequate checkpoint.' },
          overwrite_drift: { type: 'boolean', description: 'Allow planning when workspace drift cannot be verified or is detected (default false). Use only after reviewing the risk.' },
          include_sensitive: { type: 'boolean', description: 'Include sensitive files already captured in the chosen snapshot (requires config.includeSensitive=true before snapshots were taken; never recovers or deletes uncaptured files).' },
          note: { type: 'string', description: 'Optional note to attach to the plan for later reference (max 4000 chars).' },
        },
        required: ['target_seq'],
      },
      output,
      execute: wrapExecute(TOOL_NAMES.prepare, handlePrepare),
    },
    {
      name: TOOL_NAMES.commit,
      description: [
        'Execute a prepared rewind plan in two phases. phase="branch": verify the plan against the current session, fork a child session at the retained prefix, retire this source session, and return the branch session id. phase="restore": run in the new branch session to restore workspace files to the planned checkpoint, with an automatic safety snapshot and rollback on failure.',
        'Both phases are idempotent when repeated. Switching to the branch session requires the host agent to resume the returned branch session id; the plugin cannot switch the UI on its own. Does not undo network calls, spawned processes, or other outside side effects.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          phase: { type: 'string', enum: ['branch', 'restore'], description: 'Execution phase.' },
          plan_id: { type: 'string', description: 'Prepared plan id. Required for phase="branch"; optional for phase="restore" when exactly one pending plan is associated with this branch session.' },
          overwrite_drift: { type: 'boolean', description: 'For phase="restore": allow restoring even if the workspace changed since preparation (default false).' },
        },
        required: ['phase'],
      },
      output,
      execute: wrapExecute(TOOL_NAMES.commit, handleCommit),
    },
    {
      name: TOOL_NAMES.rewind,
      description: [
        'One-step rewind: prepare, fork the conversation branch, retire the source session, and restore workspace files to the target checkpoint in a single tool call.',
        'Use only after the user has explicitly confirmed a concrete target_seq (and any drift/overwrite risk). This tool writes files, creates a branch session, and retires the current session. It cannot switch the UI; inspect next.branchSessionId and ask the host agent/user to switch to that session.',
        'Sensitive credential-like files are excluded by default; they are stored only when config.includeSensitive=true was enabled before snapshots were taken, and include_sensitive=true can restore only those captured files. If a desktop client plugin is connected, the result can include an automatic branch switch; otherwise ask the user to switch. If the branch is created but the file restore fails, the result includes branchSessionId and instructions for retrying with context_rewind_commit phase="restore" from the branch session. For a review-then-confirm two-step flow, use context_rewind_prepare then context_rewind_commit.',
      ].join(' '),
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target_seq: { type: 'integer', minimum: 0, description: 'Stable boundary seq to rewind to. For a before-user boundary, the parent keeps events up to target_seq-1 and the user message at target_seq is discarded.' },
          restore_files: { type: 'boolean', description: 'Whether to restore workspace files after branching (default true). Set false for conversation-only rewind.' },
          checkpoint_id: { type: 'string', description: 'Optional explicit checkpoint id; normally omit to auto-select the latest adequate checkpoint.' },
          overwrite_drift: { type: 'boolean', description: 'Allow planning and restoring when workspace drift is detected or cannot be verified (default false). Use only after reviewing the risk with the user.' },
          include_sensitive: { type: 'boolean', description: 'Include sensitive files already captured in the chosen snapshot (requires config.includeSensitive=true before snapshots were taken; never recovers or deletes uncaptured files).' },
          note: { type: 'string', description: 'Optional note to attach to the plan (max 4000 chars).' },
        },
        required: ['target_seq'],
      },
      output,
      execute: wrapExecute(TOOL_NAMES.rewind, handleOneStep),
    },
  ]

  return definitions
}
