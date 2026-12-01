/**
 * Optional deterministic enforcement companion for OpenCode V2 (with V1 server
 * compatibility). Lives outside plugins/megapowers/ so the shipped plugin stays
 * passive and code-free.
 */

export const PLUGIN_ID = 'megapowers.enforce';
const WARNING_KEY = 'megapowers-enforce';
const MAX_CACHE_ENTRIES = 1024;
const CACHE_TTL_MS = 5 * 60_000;
const MAX_INSPECT_BYTES = 2 * 1024 * 1024;
const INSTRUCTION_TIMEOUT_MS = 2000;
const SHELL_TOOLS = new Set(['shell', 'bash', 'exec_command']);
const EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'patch', 'apply_patch']);
const VALID_MODES = new Set(['ask', 'block', 'advisory']);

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
const MULTILINE_BRACE_EMPTY_ERROR_PATTERN =
  /\bcatch\s*(?:\([^)]*\)\s*)?\{\s*\}|\bif\s+err\s*!=\s*nil\s*\{\s*\}/;
const PYTHON_EXCEPT_HEADER_PATTERN = /^([ \t]*)except\b[^:\n]*:\s*(?:#.*)?$/;
const PYTHON_PASS_LINE_PATTERN = /^([ \t]+)pass\s*(?:#.*)?$/;
const UNIFIED_HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const PUBLIC_OPTION_KEYS = new Set(['enabled', 'mode', 'shell', 'barGuard', 'compaction', 'allowExternal']);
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

function stripHeredocBodies(command) {
  if (!command.includes('<<')) return command;
  const lines = command.split('\n');
  const out = [];
  const pending = [];
  for (const line of lines) {
    if (pending.length > 0) {
      const top = pending[0];
      const candidate = top.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === top.delimiter) {
        pending.shift();
      }
      continue;
    }
    out.push(line);
    let quote = '';
    let escaped = false;
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (!quote && c === '\\') {
        escaped = true;
        continue;
      }
      if (quote) {
        if (c === quote) quote = '';
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        continue;
      }
      if (c === '<' && line[i + 1] === '<') {
        if (line[i + 2] === '<') {
          i += 2;
          continue;
        }
        let j = i + 2;
        let stripTabs = false;
        if (line[j] === '-') {
          stripTabs = true;
          j += 1;
        }
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
        let delim = '';
        let dq = '';
        while (j < line.length) {
          const ch = line[j];
          if (dq) {
            if (ch === dq) {
              dq = '';
              j += 1;
              continue;
            }
            delim += ch;
            j += 1;
            continue;
          }
          if (ch === "'" || ch === '"') {
            dq = ch;
            j += 1;
            continue;
          }
          if (ch === '\\' && j + 1 < line.length) {
            delim += line[j + 1];
            j += 2;
            continue;
          }
          if (/[\s;&|<>()]/.test(ch)) break;
          delim += ch;
          j += 1;
        }
        if (delim) pending.push({ delimiter: delim, stripTabs });
        i = j - 1;
      }
    }
  }
  return out.join('\n');
}

function splitShellSegments(command) {
  command = stripHeredocBodies(command);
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

function hasEmptyPythonExceptSuite(lines, changedMask) {
  for (let i = 0; i < lines.length; i += 1) {
    if (WAIVER_PATTERN.test(lines[i])) continue;
    const hdr = PYTHON_EXCEPT_HEADER_PATTERN.exec(lines[i]);
    if (!hdr) continue;
    const baseIndent = hdr[1].length;
    const suiteIndices = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const trimmed = lines[j].trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = lines[j].length - lines[j].trimStart().length;
      if (indent <= baseIndent) break;
      suiteIndices.push(j);
    }
    if (suiteIndices.length === 1 && PYTHON_PASS_LINE_PATTERN.test(lines[suiteIndices[0]])) {
      const passIdx = suiteIndices[0];
      if (WAIVER_PATTERN.test(lines[passIdx])) continue;
      if (!changedMask || changedMask[i] || changedMask[passIdx]) {
        return true;
      }
    }
  }
  return false;
}

