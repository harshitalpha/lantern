'use strict';
// MCP tool definitions. The descriptions are the first steering layer: Claude
// reads them on every turn, so they say when to call each tool.

const optionSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Short stable id, e.g. "pg"' },
    label: { type: 'string', description: 'What the user sees, e.g. "PostgreSQL"' },
    detail: { type: 'string', description: 'One line: why pick this one' },
  },
  required: ['id', 'label'],
};

const questionProps = {
  kind: {
    type: 'string',
    enum: ['single_choice', 'multi_choice', 'yes_no', 'free_text'],
    description: 'Question shape. Defaults to single_choice when options are given, else free_text.',
  },
  title: { type: 'string', description: 'The question itself, one line.' },
  body: { type: 'string', description: 'Why it matters and what the answer changes, 1-3 sentences.' },
  options: { type: 'array', items: optionSchema, description: 'Choices for single_choice / multi_choice (2-8).' },
  blocking: { type: 'boolean', description: 'Default true: you cannot continue without the answer. Set false for anything you can proceed on with your recommended default; Lantern records it as a provisional decision. Never more than 3 open non-blocking.' },
  recommended: {
    type: ['string', 'array'],
    items: { type: 'string' },
    description: 'The option id you would pick (a list of ids for multi_choice, "yes"/"no" for yes_no, suggested text for free_text). Required for choice questions.',
  },
  context: {
    type: 'object',
    description: 'Where the question came up, shown to the user.',
    properties: {
      artifact_path: { type: 'string', description: 'File you were working on, e.g. docs/design-doc.md' },
      section: { type: 'string', description: 'Section of that file, e.g. Storage' },
      activity: { type: 'string', description: 'What you were doing, e.g. drafting the storage section' },
    },
  },
  timeout_seconds: { type: 'integer', minimum: 30, description: 'Optional. Stop waiting after this long and apply on_timeout.' },
  on_timeout: {
    type: 'string',
    enum: ['use_recommended', 'keep_waiting', 'skip'],
    description: 'What happens at timeout_seconds. Default keep_waiting (no timeout); use_recommended if timeout_seconds is set.',
  },
};

