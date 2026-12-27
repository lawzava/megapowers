/**
 * Optional deterministic enforcement companion for OpenCode V2 (with V1 server
 * compatibility). Lives outside plugins/megapowers/ so the shipped plugin stays
 * passive and code-free.
 */

import { BRAND_NAME } from './brand.mjs';
import {
  COMPLETION_CLAIM_PATTERN,
  createSessionReceiptTracker,
  evaluateStop,
  hasVerificationResultOrGap,
} from './session-receipt.mjs';
import { inspectForegroundSleep, inspectHookBypass, inspectSessionGuards } from './shell-guards.mjs';
import {
  baseName,
  gitSubcommand,
  nestedShellScript,
  splitShellSegments,
  stripGroupDelimiters,
  stripLeadingEnvAndWrappers,
  tokenizeShell,
} from './shell-parse.mjs';

export { BRAND_NAME };
export { createSessionReceiptTracker, evaluateStop };
export { inspectSessionGuards };
export const PLUGIN_ID = `${BRAND_NAME}.enforce`;
const WARNING_KEY = `${BRAND_NAME}-enforce`;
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
    // git commit hook/signing bypasses are handled by inspectHookBypass,
    // which parses option values (`-m -n`) like shell_guards.go.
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
    const tokens = stripLeadingEnvAndWrappers(stripGroupDelimiters(tokenizeShell(segment)));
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

/**
 * `options.background` skips the sleep guard for a call the host detaches.
 * `denyOnly` marks a verdict that ask mode denies instead of prompting.
 */
export function inspectShellCommand(command, options = {}) {
  const allowExternal =
    options.allowExternal ??
    (typeof process !== 'undefined' && process.env?.MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL === '1');
  if (!command || typeof command !== 'string') {
    return { blocked: false, reason: '' };
  }
  // Hook-bypass and foreground-sleep guards run before the allow switch:
  // allowExternal approves external effects only.
  const bypass = inspectHookBypass(command);
  if (bypass) return { blocked: true, reason: bypass };
  const sleep = options.background === true ? '' : inspectForegroundSleep(command);
  if (sleep) return { blocked: true, denyOnly: true, reason: sleep };
  if (allowExternal) return { blocked: false, reason: '' };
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

const EDIT_TEXT_KEYS = ['newString', 'new_string', 'newText', 'content', 'Replacement'];
const EDIT_PATCH_KEYS = ['patchText', 'patch'];

function normalizeTargetPath(p) {
  if (typeof p !== 'string') return '';
  let norm = p.trim();
  if (process.platform === 'win32') norm = norm.replaceAll('\\', '/');
  while (norm.startsWith('./') && norm.length > 2) norm = norm.slice(2);
  return norm;
}

function extractPatchTargetPaths(patchText) {
  if (typeof patchText !== 'string' || !patchText) return [];
  const paths = [];
  for (const rawLine of patchText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const ap = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/.exec(line);
    if (ap) {
      paths.push(normalizeTargetPath(ap[1]));
      continue;
    }
    const mv = /^\*\*\*\s+Move to:\s+(.+)$/.exec(line);
    if (mv) {
      paths.push(normalizeTargetPath(mv[1]));
      continue;
    }
    if (line.startsWith('+++ ')) {
      let p = line.slice(4).trim();
      if (p.startsWith('b/')) p = p.slice(2);
      if (p && p !== '/dev/null') paths.push(normalizeTargetPath(p));
    }
  }
  return paths;
}

function rawEditInputBytes(args) {
  if (!args || typeof args !== 'object') return 0;
  let total = 0;
  for (const key of [...EDIT_TEXT_KEYS, ...EDIT_PATCH_KEYS]) {
    if (typeof args[key] === 'string') total += Buffer.byteLength(args[key]);
  }
  if (Array.isArray(args.edits)) {
    for (const item of args.edits) {
      if (!item || typeof item !== 'object') continue;
      for (const key of [...EDIT_TEXT_KEYS, ...EDIT_PATCH_KEYS]) {
        if (typeof item[key] === 'string') total += Buffer.byteLength(item[key]);
      }
    }
  }
  return total;
}

function extractEditPayload(args) {
  if (!args || typeof args !== 'object') return { units: [], malformed: false, targetPaths: [] };
  const units = [];
  const targetPaths = [];
  let malformed = false;
  const topPath = normalizeTargetPath(args.filePath || args.file_path || args.path || '');
  if (topPath) targetPaths.push(topPath);

  for (const key of EDIT_TEXT_KEYS) {
    if (typeof args[key] === 'string' && args[key]) {
      units.push({ content: args[key], changedMask: null, targetPath: topPath });
    }
  }
  for (const key of EDIT_PATCH_KEYS) {
    if (typeof args[key] === 'string' && args[key]) {
      const pPaths = extractPatchTargetPaths(args[key]);
      targetPaths.push(...pPaths);
      for (const u of extractPatchEditUnits(args[key])) {
        units.push({ ...u, targetPath: topPath || pPaths[0] || '' });
      }
    }
  }
  if (args.edits !== undefined) {
    if (!Array.isArray(args.edits)) {
      malformed = true;
    } else {
      for (const item of args.edits) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          malformed = true;
          continue;
        }
        const itemPath = normalizeTargetPath(item.filePath || item.file_path || item.path || '') || topPath;
        if (itemPath && !targetPaths.includes(itemPath)) targetPaths.push(itemPath);
        let itemUnits = 0;
        for (const key of EDIT_TEXT_KEYS) {
          if (typeof item[key] === 'string' && item[key]) {
            units.push({ content: item[key], changedMask: null, targetPath: itemPath });
            itemUnits += 1;
          }
        }
        for (const key of EDIT_PATCH_KEYS) {
          if (typeof item[key] === 'string' && item[key]) {
            const pPaths = extractPatchTargetPaths(item[key]);
            targetPaths.push(...pPaths);
            for (const u of extractPatchEditUnits(item[key])) {
              units.push({ ...u, targetPath: itemPath || pPaths[0] || '' });
              itemUnits += 1;
            }
          }
        }
        if (itemUnits === 0) malformed = true;
      }
    }
  }
  return { units, malformed, targetPaths };
}

