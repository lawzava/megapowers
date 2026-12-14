/**
 * Per-session execution receipts and the completion-claim (Stop) check.
 *
 * The receipt records what the session itself changed and whether a real
 * verification command passed after the last code edit, so the stop check
 * does not depend on worktree state or on prose in the final message.
 *
 * Mirrors extras/enforcement/cmd/megapowers-enforce/session_receipt.go and
 * handleStop in main.go. The OpenCode plugin keeps receipts in memory.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, readlinkSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';

import { splitShellSegmentsDetailed } from './shell-guards.mjs';
import { baseName, nestedShellScript, stripLeadingEnvAndWrappers, tokenizeShell } from './shell-parse.mjs';

const MAX_RECEIPT_BYTES = 1 << 20;
const MAX_FINGERPRINT_BYTES = 16 << 20;
const MAX_SESSIONS = 512;
const RECEIPT_EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'patch', 'apply_patch']);
const RECEIPT_SHELL_TOOLS = new Set(['bash', 'shell', 'exec_command', 'run_command']);
const CODE_EXTENSIONS = new Set(['.go', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.sh', '.sql']);

const EXIT_CODE_TEXT_PATTERN = /^(?:exit code|process exited with code|exit status)[:\s]+(-?\d+)\b/im;
const FAILURE_MARKER_PATTERN =
  /(^--- FAIL\b|^FAIL\b|\bFAILED\b|\b[1-9]\d*\s+(?:failed|failing|failures?)\b|^panic:|^npm ERR!|^error(?:\[E\d+\])?:|Command failed with exit code)/m;

// Runner and argument shapes accepted in a prose receipt when no session
// receipt exists. Same text as receiptRunnerPattern/receiptArgsPattern in main.go.
const RECEIPT_RUNNER =
  '(?:go test|go vet|npm test|npm run test|pnpm test|pnpm run test|yarn test|bun test|npx jest|npx vitest|npx playwright test|vitest|jest|uv run pytest|poetry run pytest|pytest|cargo test|cargo check|(?:\\./)?gradlew(?:\\s+[A-Za-z][\\w:-]*){0,3}|mvn test|dotnet test|mix test|bundle exec rspec|rspec|rails test|turbo run test|turbo test|just test|bazel test|make test|(?:[A-Za-z0-9_./-]*/)?validate\\.sh|node --test|archlint)';
const RECEIPT_ARGS = '(?:\\s+(?:-[A-Za-z0-9._=/-]+|\\.?/[A-Za-z0-9._/@:-]+|[A-Za-z0-9_.-]+/[A-Za-z0-9._/@:-]+|\\.)){0,6}';
const RECEIPT_RESULT =
  '`?\\s*(?:[:(\\-,]\\s*|\\s+)(?:(?:[1-9]\\d*\\s+)?passed|passing|exit 0|0 failed|succeeded|ok|build successful)\\b';

export const COMPLETION_CLAIM_PATTERN = /\b(done|complete|completed|ready to merge|ready for review|all set|fixed|resolved|finished)\b/i;
export const EXPLICIT_GAP_PATTERN = /(not verified|\bunverified\b|\bnot run\b|\bskipped\b|\bblocked\b)/i;
const HEDGE_OR_NEGATE_PATTERN =
  /\b(not|never|didn't|hasn't|haven't|won't|wouldn't|might|may|maybe|probably|hopefully|should|could|would|if|whether|without|unless)\b/i;
const RAN_RECEIPT_PATTERN = new RegExp(
  `(?:^|\\b(?:and|then)\\s+)(?:(?:i|we)\\s+)?(?:ran|executed|verified\\s+with)\\s+\`?${RECEIPT_RUNNER}${RECEIPT_ARGS}${RECEIPT_RESULT}`,
  'i',
);
const DIRECT_RECEIPT_PATTERN = new RegExp(`^\`?${RECEIPT_RUNNER}${RECEIPT_ARGS}${RECEIPT_RESULT}`, 'i');
const CLAUSE_BREAK_PATTERN = /[\n;]+|\.(?:\s+|$)/;

// Command prefixes compared token by token after leading env assignments and
// wrappers are removed. The first token is compared by base name.
const VERIFICATION_RUNNERS = [
  ['go', 'test'], ['go', 'vet'],
  ['npm', 'test'], ['npm', 'run', 'test'], ['pnpm', 'test'], ['pnpm', 'run', 'test'],
  ['yarn', 'test'], ['yarn', 'run', 'test'], ['bun', 'test'], ['bun', 'run', 'test'],
  ['npx', 'jest'], ['npx', 'vitest'], ['npx', 'playwright', 'test'],
  ['vitest'], ['jest'],
  ['pytest'], ['python', '-m', 'pytest'], ['python3', '-m', 'pytest'],
  ['uv', 'run', 'pytest'], ['poetry', 'run', 'pytest'],
  ['cargo', 'test'], ['cargo', 'check'],
  ['gradlew'], ['mvn', 'test'], ['dotnet', 'test'], ['mix', 'test'],
  ['bundle', 'exec', 'rspec'], ['rspec'], ['rails', 'test'],
  ['turbo', 'test'], ['turbo', 'run', 'test'], ['just', 'test'], ['bazel', 'test'],
  ['make', 'test'], ['validate.sh'], ['node', '--test'], ['archlint'],
];

/** Same extension rule as Go filepath.Ext: the suffix from the last dot of the last element. */
export function isCodeFile(path) {
  if (typeof path !== 'string') return false;
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot >= 0 && CODE_EXTENSIONS.has(base.slice(dot).toLowerCase());
}

function rfc3339(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function firstString(obj, ...keys) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of keys) {
    if (typeof obj[k] === 'string' && obj[k] !== '') return obj[k];
  }
  return '';
}