const TOOLS = [
  {
    name: 'get_project_context',
    title: 'Get project context',
    description: [
      'Call this first in every session. Returns what Lantern (the user\'s dashboard) knows about this project:',
      'summary, current phase, recent decisions, open questions, the plan, preferences and the dashboard URL.',
      'Respect recorded decisions; do not reopen accepted ones unless the user does.',
    ].join(' '),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'ask_user',
    title: 'Ask the user',
    description: [
      'Ask the user a question. The user follows your work in the Lantern dashboard, not the terminal,',
      'so every question for the user goes through this tool: never ask a question in terminal text.',
      'The question appears in the dashboard and this call waits for the answer, up to about 100 seconds.',
      'If the result has status "waiting", the user has not answered yet: call wait_for_answer with the',
      'question_ids, and keep doing so while it says "waiting". Do not act on that decision and do not ask again',
      'in the terminal meanwhile.',
      'Ask only when you cannot continue without the answer and a wrong guess is costly (schema, public API',
      'shape, storage, auth, anything irreversible); for cheap choices go ahead with your default.',
      'Always offer options with a one-line detail each and set recommended to the one you would pick.',
      'Put up to 4 related questions in one call with `questions`.',
      'A "Let Claude decide" answer comes back as decided_by: "claude" with your recommended option.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        ...questionProps,
        questions: {
          type: 'array',
          maxItems: 4,
          description: 'Up to 4 related questions asked together; use instead of the top-level fields.',
          items: { type: 'object', properties: questionProps, required: ['title'] },
        },
      },
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'wait_for_answer',
    title: 'Wait for the user\'s answer',
    description: [
      'Keep waiting for answers to questions asked with ask_user that came back with status "waiting".',
      'Waits up to about 100 seconds; call it again while the status is still "waiting".',
      'Do not proceed on the blocked decision in the meantime.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        question_ids: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'The question_ids from ask_user.' },
      },
      required: ['question_ids'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'publish_artifact',
    title: 'Publish a document for the user',
    description: [
      'Every document, spec, diagram or page meant for the user goes through this tool, never a direct file write:',
      'for a kind that has a template (prd, design_doc, lld, api_spec, adr, data_schema) send template + data matching',
      'its schema (list_templates shows it) and Lantern renders the document; for anything else use kind free with a body.',
      'Lantern writes the file under docs/, versions it, and shows it in the dashboard where the user reads it,',
      'selects text to comment, and approves it. Publishing the same path again creates the next version.',
      'Always send the FULL content in body (markdown, or html for a page) and the required header:',
      'header.summary is ONE sentence a busy engineer can stop at; header.needs_input lists only real open questions',
      '(each also asked via ask_user); header.changes says what differs from the last version, max 5 lines.',
      'reading_guide is required and must be honest about what is safe to skip.',
      'Name the kind yourself (prd, design_doc, lld, api_spec, adr, data_schema, free); Lantern never guesses.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File under docs/, e.g. docs/api-spec.md (or .html for a page).' },
        kind: { type: 'string', enum: ['prd', 'design_doc', 'lld', 'api_spec', 'adr', 'data_schema', 'free'] },
        category: { type: 'string', description: 'product, engineering, data or ops. Defaulted from kind; required for kind free.' },
        title: { type: 'string' },
        header: {
          type: 'object',
          properties: {
            summary: { type: 'string', description: 'One sentence.' },
            needs_input: { type: 'array', items: { type: 'string' }, description: 'Real open questions only.' },
            changes: { type: 'array', items: { type: 'string' }, maxItems: 5, description: 'What changed since the last version.' },
          },
          required: ['summary'],
        },
        template: { type: 'string', description: 'Template name; same as kind for the six built-in kinds.' },
        data: { type: 'object', description: 'Structured content matching the template schema. Use instead of body.' },
        reading_guide: {
          type: 'object',
          properties: {
            must_read: { type: 'array', items: { type: 'string' } },
            skim: { type: 'array', items: { type: 'string' } },
            skip: { type: 'array', items: { type: 'string' } },
          },
        },
        body: { type: 'string', description: 'The full document, for kind free (markdown or html).' },
        body_format: { type: 'string', enum: ['markdown', 'html'], description: 'Defaults from the file extension.' },
      },
      required: ['path', 'kind', 'title', 'header', 'reading_guide'],
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'check_inbox',
    title: 'Check the dashboard inbox',
    description: [
      'Pull what the user sent from the dashboard: comment batches ("Send to Claude"), approvals and rollbacks.',
      'Call it after you publish something for review and whenever you are about to finish a piece of work.',
      'Items come back marked delivered. Treat each exactly like a message typed in the terminal:',
      'for a comment batch, address every comment, reply_comment on each, then republish once;',
      'after an approval, do not edit that version; after a rollback, never reintroduce the changes it lists and do its revert task.',
    ].join(' '),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'get_feedback',
    title: 'Read comments on a document',
    description: 'Read the comments on a published document, with their anchors (quoted text, sequence step or whole page), thread replies, status and the approval state.',
    inputSchema: {
      type: 'object',
      properties: {
        artifact_id: { type: 'string', description: 'From publish_artifact.' },
        path: { type: 'string', description: 'Alternative to artifact_id, e.g. docs/api-spec.md.' },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'reply_comment',
    title: 'Reply to a comment',
    description: 'Answer a user comment in its thread (the reply appears under it in the file view). Set resolve to true once the change is published, which closes the thread.',
    inputSchema: {
      type: 'object',
      properties: {
        comment_id: { type: 'string' },
        body: { type: 'string' },
        resolve: { type: 'boolean', description: 'Close the thread. Default false.' },
      },
      required: ['comment_id', 'body'],
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'list_templates',
    title: 'List document templates',
    description: 'See the document templates (prd, design_doc, lld, api_spec, adr, data_schema, plus any the project adds): description, JSON schema, guidance and an example. Call it before publishing a templated document.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'record_decision',
    title: 'Record a decision',
    description: [
      'Save a decision as an ADR (docs/adr/NNN-title.md, shown on the Decisions screen). Call it after any answer that settles a choice,',
      'and whenever you make a design choice other people would want explained. Pass question_id when it came from ask_user.',
      'Use supersedes (an ADR number) when this replaces an earlier decision; never edit an accepted ADR instead.',
      'stack_tag names a technology ("PostgreSQL") so it appears in the project\'s stack tags.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        decision: { type: 'string', description: 'The choice, in a sentence.' },
        rationale: { type: 'string', description: 'Why.' },
        alternatives: { type: 'array', items: { type: 'object', properties: { option: { type: 'string' }, why_not: { type: 'string' } }, required: ['option'] } },
        consequences: { type: 'string' },
        context: { type: 'string' },
        source: { type: 'string', enum: ['user_answer', 'claude', 'assumed', 'requirement'], description: 'Defaults to user_answer when question_id was answered by the user, else claude.' },
        question_id: { type: 'string' },
        supersedes: { type: 'integer', description: 'ADR number this replaces.' },
        stack_tag: { type: 'string' },
      },
      required: ['title', 'decision', 'rationale'],
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'update_progress',
    title: 'Update the plan',
    description: [
      'Keep the plan on the user\'s Plan board current. At the start of a feature, break it into tasks under the phases',
      'intent, design, contracts, build, test_ship. Move a task to in_progress when you start it and done when you finish it',
      '(todo, in_progress, in_review, blocked, done). Tasks are matched by title within a phase. current_activity is one short',
      'sentence on what you are doing now; it shows next to your session. Call it often; it is cheap.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        phase: { type: 'string', enum: ['intent', 'design', 'contracts', 'build', 'test_ship'] },
        items: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, status: { type: 'string', enum: ['todo', 'in_progress', 'in_review', 'blocked', 'done'] } }, required: ['title'] } },
        current_activity: { type: 'string' },
        artifact_path: { type: 'string', description: 'A published document these tasks come from, e.g. docs/api-spec.md.' },
      },
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'describe_tests',
    title: 'Describe tests in plain English',
    description: [
      'Pass and fail results are read from real test runs automatically (run tests with `go test -json`, `pytest -v` or `jest --json` so they can be read).',
      'You add what a machine cannot: after writing or changing tests, give each one a plain-English line on what it checks (checks) and the requirement or',
      'decision it covers (covers, e.g. "ADR-009"), and list requirements no test covers in uncovered. For a failing test set verdict to either',
      '"the code is wrong: <fix>" or "this needs your decision" (and ask the question with ask_user).',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        tests: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, file: { type: 'string' }, checks: { type: 'string' }, covers: { type: 'string' }, skip_reason: { type: 'string' }, verdict: { type: 'string' } }, required: ['name', 'checks'] } },
        uncovered: { type: 'array', items: { type: 'object', properties: { requirement: { type: 'string' }, source: { type: 'string' } }, required: ['requirement'] } },
      },
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
  {
    name: 'get_answers',
    title: 'Collect answers to non-blocking questions',
    description: 'Read the user\'s response to non-blocking questions you went ahead on, including Keep it and Change on a default. Returns only answers you have not seen. Call it between tasks. If an answer has changed: true, adjust your work to it.',
    inputSchema: { type: 'object', properties: { question_ids: { type: 'array', items: { type: 'string' } } }, additionalProperties: false },
    annotations: { readOnlyHint: false, openWorldHint: false },
  },
];

const SERVER_INSTRUCTIONS = [
  'Lantern is the user\'s dashboard for this project: they read your questions there, not in the terminal.',
  'Call get_project_context at the start of a session.',
  'Ask every question for the user with ask_user, never in terminal text; if it returns status "waiting", call wait_for_answer.',
  'Publish every document meant for the user with publish_artifact, then call check_inbox for their comments and approvals.',
].join(' ');

module.exports = { TOOLS, SERVER_INSTRUCTIONS };
