/**
 * Session guards run on every shell call. Unlike the external or destructive
 * command check, `allowExternal` (MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL=1) never
 * disables them: that switch approves external effects, not skipped hooks,
 * unsigned commits, or guessed foreground delays.
 *
 * Mirrors extras/enforcement/cmd/megapowers-enforce/shell_guards.go.
 */

import {
  baseName,
  gitSubcommand,
  nestedShellScript,
  splitShellSegments,
  stripGroupDelimiters,
  stripHeredocBodies,
  stripLeadingEnvAndWrappers,
  stripLeadingEnvAndWrappersCollect,
  tokenizeShell,
} from './shell-parse.mjs';

const MAX_DEPTH = 4;
// The longest total foreground sleep one command may contain.
const MAX_FOREGROUND_SLEEP_SECONDS = 5;
// Absorbs float error, so 1.1 + 3.2 + 0.7 counts as 5.
const SLEEP_ROUNDING_SLACK = 1e-9;
const SLEEP_UNIT_SECONDS = { '': 1, s: 1, m: 60, h: 3600, d: 86400 };
const SLEEP_DURATION_PATTERN = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/;
// A redirection operator with no attached target, such as `>` or `2>>`.
const REDIRECT_OPERATOR_PATTERN = /[<>]&?$/;
// What may precede a redirection operator without being an operand: nothing, a
// file descriptor, or the & of &>.
const REDIRECT_PREFIX_PATTERN = /^(?:\d*|&)$/;
const HOOK_DISABLING_ENV = new Set(['HUSKY=0', 'LEFTHOOK=0', 'HUSKY_SKIP_HOOKS=1']);
// Git options whose next token is a value, so `-m -n` or `-m "--no-verify"`
// is not read as a flag.
const GIT_VALUE_SHORT_OPTS = 'mFCctoX';
const GIT_VALUE_LONG_OPTS = new Set([
  '--message', '--file', '--author', '--date', '--template', '--fixup', '--squash', '--trailer',
  '--cleanup', '--reuse-message', '--reedit-message', '--push-option', '--strategy',
  '--strategy-option', '--onto', '--exec', '--grep',
]);
const LOOP_PREFIX_TOKENS = new Set(['then', 'else', 'elif', 'time', '{', '}', '(', ')']);

/** Returns a block reason, or '' when the command passes both guards. */
export function inspectSessionGuards(command) {
  return inspectHookBypass(command) || inspectForegroundSleep(command);
}

export function inspectHookBypass(command) {
  if (!command || typeof command !== 'string') return '';
  const bypass = hookBypass(command, 0);
  if (bypass) {
    return `Blocked hook or signing bypass (${bypass}). Rule: never bypass hooks, checks, or commit signing; fix the failing hook or ask the user. MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL does not apply to this rule.`;
  }
  return '';
}

/**
 * Reports a long foreground wait. Callers deny it even in ask mode: the agent
 * can fix the command, so the user has nothing to approve.
 */
export function inspectForegroundSleep(command) {
  if (!command || typeof command !== 'string') return '';
  const sleep = foregroundSleep(command, 0, { total: 0 });
  if (sleep) {
    return `Blocked foreground sleep (${sleep}). Use bounded event waits or background watchers instead of foreground sleep: poll the event with a bounded loop (sleep inside a loop body is allowed), sleep 5 seconds or less, use a watch command such as \`gh run watch\`, or run the wait in the background. MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL does not apply to this rule.`;
  }
  return '';
}