function mergePaths(existing, add) {
  return [...new Set([...existing, ...add])].sort();
}

// A cwd that is not a string is unknown: never guess another checkout.
function knownCwd(cwd) {
  return typeof cwd === 'string' ? cwd : '';
}

function displayPath(p, cwd) {
  if (typeof cwd === 'string' && cwd && isAbsolute(p)) {
    const rel = relative(cwd, p);
    if (!rel.startsWith('..')) return rel.split('\\').join('/');
  }
  return p.split('\\').join('/');
}

function patchHeaderPaths(text) {
  const paths = [];
  for (let line of text.split('\n')) {
    line = line.replace(/\r+$/, '');
    for (const prefix of ['*** Update File:', '*** Add File:', '*** Delete File:', '*** Move to:']) {
      if (line.startsWith(prefix)) {
        const p = line.slice(prefix.length).trim();
        if (p) paths.push(p);
      }
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      let p = line.slice(4).trim();
      const tab = p.indexOf('\t');
      if (tab >= 0) p = p.slice(0, tab);
      if (p && p !== '/dev/null') {
        if (p.startsWith('a/')) p = p.slice(2);
        if (p.startsWith('b/')) p = p.slice(2);
        paths.push(p);
      }
    }
  }
  return paths;
}

/** File paths named by an edit tool's input: direct path keys plus patch headers. */
export function editedPaths(args) {
  if (!args || typeof args !== 'object') return [];
  const paths = [];
  for (const k of ['file_path', 'filePath', 'path', 'notebook_path']) {
    if (typeof args[k] === 'string' && args[k].trim()) paths.push(args[k].trim());
  }
  for (const v of Object.values(args)) {
    if (typeof v === 'string' && v.includes('\n')) paths.push(...patchHeaderPaths(v));
    if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === 'string' && item.includes('\n')) paths.push(...patchHeaderPaths(item));
      }
    }
  }
  return paths;
}

function numericCode(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : undefined;
  if (typeof v === 'string' && /^\s*[-+]?\d+\s*$/.test(v)) return Number.parseInt(v, 10);
  return undefined;
}

function textSucceeded(text) {
  const m = EXIT_CODE_TEXT_PATTERN.exec(text);
  if (m) return m[1] === '0';
  return text.trim() !== '' && !FAILURE_MARKER_PATTERN.test(text);
}

/**
 * Reports whether a shell tool result proves a zero exit. An explicit numeric
 * exit code decides (including OpenCode `metadata.exit`). Without one, the
 * result must carry non-empty output with no error, interruption, or failure
 * marker.
 */