function hasMultilineBraceEmptyError(filteredLines, changedMask) {
  const joined = filteredLines.join('\n');
  if (!changedMask) {
    return MULTILINE_BRACE_EMPTY_ERROR_PATTERN.test(joined);
  }
  const re = new RegExp(MULTILINE_BRACE_EMPTY_ERROR_PATTERN.source, 'g');
  const lineStarts = [];
  let offset = 0;
  for (const line of filteredLines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  let match;
  while ((match = re.exec(joined)) !== null) {
    const start = match.index;
    const end = match.index + match[0].length - 1;
    for (let idx = 0; idx < filteredLines.length; idx += 1) {
      const ls = lineStarts[idx];
      const le = ls + filteredLines[idx].length;
      if (le >= start && ls <= end && changedMask[idx]) {
        return true;
      }
    }
  }
  return false;
}

export function inspectEditContent(filePath, content, changedMask = null) {
  if (!content || typeof content !== 'string') {
    return { blocked: false, reason: '' };
  }
  const rawLines = content.split('\n');
  const filteredLines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (WAIVER_PATTERN.test(line)) {
      filteredLines.push('/* bar-guard-waived */');
      continue;
    }
    filteredLines.push(line);
    if (changedMask && !changedMask[i]) continue;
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
  if (
    hasMultilineBraceEmptyError(filteredLines, changedMask) ||
    hasEmptyPythonExceptSuite(rawLines, changedMask)
  ) {
    return {
      blocked: true,
      reason: `bar-guard detected empty error handler in ${filePath || 'edit'}. Handle or propagate the error, or waive explicitly with bar-guard:allow <reason>.`,
    };
  }
  return { blocked: false, reason: '' };
}

function extractPatchEditUnits(patchText) {
  const lines = patchText.split('\n');
  const isApplyPatch = lines.some(
    (l) => l === '*** Begin Patch' || l.startsWith('*** Update File:') || l.startsWith('*** Add File:'),
  );
  const isUnifiedDiff =
    !isApplyPatch &&
    (lines.some((l) => l.startsWith('diff --git ')) ||
      lines.some((l) => UNIFIED_HUNK_HEADER_PATTERN.test(l)) ||
      (lines.some((l) => l.startsWith('--- ')) && lines.some((l) => l.startsWith('+++ '))));
  if (!isApplyPatch && !isUnifiedDiff) {
    return [{ content: patchText, changedMask: null }];
  }
  const units = [];
  let curLines = [];
  let curMask = [];
  const flush = () => {
    if (curLines.length > 0) {
      units.push({ content: curLines.join('\n'), changedMask: curMask });
      curLines = [];
      curMask = [];
    }
  };
  let inHunk = false;
  let oldRem = 0;
  let newRem = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isApplyPatch) {
      if (
        line === '*** Begin Patch' ||
        line === '*** End Patch' ||
        line.startsWith('*** Update File:') ||
        line.startsWith('*** Delete File:') ||
        line.startsWith('*** Move to:')
      ) {
        flush();
        inHunk = false;
        continue;
      }
      if (line.startsWith('*** Add File:')) {
        flush();
        inHunk = true;
        continue;
      }
      if (line === '@@' || line.startsWith('@@ ')) {
        flush();
        inHunk = true;
        continue;
      }
      if (!inHunk) continue;
      if (line.startsWith('+')) {
        curLines.push(line.slice(1));
        curMask.push(true);
      } else if (line.startsWith(' ')) {
        curLines.push(line.slice(1));
        curMask.push(false);
      }
      continue;
    }
    if (oldRem > 0 || newRem > 0) {
      if (line.startsWith('+')) {
        curLines.push(line.slice(1));
        curMask.push(true);
        if (newRem > 0) newRem -= 1;
      } else if (line.startsWith('-')) {
        if (oldRem > 0) oldRem -= 1;
      } else if (line.startsWith('\\')) {
        // "\ No newline at end of file" does not affect counts.
      } else {
        curLines.push(line.startsWith(' ') ? line.slice(1) : line);
        curMask.push(false);
        if (oldRem > 0) oldRem -= 1;
        if (newRem > 0) newRem -= 1;
      }
      if (oldRem === 0 && newRem === 0) {
        flush();
      }
      continue;
    }
    if (line.startsWith('diff --git ')) {
      flush();
      oldRem = 0;
      newRem = 0;
      continue;
    }
    if (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
      flush();
      i += 1;
      continue;
    }
    const hunk = UNIFIED_HUNK_HEADER_PATTERN.exec(line);
    if (hunk) {
      flush();
      oldRem = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newRem = hunk[4] === undefined ? 1 : Number(hunk[4]);
    }
  }
  flush();
  return units;
}

function rawEditInputBytes(args) {
  if (!args || typeof args !== 'object') return 0;
  let total = 0;
  for (const key of ['newString', 'new_string', 'content', 'patchText', 'Replacement']) {
    if (typeof args[key] === 'string') total += Buffer.byteLength(args[key]);
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (!item || typeof item !== 'object') continue;
      for (const key of ['newString', 'new_string', 'content', 'Replacement']) {
        if (typeof item[key] === 'string') total += Buffer.byteLength(item[key]);
      }
    }
  }
  return total;
}