function hookBypass(command, depth) {
  if (depth > MAX_DEPTH) return '';
  for (const segment of splitShellSegments(command)) {
    const { tokens, assigns } = stripLeadingEnvAndWrappersCollect(stripGroupDelimiters(tokenizeShell(segment)));
    for (const a of assigns) {
      if (HOOK_DISABLING_ENV.has(a)) return `${a} hook-disabling prefix`;
    }
    if (tokens.length === 0) continue;
    const inner = nestedShellScript(tokens);
    if (inner !== null) {
      const nested = hookBypass(inner, depth + 1);
      if (nested) return nested;
      continue;
    }
    const cmd = baseName(tokens[0]);
    if (cmd === 'export') {
      for (const a of tokens.slice(1)) {
        if (HOOK_DISABLING_ENV.has(a)) return `export ${a}`;
      }
    } else if (cmd === 'git') {
      const m = gitBypassFlag(tokens.slice(1));
      if (m) return m;
    }
  }
  return '';
}

function gitBypassFlag(args) {
  for (let i = 0; i + 1 < args.length; i += 1) {
    if (args[i] === '-c' && args[i + 1].toLowerCase().startsWith('core.hookspath=')) {
      return 'git -c core.hooksPath';
    }
  }
  const [sub, rest] = gitSubcommand(args);
  if (!sub) return '';
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--') return '';
    if (a === '--no-verify' || a === '--no-gpg-sign') return `git ${sub} ${a}`;
    if (GIT_VALUE_LONG_OPTS.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('--')) continue;
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j += 1) {
        const c = a[j];
        if (c === 'n' && sub === 'commit') return 'git commit -n (--no-verify)';
        if (c === 'S' || c === 'u') break; // optional attached value
        if (GIT_VALUE_SHORT_OPTS.includes(c)) {
          if (j === a.length - 1) i += 1; // value is the next token
          break;
        }
      }
    }
  }
  return '';
}

/**
 * Adds each foreground sleep to budget.total, which nested shells share, and
 * returns the sleep that takes it over the limit.
 */
function foregroundSleep(command, depth, budget) {
  if (depth > MAX_DEPTH) return '';
  let loopDepth = 0;
  for (const seg of splitShellSegmentsDetailed(command)) {
    let tokens = tokenizeShell(seg.text);
    while (tokens.length > 0) {
      const t = tokens[0];
      if (t === 'do') loopDepth += 1;
      else if (t === 'done') {
        if (loopDepth > 0) loopDepth -= 1;
      } else if (!LOOP_PREFIX_TOKENS.has(t)) break;
      tokens = tokens.slice(1);
    }
    if (seg.background || loopDepth > 0) continue;
    tokens = stripLeadingEnvAndWrappers(stripGroupDelimiters(tokens));
    if (tokens.length === 0) continue;
    const inner = nestedShellScript(tokens);
    if (inner !== null) {
      const nested = foregroundSleep(inner, depth + 1, budget);
      if (nested) return nested;
      continue;
    }
    if (baseName(tokens[0]) === 'sleep') {
      budget.total += sleepSeconds(tokens.slice(1));
      if (budget.total > MAX_FOREGROUND_SLEEP_SECONDS + SLEEP_ROUNDING_SLACK) return tokens.join(' ');
    }
  }
  return '';
}

/**
 * Adds up the durations like sleep does. A duration that cannot be read counts
 * as infinite.
 */
function sleepSeconds(args) {
  let total = 0;
  let operands = false;
  for (let i = 0; i < args.length; i += 1) {
    let a = args[i];
    if (!operands && a === '--') {
      operands = true; // later arguments are durations
      continue;
    }
    if (!operands && a.startsWith('-')) return 0; // --help, --version
    const cut = a.search(/[<>]/);
    if (cut >= 0) {
      if (REDIRECT_OPERATOR_PATTERN.test(a)) i += 1; // the target is the next token
      a = a.slice(0, cut);
      if (REDIRECT_PREFIX_PATTERN.test(a)) continue; // redirection such as 2>&1
      // An operand is attached, as in `60s> file` or `60&> file`.
      a = a.replace(/&$/, '');
    }
    const m = SLEEP_DURATION_PATTERN.exec(a);
    if (!m) return Number.POSITIVE_INFINITY; // variables, infinity, expressions
    total += Number.parseFloat(m[1]) * SLEEP_UNIT_SECONDS[m[2]];
  }
  return total;
}