export function bashSucceeded(resp) {
  if (typeof resp === 'string') return textSucceeded(resp);
  if (!resp || typeof resp !== 'object' || Array.isArray(resp)) return false;
  for (const k of ['is_error', 'isError', 'interrupted', 'timed_out', 'timedOut']) {
    if (resp[k] === true) return false;
  }
  if (resp.success === false) return false;
  if (typeof resp.error === 'string' && resp.error.trim()) return false;
  for (const k of ['exit_code', 'exitCode', 'exit_status', 'returncode', 'returnCode', 'code']) {
    if (resp[k] !== undefined && resp[k] !== null) return numericCode(resp[k]) === 0;
  }
  if (resp.status !== undefined && resp.status !== null) {
    const code = numericCode(resp.status);
    if (code !== undefined) return code === 0;
    if (typeof resp.status === 'number') return false;
  }
  const meta = resp.metadata;
  if (meta && typeof meta === 'object') {
    for (const k of ['exit', 'exit_code', 'exitCode']) {
      if (meta[k] !== undefined && meta[k] !== null) return numericCode(meta[k]) === 0;
    }
  }
  let text = '';
  for (const k of ['stdout', 'stderr', 'output', 'aggregated_output', 'formatted_output', 'content']) {
    if (typeof resp[k] === 'string') text += `${resp[k]}\n`;
  }
  return textSucceeded(text);
}

function readSmallFile(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info || !info.isFile()) return undefined;
  const fd = openSync(path, 'r');
  try {
    const size = Math.min(fstatSync(fd).size, MAX_RECEIPT_BYTES);
    const buf = Buffer.alloc(size);
    const n = readSync(fd, buf, 0, size, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/** Each blueprint.json gate as a normalized space-joined command. */
export function blueprintGates(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return [];
  let doc;
  try {
    const data = readSmallFile(join(cwd, 'blueprint.json'));
    if (data === undefined) return [];
    doc = JSON.parse(data);
  } catch {
    return [];
  }
  const gates = [];
  const raw = doc && typeof doc.gates === 'object' && doc.gates !== null ? Object.values(doc.gates) : [];
  for (const g of raw) {
    let tokens = [];
    if (typeof g === 'string') tokens = tokenizeShell(g);
    else if (Array.isArray(g) && g.every((a) => typeof a === 'string')) tokens = g;
    if (tokens.length > 0) gates.push(tokens.join(' '));
  }
  return gates.sort();
}

function applyShellSet(opts, args) {
  let { errexit, pipefail } = opts;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--' || a.length < 2 || (a[0] !== '-' && a[0] !== '+') || a.startsWith('--')) break;
    const on = a[0] === '-';
    let takesName = false;
    for (let j = 1; j < a.length; j += 1) {
      if (a[j] === 'e') errexit = on;
      else if (a[j] === 'o') takesName = true;
    }
    if (takesName && i + 1 < args.length) {
      i += 1;
      if (args[i] === 'pipefail') pipefail = on;
      else if (args[i] === 'errexit') errexit = on;
    }
  }
  return { errexit, pipefail };
}

function isVerificationCommand(tokens, gates) {
  const norm = [baseName(tokens[0]), ...tokens.slice(1)];
  if ((norm[0] === 'bash' || norm[0] === 'sh') && tokens.length > 1 && baseName(tokens[1]) === 'validate.sh') return true;
  for (const prefix of VERIFICATION_RUNNERS) {
    if (norm.length >= prefix.length && prefix.every((want, j) => norm[j] === want)) return true;
  }
  const joined = tokens.join(' ');
  return gates.some((g) => joined === g || joined.startsWith(`${g} `));
}

function statusPropagates(rest, opts, inAndList) {
  let cur = { ...opts };
  let andList = inAndList;
  for (let k = 0; k < rest.length; k += 1) {
    const seg = rest[k];
    if (seg.background) return false;
    if (k > 0 && !seg.subshell) {
      const tokens = stripLeadingEnvAndWrappers(tokenizeShell(seg.text));
      if (tokens.length > 0 && tokens[0] === 'set') cur = applyShellSet(cur, tokens.slice(1));
    }
    switch (seg.sep) {
      case '':
        break;
      case '&&':
        andList = true;
        break;
      case '|':
      case '|&':
        if (!cur.pipefail) return false;
        break;
      case ';':
      case '\n':
        if (!cur.errexit || andList) return false;
        return true;
      default:
        return false;
    }
  }
  return true;
}

/**
 * Reports whether the command's exit status is the exit status of a
 * recognized verification command: not backgrounded, not after `||`, and
 * followed only by `&&`, pipes under active pipefail, or `;`/newlines under
 * active set -e outside an && list.
 */
export function runsVerification(command, gates = [], depth = 0) {
  if (depth > 4 || typeof command !== 'string') return false;
  const segs = splitShellSegmentsDetailed(command);
  let opts = { errexit: false, pipefail: false };
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    const tokens = stripLeadingEnvAndWrappers(tokenizeShell(seg.text));
    if (tokens.length === 0) continue;
    if (tokens[0] === 'set') {
      if (!seg.subshell) opts = applyShellSet(opts, tokens.slice(1));
      continue;
    }
    const prevSep = i > 0 ? segs[i - 1].sep : '';
    // A gate inside a ( ... ) subshell is not credited: the subshell can
    // reset errexit and mask the gate's failure.
    if (seg.background || seg.subshell || prevSep === '||') continue;
    let isGate = isVerificationCommand(tokens, gates);
    if (!isGate) {
      const inner = nestedShellScript(tokens);
      if (inner !== null) isGate = runsVerification(inner, gates, depth + 1);
    }
    if (isGate && statusPropagates(segs.slice(i), opts, prevSep === '&&')) return true;
  }
  return false;
}

