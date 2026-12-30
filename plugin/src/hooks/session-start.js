'use strict';
// SessionStart: where .lantern/ exists, start the daemon if needed, register
// the session and give Claude the project context. Elsewhere, create nothing
// and only remind Claude where questions go. Never fails the session.

const { findRoot, isOff, isSetUp, hasCommittedProjectSetup } = require('../paths');
const { ensureDaemon, call } = require('../client');
const { claudePidForHook } = require('../proc');

const NOT_SET_UP = 'Lantern (the user\'s dashboard) is installed. Ask the user every question with the ask_user ' +
  'tool, never in terminal text, and publish documents meant for them with publish_artifact. ' +
  'Nothing is set up in this folder until your first ask_user or publish_artifact call.';

function contextText(ctx, session) {
  const p = ctx.project;
  const lines = [
    `Lantern is this project's dashboard: ${ctx.dashboard_url}`,
    'The user follows your work there, not in the terminal. Ask every question with the ask_user tool, never in terminal text.',
    'Publish every document meant for the user with publish_artifact (not a direct Write to docs/), then call check_inbox for their comments, approvals and rollbacks.',
    `You are ${session.label} in Lantern. Call get_project_context before starting work.`,
    `Project: ${p.name}${p.summary ? ' — ' + p.summary : ''}${p.phase_name ? ` (phase: ${p.phase_name})` : ''}`,
  ];
  if (p.stack && p.stack.length) lines.push(`Stack: ${p.stack.join(', ')}`);
  if (ctx.open_questions.length) {
    lines.push(`Open questions (${ctx.open_questions.length}):`);
    for (const q of ctx.open_questions.slice(0, 8)) lines.push(`- ${q.title}${q.asked_by ? ` (asked by ${q.asked_by})` : ''}`);
  }
  if (ctx.artifacts && ctx.artifacts.length) {
    lines.push(`Published documents (${ctx.artifacts.length}):`);
    for (const a of ctx.artifacts.slice(0, 10)) lines.push(`- ${a.path} v${a.current_version} [${a.status}]${a.approved_version ? ` (v${a.approved_version} approved)` : ''}`);
  }
  if (ctx.decisions.length) {
    lines.push('Recent decisions (respect these; do not reopen them unless the user does):');
    for (const d of ctx.decisions.slice(0, 10)) lines.push(`- ADR-${String(d.number).padStart(3, '0')} ${d.title} [${d.status}]`);
  }
  if (ctx.plan.length) {
    const done = ctx.plan.filter((t) => t.status === 'done').length;
    lines.push(`Plan: ${done} of ${ctx.plan.length} tasks done.`);
  }
  return lines.join('\n');
}

async function sessionStart({ installSource = 'plugin', input = {}, env = process.env, claudePid } = {}) {
  const root = findRoot(env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
  if (isOff(root)) return null;
  if (installSource === 'plugin' && hasCommittedProjectSetup(root)) return null;
  if (!isSetUp(root)) {
    return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: NOT_SET_UP } };
  }
  try {
    const conn = await ensureDaemon(root);
    const r = await call(conn, 'POST', '/internal/sessions/register', {
      session_id: input.session_id || env.CLAUDE_CODE_SESSION_ID || null,
      claude_pid: claudePid || claudePidForHook(),
      source: input.source || 'startup',
      transcript_path: input.transcript_path || null,
    }, { timeoutMs: 5000 });
    return {
      systemMessage: `Lantern: ${r.url} · ${r.session.label}`,
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: contextText(r.context, r.session) },
    };
  } catch (err) {
    return {
      systemMessage: `Lantern could not start its dashboard: ${err.message}`,
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: NOT_SET_UP },
    };
  }
}

module.exports = { sessionStart, contextText, NOT_SET_UP };