/**
 * Splits a command like splitShellSegments but keeps each segment's
 * terminating operator, treats `>&`, `<&` and `&>` as redirections, and marks
 * commands inside a backgrounded ( ... ) or { ...; } group as background.
 * Text inside $( ... ) stays in one segment.
 */
export function splitShellSegmentsDetailed(input) {
  const s = stripHeredocBodies(input);
  const segs = [];
  let cur = '';
  let quote = '';
  let escaped = false;
  let substDepth = 0;
  const open = [];
  let closed = []; // closed groups waiting for their operator
  // A list operator guards the whole pipeline, including grouped stages.
  const root = { orRHS: false, andRHS: false, pipeline: false };
  let ctx = root;
  const inSubshell = () => open.some((g) => g.close === ')');
  const flush = (sep) => {
    const hasCommand = cur.trim() !== '';
    if (hasCommand) segs.push({ ...ctx, text: cur, sep, background: sep === '&', subshell: inSubshell() });
    cur = '';
    if (sep === '' || sep === ')' || (!hasCommand && !closed.length)) return;
    const pipe = sep === '|' || sep === '|&';
    if (pipe && hasCommand) segs.at(-1).pipeline = true;
    for (const g of closed) {
      for (let k = g.start; k < segs.length; k += 1) {
        if (sep === '&') segs[k].background = true;
        if (pipe) segs[k].pipeline = true;
        if (pipe || sep === '&&' || sep === '||') segs[k].noErrexit = true;
      }
      if (segs.length > g.start && segs[segs.length - 1].sep === ')') segs[segs.length - 1].sep = sep;
    }
    closed = [];
    const parent = open.at(-1)?.ctx ?? root;
    ctx = pipe ? { ...ctx, pipeline: true }
      : { ...parent, orRHS: parent.orRHS || sep === '||', andRHS: parent.andRHS || sep === '&&' };
  };
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (escaped) {
      cur += c;
      escaped = false;
      continue;
    }
    if (!quote && c === '\\') {
      escaped = true;
      cur += c;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      cur += c;
      continue;
    }
    const atStart = cur.trim() === '';
    const next = s[i + 1];
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (substDepth > 0) {
      if (c === '(') substDepth += 1;
      else if (c === ')') substDepth -= 1;
      cur += c;
    } else if (c === '(' && atStart) {
      flush('');
      open.push({ start: segs.length, close: ')', ctx });
    } else if (c === '{' && atStart && (i + 1 === s.length || next === ' ' || next === '\t' || next === '\n')) {
      flush('');
      open.push({ start: segs.length, close: '}', ctx });
    } else if (open.length > 0 && atStart && c === open[open.length - 1].close) {
      const g = open.pop();
      ctx = g.ctx;
      // The final list terminator belongs to the group syntax.
      if (segs.length > g.start && ['', ';', '\n'].includes(segs.at(-1).sep)) segs.at(-1).sep = ')';
      closed.push(g);
    } else if (c === ')' && open.length > 0 && open[open.length - 1].close === ')') {
      flush(')');
      const g = open.pop();
      ctx = g.ctx;
      closed.push(g);
    } else if (c === '(') {
      substDepth += 1;
      cur += c;
    } else if (c === '&' && i > 0 && (s[i - 1] === '>' || s[i - 1] === '<')) {
      cur += c;
    } else if (c === '&' && next === '>') {
      cur += c;
    } else if (c === ';' || c === '\n') {
      flush(c);
    } else if (c === '|' || c === '&') {
      let sep = c;
      if (next === c || (c === '|' && next === '&')) {
        sep += next;
        i += 1;
      }
      flush(sep);
    } else {
      cur += c;
    }
  }
  flush('');
  for (const seg of segs) {
    if (seg.sep === ')') seg.sep = '';
  }
  const last = segs[segs.length - 1];
  if (last && (last.sep === ';' || last.sep === '\n')) last.sep = '';
  return segs;
}