function fileFingerprint(fullPath) {
  let info;
  try {
    info = lstatSync(fullPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'deleted';
    return 'stat-error';
  }
  if (info.isSymbolicLink()) {
    try {
      return `symlink:${readlinkSync(fullPath)}`;
    } catch {
      return 'symlink-error';
    }
  }
  if (!info.isFile()) return `mode:${info.mode}`;
  try {
    const fd = openSync(fullPath, 'r');
    try {
      const hash = createHash('sha256');
      const chunk = Buffer.alloc(65536);
      let remaining = Math.min(info.size, MAX_FINGERPRINT_BYTES);
      let offset = 0;
      while (remaining > 0) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, remaining), offset);
        if (n <= 0) break;
        hash.update(chunk.subarray(0, n));
        offset += n;
        remaining -= n;
      }
      return `sha256:${hash.digest('hex')}:${info.size}`;
    } finally {
      closeSync(fd);
    }
  } catch {
    return 'read-error';
  }
}

function gitStatusCodePaths(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  let out;
  try {
    out = execFileSync('git', ['-C', cwd, 'status', '--porcelain=v1', '-uall', '-z'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * MAX_RECEIPT_BYTES,
    });
  } catch {
    return null;
  }
  const records = out.split('\0');
  const files = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    if ('RC'.includes(xy[0]) || 'RC'.includes(xy[1])) i += 1; // next record holds the original path
    if (isCodeFile(rec.slice(3))) files.push(rec.slice(3));
  }
  return files;
}

