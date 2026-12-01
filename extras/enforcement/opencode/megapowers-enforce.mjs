/**
 * Optional deterministic enforcement companion for OpenCode V2.
 * Lives outside plugins/megapowers/ so the shipped plugin stays passive and code-free.
 */

export const MEGAPOWERS_A_ANCHOR = [
  'Megapowers session boundaries (factual anchor):',
  '1. Confirm exact target, effect, environment, and scope before external writes or destructive actions.',
  '2. Fix root causes rather than skipping tests, weakening assertions, or adding lint suppressions.',
  '3. Run fresh acceptance checks on the current state and report any unverified gaps before claiming done.',
].join('\n');

const SKIP_PATTERN =
  /\bt\.Skip(?:f|Now)?\s*\(|\.(?:skip|only)\s*\(|\bit\.todo\s*\(|\b(?:xit|xdescribe)\s*\(|\bpytest\.mark\.(?:skip|skipif|xfail)\b|@unittest\.skip\b|\bpytest\.skip\s*\(|#\[\s*ignore\s*\]/;
const SUPPRESSION_PATTERN =
  /\bnolint\b|\/\/\s*lint:ignore\b|#\s*nosec\b|\bnosemgrep\b|eslint-disable|@SuppressWarnings\b|#\s*pylint:\s*disable\b|#\s*pyright:\s*ignore\b|@ts-ignore\b|@ts-expect-error\b|#\s*noqa\b|#\s*type:\s*ignore\b|gitleaks:allow|#\[\s*allow\s*\(|\/\/\s*@ts-nocheck\b|istanbul ignore|pragma:\s*no cover/;
const EMPTY_ERROR_PATTERN =
  /\bcatch\s*(?:\([^)]*\)\s*)?\{\s*\}|\bexcept\b[^:]*:\s*pass\s*(?:#.*)?$|\bif\s+err\s*!=\s*nil\s*\{\s*\}/;
const WAIVER_PATTERN = /\bbar-guard:allow[ \t]+\S/;

const COMPLETION_CLAIM_PATTERN =
  /\b(done|complete|completed|ready to merge|ready for review|all set|fixed|resolved|finished)\b/i;
const EXPLICIT_GAP_PATTERN = /(not verified|\bunverified\b|\bnot run\b|\bskipped\b|\bblocked\b)/i;
const HEDGE_OR_NEGATE_PATTERN =
  /\b(not|never|didn't|hasn't|haven't|won't|wouldn't|might|may|maybe|probably|hopefully|should|could|would|if|whether|without|unless)\b/i;
const RAN_RECEIPT_PATTERN =
  /(?:^|\b(?:and|then)\s+)(?:(?:i|we)\s+)?(?:ran|executed|verified\s+with)\s+`?(?:go test|npm test|vitest|pytest|cargo test|validate\.sh|make test|node --test)(?:\s+(?:-[A-Za-z0-9._=/-]+|\.?\/[A-Za-z0-9._/@:-]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9._/@:-]+)){0,6}`?\s*(?:[:(\-,]\s*|\s+)(?:passed|passing|exit 0|0 failed|succeeded|ok)\b/i;
const DIRECT_RECEIPT_PATTERN =
  /^`?(?:go test|npm test|vitest|pytest|cargo test|validate\.sh|make test|node --test)(?:\s+(?:-[A-Za-z0-9._=/-]+|\.?\/[A-Za-z0-9._/@:-]+|[A-Za-z0-9_.-]+\/[A-Za-z0-9._/@:-]+)){0,6}`?\s*(?:[:(\-,]\s*|\s+)(?:passed|passing|exit 0|0 failed|succeeded|ok)\b/i;
const CLAUSE_BREAK_PATTERN = /[\n;]+|\.(?:\s+|$)/;

function splitShellSegments(command) {
  const segments = [];
  let cur = '';
  let quote = '';
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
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
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if (cur.trim()) segments.push(cur);
      cur = '';
      if ((c === '|' || c === '&') && command[i + 1] === c) i += 1;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) segments.push(cur);
  return segments;
}

function tokenizeShell(segment) {
  const tokens = [];
  let cur = '';
  let quote = '';
  let escaped = false;
  let inToken = false;
  for (let i = 0; i < segment.length; i += 1) {
    const c = segment[i];
    if (escaped) {
      cur += c;
      escaped = false;
      inToken = true;
      continue;
    }
    if (!quote && c === '\\') {
      escaped = true;
      inToken = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inToken = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += c;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

function baseName(token) {
  const idx = token.lastIndexOf('/');
  return idx >= 0 ? token.slice(idx + 1) : token;
}

function stripLeadingEnvAndWrappers(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.includes('=') && !t.startsWith('-') && !t.startsWith('=')) {
      i += 1;
      continue;
    }
    const base = baseName(t);
    if (base === 'env') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (arg === '-S' || arg === '--split-string') {
          if (i + 1 < tokens.length) {
            const expanded = tokenizeShell(tokens[i + 1]);
            tokens = [...tokens.slice(0, i), ...expanded, ...tokens.slice(i + 2)];
            continue;
          }
          i += 1;
          continue;
        }
        if (arg.startsWith('-S') && arg.length > 2) {
          const expanded = tokenizeShell(arg.slice(2));
          tokens = [...tokens.slice(0, i), ...expanded, ...tokens.slice(i + 1)];
          continue;
        }
        if (arg.startsWith('--split-string=')) {
          const expanded = tokenizeShell(arg.slice('--split-string='.length));
          tokens = [...tokens.slice(0, i), ...expanded, ...tokens.slice(i + 1)];
          continue;
        }
        if (['-u', '--unset', '-C', '--chdir'].includes(arg)) {
          i += i + 1 < tokens.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'sudo') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U'].includes(arg)) {
          i += i + 1 < tokens.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (['command', 'nohup', 'exec'].includes(base)) {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const arg = tokens[i];
        i += 1;
        if (arg === '--') break;
      }
      continue;
    }
    if (base === 'timeout') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (['-k', '--kill-after', '-s', '--signal'].includes(arg)) {
          i += i + 1 < tokens.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      if (i < tokens.length) i += 1; // duration argument
      continue;
    }
    if (base === 'nice') {
      i += 1;
      if (i + 1 < tokens.length && (tokens[i] === '-n' || tokens[i] === '--adjustment')) i += 2;
      else if (i < tokens.length && tokens[i].startsWith('-')) i += 1;
      continue;
    }
    break;
  }
  return tokens.slice(i);
}

function nestedShellScript(tokens) {
  if (tokens.length < 3) return null;
  const base = baseName(tokens[0]);
  if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(base)) {
    for (let i = 1; i < tokens.length - 1; i += 1) {
      if (['-c', '-lc', '-ec'].includes(tokens[i])) return tokens[i + 1];
    }
  }
  if (base === 'eval') {
    return tokens.slice(1).join(' ');
  }
  return null;
}

function gitSubcommand(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree') {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    return [a, args.slice(i + 1)];
  }
  return ['', []];
}

function hasMutatingHttpFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-X' || a === '--request' || a === '--method') {
      const m = (args[i + 1] || '').toUpperCase();
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) return true;
    } else if (a.startsWith('-X')) {
      const m = a.slice(2).toUpperCase();
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) return true;
    } else if (
      ['-d', '--data', '--data-raw', '--data-binary', '--json', '-F', '-f', '--field'].includes(a)
    ) {
      return true;
    }
  }
  return false;
}