function extractEditUnits(args) {
  return extractEditPayload(args).units;
}

export function inspectCompletionClaim(message, dirtyCodeFiles = []) {
  if (!dirtyCodeFiles || dirtyCodeFiles.length === 0) {
    return { blocked: false, reason: '' };
  }
  const text = (message || '').trim();
  if (!text || !COMPLETION_CLAIM_PATTERN.test(text) || hasVerificationResultOrGap(text, dirtyCodeFiles)) {
    return { blocked: false, reason: '' };
  }
  return {
    blocked: true,
    reason: `Modified code files (${dirtyCodeFiles.join(', ')}) lack a fresh verification command/result or explicit NOT VERIFIED gap.`,
  };
}

/** Bounded map from tool call ID to its arguments, so execute.after can read them. */
function createCallArgsStore(capacity = MAX_CACHE_ENTRIES) {
  const entries = new Map();
  return {
    put(key, value) {
      if (typeof key !== 'string' || !key) return;
      entries.delete(key);
      entries.set(key, value);
      while (entries.size > capacity) entries.delete(entries.keys().next().value);
    },
    take(key) {
      if (typeof key !== 'string' || !key) return undefined;
      const value = entries.get(key);
      entries.delete(key);
      return value;
    },
    clear() {
      entries.clear();
    },
  };
}

function defaultCwd() {
  try {
    return typeof process !== 'undefined' && typeof process.cwd === 'function' ? process.cwd() : '';
  } catch {
    // A deleted working directory makes process.cwd() throw: cwd unknown.
    return '';
  }
}

/**
 * Receipt cwd from candidate getters in priority order. Each candidate is a
 * function, called only when every earlier one returned undefined, so an
 * unused lower-priority property getter never runs. An undefined candidate
 * (property omitted or set to undefined) falls through to the next one. The
 * first defined candidate decides: a non-empty string is used as is; any other
 * value ('', null, 0, false, an object) makes the cwd unknown (''), so a
 * receipt never takes its baseline or blueprint gates from another checkout.
 * `fallback`, when given, is a function called only when every candidate is
 * undefined, so process.cwd() never runs while a defined candidate decides.
 */