function dirtyCodeFingerprints(cwd) {
  const files = gitStatusCodePaths(cwd);
  if (files === null) return null;
  let root;
  try {
    root = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
  if (!root) return null;
  const fp = {};
  for (const f of files) {
    fp[f] = fileFingerprint(join(root, f));
  }
  return fp;
}

function diffDirty(previous, current) {
  const prev = previous || {};
  const changed = [];
  for (const [f, fp] of Object.entries(current)) {
    if (prev[f] !== fp) changed.push(f);
  }
  for (const f of Object.keys(prev)) {
    if (!Object.prototype.hasOwnProperty.call(current, f)) changed.push(f);
  }
  return changed.sort();
}

function observeDirty(r, cwd) {
  if (!r.baselineCaptured) return [];
  const targetCwd = r.baselineCwd || cwd;
  const current = dirtyCodeFingerprints(targetCwd);
  if (current === null) return [];
  const changed = diffDirty(r.observedDirtyFiles, current);
  r.observedDirtyFiles = current;
  return changed;
}

function emptyReceipt(sessionID) {
  return {
    sessionID,
    baselineCaptured: false,
    baselineCwd: '',
    baselineDirtyFiles: {},
    observedDirtyFiles: {},
    modifiedCodeFiles: [],
    unverifiedCodeFiles: [],
    verificationFresh: false,
    lastGateCmd: '',
    lastGateAt: '',
    updatedAt: '',
  };
}

function newReceipt(sessionID, cwd) {
  const r = emptyReceipt(sessionID);
  const fp = dirtyCodeFingerprints(cwd);
  if (fp !== null) {
    r.baselineCaptured = true;
    r.baselineCwd = cwd;
    r.baselineDirtyFiles = { ...fp };
    r.observedDirtyFiles = { ...fp };
  }
  return r;
}

function cloneReceipt(r) {
  return {
    ...r,
    baselineDirtyFiles: { ...(r.baselineDirtyFiles || {}) },
    observedDirtyFiles: { ...(r.observedDirtyFiles || {}) },
    modifiedCodeFiles: [...r.modifiedCodeFiles],
    unverifiedCodeFiles: [...r.unverifiedCodeFiles],
  };
}

/**
 * In-memory receipt store keyed by session ID. `record` takes one completed
 * tool call: { sessionID, cwd, tool, args, response }.
 */
export function createSessionReceiptTracker({ clock = () => new Date(), maxSessions = MAX_SESSIONS } = {}) {
  const receipts = new Map();
  return {
    ensureBaseline(sessionID, cwd) {
      if (typeof sessionID !== 'string' || !sessionID.trim()) return undefined;
      const existing = receipts.get(sessionID);
      if (existing) return cloneReceipt(existing);
      const r = newReceipt(sessionID, knownCwd(cwd));
      if (!r.baselineCaptured) return undefined;
      r.updatedAt = rfc3339(clock());
      receipts.set(sessionID, r);
      while (receipts.size > maxSessions) receipts.delete(receipts.keys().next().value);
      return cloneReceipt(r);
    },
    record({ sessionID, cwd: rawCwd, tool, args, response } = {}) {
      if (typeof sessionID !== 'string' || !sessionID.trim()) return undefined;
      const cwd = knownCwd(rawCwd);
      const name = String(tool || '').toLowerCase();
      let edited = [];
      let gateCmd = '';
      if (RECEIPT_EDIT_TOOLS.has(name)) {
        edited = editedPaths(args).filter(isCodeFile).map((p) => displayPath(p, cwd));
      } else if (RECEIPT_SHELL_TOOLS.has(name)) {
        const cmd = firstString(args, 'command', 'cmd', 'CommandLine');
        if (cmd.trim() && bashSucceeded(response) && runsVerification(cmd, blueprintGates(cwd))) {
          gateCmd = cmd.trim();
        }
      }
      const now = rfc3339(clock());
      const existing = receipts.get(sessionID);
      // Post-tool repo state is not a pre-execution baseline: only
      // ensureBaseline may capture one.
      const r = existing || emptyReceipt(sessionID);
      receipts.delete(sessionID); // keep insertion order as recency
      if (existing) {
        const observed = observeDirty(r, cwd);
        if (observed.length > 0) edited = mergePaths(edited, observed);
      }
      if (edited.length > 0) {
        r.modifiedCodeFiles = mergePaths(r.modifiedCodeFiles, edited);
        r.unverifiedCodeFiles = mergePaths(r.unverifiedCodeFiles, edited);
        r.verificationFresh = false;
      }
      if (gateCmd && edited.length === 0) {
        r.verificationFresh = true;
        r.unverifiedCodeFiles = [];
        r.lastGateCmd = gateCmd;
        r.lastGateAt = now;
      }
      r.updatedAt = now;
      receipts.set(sessionID, r);
      while (receipts.size > maxSessions) receipts.delete(receipts.keys().next().value);
      return cloneReceipt(r);
    },
    get(sessionID) {
      const r = receipts.get(sessionID);
      return r ? cloneReceipt(r) : undefined;
    },
    delete(sessionID) {
      receipts.delete(sessionID);
    },
    clear() {
      receipts.clear();
    },
  };
}

/** Normalizes a camelCase or Go-JSON (snake_case) receipt object. */
function normalizeReceipt(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const list = (v) => (Array.isArray(v) ? v.filter((p) => typeof p === 'string') : []);
  const dict = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : undefined);
  return {
    baselineCaptured: (raw.baselineCaptured ?? raw.baseline_captured) === true,
    baselineCwd: typeof (raw.baselineCwd ?? raw.baseline_cwd) === 'string' ? (raw.baselineCwd ?? raw.baseline_cwd) : '',
    baselineDirtyFiles: dict(raw.baselineDirtyFiles ?? raw.baseline_dirty_files),
    observedDirtyFiles: dict(raw.observedDirtyFiles ?? raw.observed_dirty_files),
    modifiedCodeFiles: list(raw.modifiedCodeFiles ?? raw.modified_code_files),
    unverifiedCodeFiles: list(raw.unverifiedCodeFiles ?? raw.unverified_code_files),
    verificationFresh: (raw.verificationFresh ?? raw.verification_fresh) === true,
  };
}