function extractEditUnits(args) {
  if (!args || typeof args !== 'object') return [];
  const units = [];
  for (const key of ['newString', 'new_string', 'content', 'Replacement']) {
    if (typeof args[key] === 'string' && args[key]) {
      units.push({ content: args[key], changedMask: null });
    }
  }
  if (typeof args.patchText === 'string' && args.patchText) {
    units.push(...extractPatchEditUnits(args.patchText));
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (!item || typeof item !== 'object') continue;
      for (const key of ['newString', 'new_string', 'content', 'Replacement']) {
        if (typeof item[key] === 'string' && item[key]) {
          units.push({ content: item[key], changedMask: null });
        }
      }
    }
  }
  return units;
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
      if (SHELL_TOOLS.has(tool)) {
        const cmd = args.command || args.cmd || '';
        const res = inspectShellCommand(cmd, options);
        if (res.blocked) {
          throw new Error(res.reason);
        }
      } else if (EDIT_TOOLS.has(tool)) {
        const filePath = args.filePath || args.file_path || args.path || '';
        for (const unit of extractEditUnits(args)) {
          const res = inspectEditContent(filePath, unit.content, unit.changedMask);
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

function readBooleanOption(merged, key, defaultValue) {
  if (merged[key] === undefined) return defaultValue;
  if (typeof merged[key] !== 'boolean') {
    throw new TypeError(`${PLUGIN_ID}: option "${key}" must be a boolean`);
  }
  return merged[key];
}

function normalizeV2Options(ctxOptions, defaultOptions) {
  if (defaultOptions !== undefined && (typeof defaultOptions !== 'object' || defaultOptions === null || Array.isArray(defaultOptions))) {
    throw new TypeError(`${PLUGIN_ID}: default options must be an object`);
  }
  if (ctxOptions !== undefined && (typeof ctxOptions !== 'object' || ctxOptions === null || Array.isArray(ctxOptions))) {
    throw new TypeError(`${PLUGIN_ID}: plugin options must be an object`);
  }
  const rawEnvMode = typeof process !== 'undefined' ? process.env?.MEGAPOWERS_ENFORCE_MODE : undefined;
  let envMode = 'ask';
  if (rawEnvMode !== undefined && rawEnvMode !== '') {
    if (!VALID_MODES.has(rawEnvMode)) {
      throw new TypeError(`${PLUGIN_ID}: invalid MEGAPOWERS_ENFORCE_MODE "${rawEnvMode}" (expected ask, block, or advisory)`);
    }
    envMode = rawEnvMode;
  }
  const merged = {
    ...(defaultOptions || {}),
    ...(ctxOptions || {}),
  };
  for (const key of Object.keys(merged)) {
    if (!PUBLIC_OPTION_KEYS.has(key)) {
      throw new TypeError(`${PLUGIN_ID}: unknown option "${key}"`);
    }
  }
  const mode = merged.mode === undefined ? envMode : merged.mode;
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) {
    throw new TypeError(`${PLUGIN_ID}: invalid mode "${String(mode)}" (expected ask, block, or advisory)`);
  }
  const opts = {
    enabled: readBooleanOption(merged, 'enabled', true),
    mode,
    shell: readBooleanOption(merged, 'shell', true),
    barGuard: readBooleanOption(merged, 'barGuard', true),
    compaction: readBooleanOption(merged, 'compaction', true),
  };
  if (merged.allowExternal !== undefined) {
    opts.allowExternal = readBooleanOption(merged, 'allowExternal', false);
  }
  return opts;
}

function createClassificationCache(opts, { capacity = MAX_CACHE_ENTRIES, ttlMs = CACHE_TTL_MS, maxBytes = MAX_INSPECT_BYTES, clock = Date.now } = {}) {
  const entries = new Map();
  const prune = () => {
    const now = clock();
    for (const [id, entry] of entries) {
      if (entry.expires <= now) entries.delete(id);
    }
  };
  return {
    classifyAndRemember(event) {
      if (!event || typeof event.id !== 'string' || !event.id) return;
      const tool = String(event.tool || '').toLowerCase();
      const input = event.input;
      if (!input || typeof input !== 'object') return;
      prune();
      let verdict;
      if (opts.shell && SHELL_TOOLS.has(tool)) {
        const cmd = input.command ?? input.cmd ?? '';
        if (typeof cmd !== 'string' || !cmd.trim()) {
          verdict = { kind: 'shell', blocked: false, oversized: false, reason: '' };
        } else if (Buffer.byteLength(cmd) > maxBytes) {
          verdict = {
            kind: 'shell',
            blocked: false,
            oversized: true,
            reason: `${PLUGIN_ID}: shell command exceeded inspection size limit; manual confirmation required.`,
          };
        } else {
          const res = inspectShellCommand(cmd, opts);
          verdict = { kind: 'shell', blocked: res.blocked, oversized: false, reason: res.reason };
        }
      } else if (opts.barGuard && EDIT_TOOLS.has(tool)) {
        const filePath = input.filePath || input.file_path || input.path || '';
        const safePath = typeof filePath === 'string' ? filePath : '';
        if (rawEditInputBytes(input) > maxBytes) {
          verdict = {
            kind: 'edit',
            blocked: false,
            oversized: true,
            reason: `${PLUGIN_ID}: edit payload for ${safePath || 'edit'} exceeded inspection size limit; manual confirmation required.`,
          };
        } else {
          const units = extractEditUnits(input);
          let blocked = false;
          let reason = '';
          for (const unit of units) {
            const res = inspectEditContent(safePath, unit.content, unit.changedMask);
            if (res.blocked) {
              blocked = true;
              reason = res.reason;
              break;
            }
          }
          verdict = { kind: 'edit', blocked, oversized: false, reason };
        }
      } else {
        return;
      }
      entries.delete(event.id);
      entries.set(event.id, {
        verdict,
        sessionID: event.sessionID,
        messageID: event.messageID,
        expires: clock() + ttlMs,
      });
      while (entries.size > capacity) {
        entries.delete(entries.keys().next().value);
      }
    },
    lookup(event) {
      prune();
      if (event?.source?.type !== 'tool' || typeof event.source.id !== 'string') return undefined;
      const entry = entries.get(event.source.id);
      if (entry && entry.sessionID === event.sessionID && entry.messageID === event.source.messageID) {
        return entry.verdict;
      }
      return undefined;
    },
    forget(event) {
      if (!event || typeof event.id !== 'string') return;
      const entry = entries.get(event.id);
      if (entry && entry.sessionID === event.sessionID && entry.messageID === event.messageID) {
        entries.delete(event.id);
      }
    },
    clear() {
      entries.clear();
    },
  };
}

async function publishAdvisory(ctx, sessionID, reason) {
  const put = ctx?.session?.instructions?.entry?.put;
  if (typeof put !== 'function' || typeof sessionID !== 'string' || !sessionID) {
    console.error(`${PLUGIN_ID}: advisory: ${reason}`);
    return;
  }
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => put({ sessionID, key: WARNING_KEY, value: reason })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('advisory instruction timeout')), INSTRUCTION_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
    console.error(`${PLUGIN_ID}: advisory: ${reason}`);
  } finally {
    clearTimeout(timer);
  }
}