function pickReceiptCwd(candidates, fallback) {
  for (const read of candidates) {
    const c = read();
    if (c === undefined) continue;
    return typeof c === 'string' && c ? c : '';
  }
  if (typeof fallback !== 'function') return '';
  const c = fallback();
  return typeof c === 'string' && c ? c : '';
}

/**
 * OpenCode V1 server plugin. `options.receiptTracker` injects a session
 * receipt tracker; otherwise the plugin creates its own.
 */
export function createMegapowersEnforcePlugin(options = {}) {
  const receipts = options?.receiptTracker || createSessionReceiptTracker();
  const callArgs = createCallArgsStore();
  return {
    'tool.execute.before': async (input, output) => {
      const tool = String(input?.tool || '').toLowerCase();
      const args = output?.args || {};
      callArgs.put(input?.callID, args);
      try {
        receipts.ensureBaseline?.(input?.sessionID, pickReceiptCwd([() => input?.cwd, () => options?.cwd], defaultCwd));
      } catch (err) {
        console.error(`${PLUGIN_ID}: session baseline error: ${err?.message || err}`);
      }
      if (SHELL_TOOLS.has(tool)) {
        const cmd = args.command || args.cmd || '';
        const res = inspectShellCommand(cmd, { allowExternal: options.allowExternal, background: args.background });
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
    'tool.execute.after': async (input, output) => {
      const args = callArgs.take(input?.callID) || input?.args || {};
      try {
        receipts.record({
          sessionID: input?.sessionID,
          cwd: pickReceiptCwd([() => input?.cwd, () => options?.cwd], defaultCwd),
          tool: input?.tool,
          args,
          response: output,
        });
      } catch (err) {
        console.error(`${PLUGIN_ID}: session receipt error: ${err?.message || err}`);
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

function classifyEditInput(input, maxBytes) {
  const safePath = normalizeTargetPath(input.filePath || input.file_path || input.path || '');
  if (rawEditInputBytes(input) > maxBytes) {
    return {
      kind: 'edit',
      blocked: false,
      oversized: true,
      reason: `${PLUGIN_ID}: edit payload for ${safePath || 'edit'} exceeded inspection size limit; manual confirmation required.`,
    };
  }
  const { units, malformed } = extractEditPayload(input);
  for (const unit of units) {
    const res = inspectEditContent(unit.targetPath || safePath, unit.content, unit.changedMask);
    if (res.blocked) return { kind: 'edit', blocked: true, oversized: false, reason: res.reason };
  }
  if (malformed) {
    return {
      kind: 'edit',
      blocked: true,
      oversized: false,
      reason: `${PLUGIN_ID}: edit classification unavailable for bar-guard (malformed or incomplete edit item); manual confirmation required.`,
    };
  }
  return { kind: 'edit', blocked: false, oversized: false, reason: '' };
}

/**
 * Classifies edit arguments carried directly on a permission event across all
 * candidate containers. Empty containers never suppress populated siblings;
 * conflicting containers, malformed items, or zero extractable units do not
 * return a clean verdict.
 */
function classifyInlineEdit(event, maxBytes) {
  const candidates = [event.args, event.input, event.toolArgs, event.tool?.args, event.metadata?.args, event.metadata?.input];
  const populated = [];
  let sawContainer = false;
  let sawMalformed = false;
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    sawContainer = true;
    const safePath = normalizeTargetPath(candidate.filePath || candidate.file_path || candidate.path || '');
    if (rawEditInputBytes(candidate) > maxBytes) {
      return {
        kind: 'edit',
        blocked: false,
        oversized: true,
        reason: `${PLUGIN_ID}: edit payload for ${safePath || 'edit'} exceeded inspection size limit; manual confirmation required.`,
      };
    }
    const { units, malformed, targetPaths } = extractEditPayload(candidate);
    if (malformed) sawMalformed = true;
    if (units.length === 0) continue;
    populated.push({
      safePath,
      units,
      fingerprint: JSON.stringify([safePath, targetPaths, units.map((u) => [u.targetPath || safePath, u.content])]),
    });
  }
  if (populated.length === 0) {
    if (!sawContainer) return undefined;
    return {
      kind: 'edit',
      blocked: true,
      oversized: false,
      reason: `${PLUGIN_ID}: edit classification unavailable for bar-guard (incomplete or empty inline edit payload); manual confirmation required.`,
    };
  }
  for (const entry of populated) {
    for (const unit of entry.units) {
      const res = inspectEditContent(unit.targetPath || entry.safePath, unit.content, unit.changedMask);
      if (res.blocked) return { kind: 'edit', blocked: true, oversized: false, reason: res.reason };
    }
  }
  if (sawMalformed) {
    return {
      kind: 'edit',
      blocked: true,
      oversized: false,
      reason: `${PLUGIN_ID}: edit classification unavailable for bar-guard (malformed or incomplete edit item); manual confirmation required.`,
    };
  }
  if (populated.length > 1) {
    const first = populated[0].fingerprint;
    if (populated.some((entry) => entry.fingerprint !== first)) {
      return {
        kind: 'edit',
        blocked: true,
        oversized: false,
        reason: `${PLUGIN_ID}: conflicting inline edit payloads across event containers; manual confirmation required.`,
      };
    }
  }
  return { kind: 'edit', blocked: false, oversized: false, reason: '' };
}

function createClassificationCache(opts, { capacity = MAX_CACHE_ENTRIES, ttlMs = CACHE_TTL_MS, maxBytes = MAX_INSPECT_BYTES, clock = Date.now } = {}) {
  const entries = new Map();
  const prune = () => {
    const now = clock();
    for (const [id, entry] of entries) {
      // A cache miss skips the sleep guard, so a denied sleep must outlive the
      // TTL. forget() or the capacity limit removes it.
      if (entry.expires <= now && !entry.verdict.denyOnly) entries.delete(id);
    }
  };
  const remember = (event, verdict) => {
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
          const res = inspectShellCommand(cmd, { ...opts, background: input.background });
          verdict = { kind: 'shell', blocked: res.blocked, denyOnly: res.denyOnly === true, oversized: false, reason: res.reason };
        }
      } else if (opts.barGuard && EDIT_TOOLS.has(tool)) {
        verdict = classifyEditInput(input, maxBytes);
      } else {
        return;
      }
      remember(event, verdict);
    },
    /** Records that classification threw, so a later lookup is not read as clean. */
    markError(event, err) {
      if (!event || typeof event.id !== 'string' || !event.id) return;
      prune();
      remember(event, {
        kind: 'error',
        blocked: true,
        oversized: false,
        reason: `${PLUGIN_ID}: tool classification failed (${err?.message || err}); manual confirmation required.`,
      });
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

/**
 * OpenCode V2 plugin. `internalOptions.receiptTracker` injects the session
 * receipt tracker exposed as `plugin.receipts`. `plugin.evaluateStop(input,
 * { mode })` runs the turn-end check for hosts or tests that expose no
 * turn-end hook; it defaults to the mode resolved at setup ('ask' before setup).
 */
export function createMegapowersEnforceV2Plugin(defaultOptions = {}, internalOptions = {}) {
  const receipts = internalOptions?.receiptTracker || createSessionReceiptTracker();
  let resolvedMode = 'ask';
  return {
    id: PLUGIN_ID,
    server: createMegapowersEnforcePlugin,
    receipts,
    evaluateStop(input, stopOpts = {}) {
      return evaluateStop(input, receipts, { mode: stopOpts.mode || resolvedMode });
    },
    async setup(ctx) {
      const opts = normalizeV2Options(ctx?.options, defaultOptions);
      if (!opts.enabled) return async () => {};
      resolvedMode = opts.mode;

      const maxInspectBytes = typeof internalOptions?.maxInspectBytes === 'number' ? internalOptions.maxInspectBytes : MAX_INSPECT_BYTES;
      const cache = createClassificationCache(opts, {
        ...(typeof internalOptions?.cacheTtlMs === 'number' ? { ttlMs: internalOptions.cacheTtlMs } : {}),
        maxBytes: maxInspectBytes,
        ...(typeof internalOptions?.clock === 'function' ? { clock: internalOptions.clock } : {}),
      });
      const callArgs = createCallArgsStore();
      const cwd = pickReceiptCwd([() => ctx?.directory, () => ctx?.worktree, () => ctx?.cwd], defaultCwd);
      const recordReceipt = (event) => {
        if (!event || typeof event !== 'object') return;
        const args = callArgs.take(event.id);
        receipts.record({
          sessionID: event.sessionID,
          cwd: pickReceiptCwd([() => event.cwd, () => cwd]),
          tool: event.tool,
          args: event.input && typeof event.input === 'object' ? event.input : args,
          response: event.output ?? event.result ?? event.response,
        });
      };
      const registrations = [];
      const disposeAll = async () => {
        cache.clear();
        callArgs.clear();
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

      // Oversized payloads ask; deny-only verdicts never ask; other blocked
      // verdicts and classification errors follow the mode.
      const applyVerdict = async (event, verdict) => {
        if (!verdict || (!verdict.oversized && !verdict.blocked)) return;
        if (opts.mode === 'advisory') {
          await publishAdvisory(ctx, event.sessionID, verdict.reason);
        } else {
          applyPermissionDecision(event, verdict.oversized ? 'ask' : verdict.denyOnly ? 'block' : opts.mode, verdict.reason);
        }
      };

      const onPermissionEvaluate = async (event) => {
        if (!event || event.effect === 'deny') return;
        const action = String(event.action || '').toLowerCase();
        const verdict = cache.lookup(event);
        if (verdict?.kind === 'error') {
          await applyVerdict(event, verdict);
          return;
        }

        if (opts.shell && SHELL_TOOLS.has(action)) {
          if (verdict?.kind === 'shell') {
            await applyVerdict(event, verdict);
            return;
          }
          // Cache miss fallback: inspect scanner resources. They carry no loop or
          // background context, so the sleep guard is skipped.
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
            const res = inspectShellCommand(cmd, { ...opts, background: true });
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
            await applyVerdict(event, verdict);
            return;
          }
          // Cache miss: classify edit arguments carried on the event before falling back.
          const inlineVerdict = classifyInlineEdit(event, maxInspectBytes);
          if (inlineVerdict) {
            await applyVerdict(event, inlineVerdict);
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
              // Fail closed in block mode and ask in ask mode instead of passing silently.
              const reason = `${PLUGIN_ID}: permission check failed (${err?.message || err}); manual confirmation required.`;
              console.error(`${PLUGIN_ID}: permission.evaluate error (mode ${opts.mode}): ${err?.stack || err}`);
              if (!event || typeof event !== 'object') return;
              try {
                if (opts.mode === 'advisory') await publishAdvisory(ctx, event.sessionID, reason);
                else applyPermissionDecision(event, opts.mode, reason);
              } catch (inner) {
                console.error(`${PLUGIN_ID}: permission.evaluate fallback error: ${inner?.message || inner}`);
              }
            }
          });
          await registerRequired(ctx?.tool, 'tool', 'execute.before', (event) => {
            try {
              cache.classifyAndRemember(event);
            } catch (err) {
              console.error(`${PLUGIN_ID}: execute.before error, call marked unclassified: ${err?.stack || err}`);
              try {
                cache.markError(event, err);
              } catch (inner) {
                console.error(`${PLUGIN_ID}: execute.before marker error: ${inner?.message || inner}`);
              }
            }
            try {
              if (event && typeof event.id === 'string') callArgs.put(event.id, event.input);
              receipts.ensureBaseline?.(event?.sessionID, pickReceiptCwd([() => event?.cwd, () => cwd]));
            } catch (err) {
              console.error(`${PLUGIN_ID}: execute.before receipt args error: ${err?.message || err}`);
            }
          });
          await registerRequired(ctx?.tool, 'tool', 'execute.after', (event) => {
            try {
              cache.forget(event);
            } catch (err) {
              console.error(`${PLUGIN_ID}: execute.after error: ${err?.message || err}`);
            }
            try {
              recordReceipt(event);
            } catch (err) {
              console.error(`${PLUGIN_ID}: session receipt error: ${err?.message || err}`);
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