/** NUL-delimited `git status --porcelain=v1 -uall -z` code paths, like dirtyCodeFiles in main.go. */
export function dirtyCodeFiles(cwd) {
  return gitStatusCodePaths(cwd) || [];
}

/** Fallback prose check: a concrete passing runner receipt or an explicit gap. */
export function hasVerificationResultOrGap(text) {
  if (EXPLICIT_GAP_PATTERN.test(text)) return true;
  for (const rawClause of text.split(CLAUSE_BREAK_PATTERN)) {
    const clause = rawClause.trim();
    if (!clause || clause.includes('?') || HEDGE_OR_NEGATE_PATTERN.test(clause)) continue;
    if (RAN_RECEIPT_PATTERN.test(clause) || DIRECT_RECEIPT_PATTERN.test(clause)) return true;
  }
  return false;
}

function verdict(reason, mode) {
  return { decision: mode === 'ask' || mode === 'advisory' ? 'warn' : 'block', reason };
}

const ALLOW = Object.freeze({ decision: 'allow', reason: '' });

/**
 * Evaluates a turn-end completion claim, like handleStop in main.go.
 *
 * input: { sessionID, cwd, lastAssistantMessage, stopHookActive, dirtyCodeFiles? }
 * trackerOrReceipt: a tracker from createSessionReceiptTracker, a receipt
 *   object (camelCase or Go JSON), or undefined for fallback mode.
 * opts.mode: 'block' (default) returns decision 'block'; 'ask' and
 *   'advisory' return 'warn'. Allowed stops return decision 'allow'.
 */
export function evaluateStop(input = {}, trackerOrReceipt, opts = {}) {
  if (input.stopHookActive ?? input.stop_hook_active) return { ...ALLOW };
  const msg = String(input.lastAssistantMessage ?? input.last_assistant_message ?? '').trim();
  const sessionID = String(input.sessionID ?? input.session_id ?? '').trim();
  const mode = opts.mode || 'block';
  let receipt;
  if (trackerOrReceipt && typeof trackerOrReceipt.get === 'function') {
    receipt = sessionID ? normalizeReceipt(trackerOrReceipt.get(sessionID)) : undefined;
  } else {
    receipt = normalizeReceipt(trackerOrReceipt);
  }
  if (receipt) {
    if (!receipt.baselineCaptured) {
      receipt = undefined;
    } else {
      const current = dirtyCodeFingerprints(receipt.baselineCwd || input.cwd);
      if (current === null) {
        receipt = undefined;
      } else {
        const baseline = receipt.observedDirtyFiles || receipt.baselineDirtyFiles || {};
        const changed = diffDirty(baseline, current);
        if (changed.length > 0) {
          receipt.modifiedCodeFiles = mergePaths(receipt.modifiedCodeFiles, changed);
          receipt.unverifiedCodeFiles = mergePaths(receipt.unverifiedCodeFiles, changed);
          receipt.verificationFresh = false;
        }
      }
    }
  }
  if (receipt) {
    // The receipt is the source of truth: pre-existing dirty files do not
    // block, and prose claims cannot replace a real gate.
    if (receipt.modifiedCodeFiles.length === 0 || receipt.verificationFresh) return { ...ALLOW };
    if (!msg || !COMPLETION_CLAIM_PATTERN.test(msg) || EXPLICIT_GAP_PATTERN.test(msg)) return { ...ALLOW };
    const files = receipt.unverifiedCodeFiles.length > 0 ? receipt.unverifiedCodeFiles : receipt.modifiedCodeFiles;
    return verdict(
      `This session modified code files (${files.join(', ')}) after its last passing verification command. A claimed result in the final message does not count: run the relevant check (test, lint, build, or blueprint gate) so the hook records it, or state the NOT VERIFIED gap.`,
      mode,
    );
  }
  const dirty = Array.isArray(input.dirtyCodeFiles) ? input.dirtyCodeFiles : dirtyCodeFiles(input.cwd);
  if (dirty.length === 0) return { ...ALLOW };
  if (!msg || !COMPLETION_CLAIM_PATTERN.test(msg) || hasVerificationResultOrGap(msg)) return { ...ALLOW };
  return verdict(
    `Modified code files (${dirty.join(', ')}) lack a fresh verification command/result or explicit NOT VERIFIED gap in the final message. Run the relevant check or state what remains unverified.`,
    mode,
  );
}