function applyPermissionDecision(event, mode, reason) {
  if (event.effect === 'deny') return;
  if (mode === 'block') {
    event.effect = 'deny';
    event.message = reason;
    return;
  }
  if (mode === 'ask') {
    event.effect = 'ask';
    event.message = event.message ? `${event.message}; ${reason}` : reason;
  }
}

export function createMegapowersEnforceV2Plugin(defaultOptions = {}, internalOptions = {}) {
  return {
    id: PLUGIN_ID,
    server: createMegapowersEnforcePlugin,
    async setup(ctx) {
      const opts = normalizeV2Options(ctx?.options, defaultOptions);
      if (!opts.enabled) return async () => {};

      const cache = createClassificationCache(opts, {
        ...(typeof internalOptions?.cacheTtlMs === 'number' ? { ttlMs: internalOptions.cacheTtlMs } : {}),
        ...(typeof internalOptions?.maxInspectBytes === 'number' ? { maxBytes: internalOptions.maxInspectBytes } : {}),
        ...(typeof internalOptions?.clock === 'function' ? { clock: internalOptions.clock } : {}),
      });
      const registrations = [];
      const disposeAll = async () => {
        cache.clear();
        const active = registrations.splice(0, registrations.length);
        await Promise.allSettled(active.map(async (reg) => reg.dispose()));
      };
      const registerRequired = async (domain, domainName, name, callback) => {
        if (typeof domain?.hook !== 'function') {
          throw new Error(`${PLUGIN_ID}: required hook host ${domainName}.hook unavailable for ${name}`);
        }
        const reg = await domain.hook(name, callback);
        if (!reg || typeof reg.dispose !== 'function') {
          throw new Error(`${PLUGIN_ID}: hook registration ${domainName}.${name} did not return a disposer`);
        }
        registrations.push(reg);
      };

      const onPermissionEvaluate = async (event) => {
        if (!event || event.effect === 'deny') return;
        const action = String(event.action || '').toLowerCase();
        const verdict = cache.lookup(event);

        if (opts.shell && SHELL_TOOLS.has(action)) {
          if (verdict?.kind === 'shell') {
            if (verdict.oversized) {
              if (opts.mode === 'advisory') {
                await publishAdvisory(ctx, event.sessionID, verdict.reason);
              } else {
                applyPermissionDecision(event, 'ask', verdict.reason);
              }
            } else if (verdict.blocked) {
              if (opts.mode === 'advisory') {
                await publishAdvisory(ctx, event.sessionID, verdict.reason);
              } else {
                applyPermissionDecision(event, opts.mode, verdict.reason);
              }
            }
            return;
          }
          // Cache miss fallback: inspect scanner resources.
          const resources =
            typeof event.resources === 'string'
              ? [event.resources]
              : Array.isArray(event.resources)
                ? event.resources.filter((r) => typeof r === 'string' && r.trim())
                : [];
          const candidates = new Set();
          if (resources.length > 1) candidates.add(resources.join('\n'));
          for (const r of resources) candidates.add(r);
          for (const cmd of candidates) {
            const res = inspectShellCommand(cmd, opts);
            if (res.blocked) {
              if (opts.mode === 'advisory') {
                await publishAdvisory(ctx, event.sessionID, res.reason);
              } else {
                applyPermissionDecision(event, opts.mode, res.reason);
              }
              return;
            }
          }
          return;
        }

        if (opts.barGuard && EDIT_TOOLS.has(action)) {
          if (verdict?.kind === 'edit') {
            if (verdict.oversized) {
              if (opts.mode === 'advisory') {
                await publishAdvisory(ctx, event.sessionID, verdict.reason);
              } else {
                applyPermissionDecision(event, 'ask', verdict.reason);
              }
            } else if (verdict.blocked) {
              if (opts.mode === 'advisory') {
                await publishAdvisory(ctx, event.sessionID, verdict.reason);
              } else {
                applyPermissionDecision(event, opts.mode, verdict.reason);
              }
            }
            return;
          }
          if (event.source?.type === 'tool') {
            const reason = `${PLUGIN_ID}: edit classification unavailable for bar-guard (cache miss or expired); manual confirmation required.`;
            if (opts.mode === 'advisory') {
              await publishAdvisory(ctx, event.sessionID, reason);
            } else {
              applyPermissionDecision(event, 'ask', reason);
            }
          }
        }
      };

      const onCompaction = async (event) => {
        if (!opts.compaction || !event || !Array.isArray(event.system)) return;
        const already = event.system.some(
          (item) => item && typeof item === 'object' && item.text === MEGAPOWERS_A_ANCHOR,
        );
        if (!already) {
          event.system.push({ type: 'text', text: MEGAPOWERS_A_ANCHOR });
        }
      };

      try {
        if (opts.shell || opts.barGuard) {
          await registerRequired(ctx?.permission, 'permission', 'evaluate', async (event) => {
            try {
              await onPermissionEvaluate(event);
            } catch (err) {
              console.error(`${PLUGIN_ID}: permission.evaluate error ignored: ${err?.message || err}`);
            }
          });
          await registerRequired(ctx?.tool, 'tool', 'execute.before', (event) => {
            try {
              cache.classifyAndRemember(event);
            } catch (err) {
              console.error(`${PLUGIN_ID}: execute.before error ignored: ${err?.message || err}`);
            }
          });
          await registerRequired(ctx?.tool, 'tool', 'execute.after', (event) => {
            try {
              cache.forget(event);
            } catch (err) {
              console.error(`${PLUGIN_ID}: execute.after error ignored: ${err?.message || err}`);
            }
          });
        }
        if (opts.compaction) {
          await registerRequired(ctx?.session, 'session', 'compaction', async (event) => {
            try {
              await onCompaction(event);
            } catch (err) {
              console.error(`${PLUGIN_ID}: session.compaction error ignored: ${err?.message || err}`);
            }
          });
        }
      } catch (err) {
        await disposeAll();
        throw err;
      }

      return disposeAll;
    },
  };
}

export default createMegapowersEnforceV2Plugin();
