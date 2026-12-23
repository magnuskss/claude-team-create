// Claude Code hooks. They must never break a session: any failure here means "no opinion".
import { connect, ensure } from './local.mjs';

const EVENTS = { start: 'SessionStart', prompt: 'UserPromptSubmit', pre: 'PreToolUse', post: 'PostToolUse' };

export async function hook(kind, root) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const input = JSON.parse(raw);
    // Subagents share the session's ownership, but news belongs to the main conversation.
    if (input.agent_id && kind !== 'pre') return;
    const peer = await (kind === 'start' ? ensure(root) : connect(root));
    const args = { session: input.session_id, cwd: input.cwd, prompt: input.prompt, file: input.tool_input?.file_path ?? input.tool_input?.notebook_path };
    if (kind === 'pre' && !args.file) return peer.close();
    const { text, deny } = await peer.call(`hook_${kind}`, args, kind === 'idle' ? 0 : 15_000);
    peer.close();

    if (kind === 'idle') {
      if (!text) return;
      process.stderr.write(text);
      process.exitCode = 2; // asyncRewake: wakes the idle session with stderr as the reminder
    } else if (kind === 'stop') {
      if (text) console.log(JSON.stringify({ decision: 'block', reason: text }));
    } else if (deny) {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: deny } }));
    } else if (text && EVENTS[kind]) {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: EVENTS[kind], additionalContext: text } }));
    }
  } catch { /* daemon not running or busy: the file sync and merge still protect the project */ }
}