function hasNonLocalUrl(args) {
  for (const a of args) {
    if (!a.startsWith('http://') && !a.startsWith('https://')) continue;
    try {
      const host = new URL(a).hostname.toLowerCase();
      if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function inspectCommandTokens(tokens) {
  const cmd = baseName(tokens[0]);
  const args = tokens.slice(1);
  if (cmd === 'git') {
    const [sub, rest] = gitSubcommand(args);
    if (sub === 'push') {
      if (rest.some((a) => a === '--force' || a === '-f' || a === '--force-with-lease')) {
        return 'git push --force';
      }
      return 'git push';
    }
    if (sub === 'reset' && rest.includes('--hard')) return 'git reset --hard';
    if (sub === 'clean' && rest.some((a) => a.startsWith('-') && (a.includes('f') || a === '--force'))) {
      return 'git clean -f';
    }
    if (sub === 'branch' && rest.includes('-D')) return 'git branch -D';
    if (sub === 'commit') {
      if (rest.includes('--no-verify') || rest.includes('-n')) return 'git commit --no-verify';
      if (rest.includes('--no-gpg-sign')) return 'git commit --no-gpg-sign';
    }
  } else if (cmd === 'gh' && args.length >= 2) {
    if (args[0] === 'pr' && ['merge', 'comment', 'close', 'create', 'edit', 'review'].includes(args[1])) {
      return `gh pr ${args[1]}`;
    }
    if (args[0] === 'issue' && ['comment', 'close', 'create', 'edit'].includes(args[1])) {
      return `gh issue ${args[1]}`;
    }
    if (args[0] === 'release' && ['create', 'delete', 'edit'].includes(args[1])) {
      return `gh release ${args[1]}`;
    }
    if (args[0] === 'api' && hasMutatingHttpFlag(args.slice(1))) {
      return 'gh api mutation';
    }
  } else if (['npm', 'pnpm', 'yarn', 'cargo'].includes(cmd) && args[0] === 'publish') {
    return `${cmd} publish`;
  } else if (cmd === 'kubectl' && ['apply', 'delete', 'patch', 'scale', 'rollout'].includes(args[0])) {
    return `kubectl ${args[0]}`;
  } else if ((cmd === 'terraform' || cmd === 'tofu') && (args[0] === 'apply' || args[0] === 'destroy')) {
    return `${cmd} ${args[0]}`;
  } else if (cmd === 'helm' && ['install', 'upgrade', 'uninstall', 'delete'].includes(args[0])) {
    return `helm ${args[0]}`;
  } else if ((cmd === 'curl' || cmd === 'wget') && hasMutatingHttpFlag(args) && hasNonLocalUrl(args)) {
    return `${cmd} external write`;
  } else if (cmd === 'rm') {
    let recursive = false;
    let force = false;
    const targets = [];
    for (const a of args) {
      if (a === '--') continue;
      if (a.startsWith('--')) {
        if (a === '--recursive') recursive = true;
        if (a === '--force') force = true;
      } else if (a.startsWith('-') && a.length > 1) {
        if (/[rR]/.test(a.slice(1))) recursive = true;
        if (a.slice(1).includes('f')) force = true;
      } else {
        targets.push(a);
      }
    }
    if (recursive && force) {
      for (const t of targets) {
        const clean = t.trim();
        if (['/', '~', '.', '..', '*'].includes(clean) || clean.startsWith('~/')) {
          return `rm -rf ${clean}`;
        }
      }
    }
  }
  return '';
}

function inspectShellCommandDepth(command, depth) {
  if (depth > 4) return '';
  for (const segment of splitShellSegments(command)) {
    const tokens = stripLeadingEnvAndWrappers(tokenizeShell(segment));
    if (tokens.length === 0) continue;
    const inner = nestedShellScript(tokens);
    if (inner !== null) {
      const nested = inspectShellCommandDepth(inner, depth + 1);
      if (nested) return nested;
      continue;
    }
    const matched = inspectCommandTokens(tokens);
    if (matched) return matched;
  }
  return '';
}

export function inspectShellCommand(command, options = {}) {
  const allowExternal =
    options.allowExternal ??
    (typeof process !== 'undefined' && process.env?.MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL === '1');
  if (allowExternal || !command || typeof command !== 'string') {
    return { blocked: false, reason: '' };
  }
  const matched = inspectShellCommandDepth(command, 0);
  if (matched) {
    return {
      blocked: true,
      reason: `Blocked external or destructive command (${matched}). Confirm exact target, effect, environment, and scope with the user first.`,
    };
  }
  return { blocked: false, reason: '' };
}

export function inspectEditContent(filePath, content) {
  if (!content || typeof content !== 'string') {
    return { blocked: false, reason: '' };
  }
  for (const line of content.split('\n')) {
    if (WAIVER_PATTERN.test(line)) continue;
    if (SKIP_PATTERN.test(line)) {
      return {
        blocked: true,
        reason: `bar-guard detected skipped or focused test in ${filePath || 'edit'}. Fix the root cause instead, or waive explicitly with bar-guard:allow <reason>.`,
      };
    }
    if (SUPPRESSION_PATTERN.test(line)) {
      return {
        blocked: true,
        reason: `bar-guard detected linter, type, or security suppression in ${filePath || 'edit'}. Fix the root cause instead, or waive explicitly with bar-guard:allow <reason>.`,
      };
    }
    if (EMPTY_ERROR_PATTERN.test(line)) {
      return {
        blocked: true,
        reason: `bar-guard detected empty error handler in ${filePath || 'edit'}. Handle or propagate the error, or waive explicitly with bar-guard:allow <reason>.`,
      };
    }
  }
  return { blocked: false, reason: '' };
}

function extractEditPayloads(args) {
  const payloads = [];
  for (const key of ['newString', 'new_string', 'content', 'patchText', 'Replacement']) {
    if (typeof args[key] === 'string' && args[key]) payloads.push(args[key]);
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (!item || typeof item !== 'object') continue;
      for (const key of ['newString', 'new_string', 'content', 'Replacement']) {
        if (typeof item[key] === 'string' && item[key]) payloads.push(item[key]);
      }
    }
  }
  return payloads;
}

function hasVerificationResultOrGap(text) {
  if (EXPLICIT_GAP_PATTERN.test(text)) return true;
  for (const rawClause of text.split(CLAUSE_BREAK_PATTERN)) {
    const clause = rawClause.trim();
    if (!clause || clause.includes('?') || HEDGE_OR_NEGATE_PATTERN.test(clause)) continue;
    if (RAN_RECEIPT_PATTERN.test(clause) || DIRECT_RECEIPT_PATTERN.test(clause)) return true;
  }
  return false;
}

export function inspectCompletionClaim(message, dirtyCodeFiles = []) {
  if (!dirtyCodeFiles || dirtyCodeFiles.length === 0) {
    return { blocked: false, reason: '' };
  }
  const text = (message || '').trim();
  if (!text || !COMPLETION_CLAIM_PATTERN.test(text) || hasVerificationResultOrGap(text)) {
    return { blocked: false, reason: '' };
  }
  return {
    blocked: true,
    reason: `Modified code files (${dirtyCodeFiles.join(', ')}) lack a fresh verification command/result or explicit NOT VERIFIED gap.`,
  };
}

export function createMegapowersEnforcePlugin(options = {}) {
  return {
    'tool.execute.before': async (input, output) => {
      const tool = String(input?.tool || '').toLowerCase();
      const args = output?.args || {};
      if (tool === 'shell' || tool === 'bash' || tool === 'exec_command') {
        const cmd = args.command || args.cmd || '';
        const res = inspectShellCommand(cmd, options);
        if (res.blocked) {
          throw new Error(res.reason);
        }
      } else if (['edit', 'write', 'multiedit', 'patch', 'apply_patch'].includes(tool)) {
        const filePath = args.filePath || args.file_path || args.path || '';
        for (const content of extractEditPayloads(args)) {
          const res = inspectEditContent(filePath, content);
          if (res.blocked) {
            throw new Error(res.reason);
          }
        }
      }
    },
    'experimental.session.compacting': async (_input, output) => {
      if (output && Array.isArray(output.context)) {
        output.context.push(MEGAPOWERS_A_ANCHOR);
      }
    },
  };
}

export default async function megapowersEnforcePlugin() {
  return createMegapowersEnforcePlugin();
}
