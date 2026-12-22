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
import { closeSync, fstatSync, lstatSync, openSync, readSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';

import { splitShellSegmentsDetailed } from './shell-guards.mjs';
import { baseName, nestedShellScript, stripLeadingEnvAndWrappers, tokenizeShell } from './shell-parse.mjs';

const MAX_RECEIPT_BYTES = 1 << 20;
const MAX_FINGERPRINT_BYTES = 16 << 20;
const MAX_SESSIONS = 512;
const RECEIPT_EDIT_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'patch', 'apply_patch']);
const RECEIPT_SHELL_TOOLS = new Set(['bash', 'shell', 'exec_command', 'run_command']);
const CODE_EXTENSIONS = new Set([
  '.go', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rs', '.sh', '.sql', '.java', '.kt', '.kts',
  '.css', '.scss', '.html', '.vue', '.svelte', '.cs', '.fs', '.vb', '.rb', '.ex', '.exs', '.groovy', '.scala',
  '.clj', '.swift', '.mts', '.cts',
]);

const EXIT_CODE_TEXT_PATTERN = /^(?:exit code|process exited with code|exit status)[:\s]+(-?\d+)\b/gim;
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
export const EXPLICIT_GAP_PATTERN = /\bnot verified(?:\.[ \t]+remaining)?(?::?(?:[ \t]*\r?\n)+[ \t]*[-*+][ \t]+|:[ \t]*)([^\r\n]*)/i;

function hasSpecificGap(text) {
  const plain = text.replace(/\*\*|__|`/g, '');
  const gap = EXPLICIT_GAP_PATTERN.exec(plain)?.[1].split(CLAUSE_BREAK_PATTERN, 1)[0].trim().replace(/[.!?,;]+$/, '').trim();
  return Boolean(gap && /\p{L}/u.test(gap)
    && !/^(?:none|n\/a|na|<[^>]+>|skipped|blocked|not run|(?:\d+ (?:passed|failed|skipped)[,\s]*)+)$/i.test(gap));
}
const HEDGE_OR_NEGATE_PATTERN =
  /\b(not|never|didn't|hasn't|haven't|won't|wouldn't|might|may|maybe|probably|hopefully|should|could|would|if|whether|without|unless)\b/i;
const RAN_RECEIPT_PATTERN = new RegExp(
  `(?:^|\\b(?:and|then)\\s+)(?:(?:i|we)\\s+)?(?:ran|executed|verified\\s+with)\\s+\`?(${RECEIPT_RUNNER}${RECEIPT_ARGS})${RECEIPT_RESULT}`,
  'i',
);
const DIRECT_RECEIPT_PATTERN = new RegExp(`^\`?(${RECEIPT_RUNNER}${RECEIPT_ARGS})${RECEIPT_RESULT}`, 'i');
const CLAUSE_BREAK_PATTERN = /[\n;]+|(?<![./])\.(?:\s+|$)/;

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

function physicalPath(path) {
  // Edits can name new files under a symlinked workspace. Resolve the
  // nearest existing parent even when the file does not exist yet.
  const tail = [];
  while (true) {
    try {
      return join(realpathSync(path), ...tail.reverse());
    } catch {
      if (dirname(path) === path) return join(path, ...tail.reverse());
      tail.push(basename(path));
      path = dirname(path);
    }
  }
}

function displayPath(p, cwd, root) {
  if (!root || (!cwd && !isAbsolute(p))) return posix.normalize(p.split('\\').join('/'));
  return relative(root, physicalPath(resolve(cwd, p))).split('\\').join('/') || '.';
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

function textSucceeded(text, explicit = false) {
  if (FAILURE_MARKER_PATTERN.test(text) || /^(?:fail|failed)\b|\bnot passed\b/im.test(text)) return false;
  if (/^\s*(?:command |process )?(?:interrupted|cancelled|canceled|timed out|aborted)[.!]?\s*$/im.test(text)) return false;
  for (const match of text.matchAll(EXIT_CODE_TEXT_PATTERN)) {
    if (match[1] !== '0') return false;
    explicit = true;
  }
  if (!explicit && /\b(interrupted|cancelled|canceled|timed out|aborted)\b/i.test(text)) return false;
  return explicit || (!/\b0 passed\b/i.test(text) && /(?:^\s*ok\b|\b(?:all good|passed|passing|succeeded|build successful|0 failed)\b)/im.test(text));
}

/**
 * Reports whether a shell tool result proves a zero exit. An explicit numeric
 * exit code (including OpenCode `metadata.exit`) must agree with the other
 * status fields. Without one, require a positive result in the output.
 */
export function bashSucceeded(resp) {
  if (typeof resp === 'string') return textSucceeded(resp);
  if (!resp || typeof resp !== 'object' || Array.isArray(resp)) return false;
  let explicit = false;
  for (const part of [resp, resp.metadata]) {
    if (!part || typeof part !== 'object') continue;
    for (const k of ['is_error', 'isError', 'interrupted', 'timed_out', 'timedOut', 'aborted', 'cancelled', 'canceled']) {
      if (part[k] === true) return false;
    }
    if (part.success === false || part.error || part.signal || part.backgroundTaskId || part.background_task_id || part.is_interrupt) return false;
    for (const k of ['exit', 'exit_code', 'exitCode', 'exit_status', 'returncode', 'returnCode', 'code', 'status']) {
      if (part[k] === undefined) continue;
      if (k === 'status' && /^(completed|success|ok)$/i.test(part[k])) continue;
      if (numericCode(part[k]) !== 0) return false;
      explicit = true;
    }
  }
  let text = '';
  for (const k of ['stdout', 'stderr', 'output', 'aggregated_output', 'formatted_output', 'content']) {
    if (typeof resp[k] === 'string') text += `${resp[k]}\n`;
  }
  return textSucceeded(text, explicit);
}

function readSmallFile(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink()) return undefined;
  if (!info.isFile() || info.size > MAX_RECEIPT_BYTES) return null;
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

function readBlueprint(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return {};
  let data;
  try {
    data = readSmallFile(join(cwd, 'blueprint.json'));
    if (data === null) return { verification_scopes: null };
    return data === undefined ? {} : JSON.parse(data) ?? {};
  } catch {
    return /"verification_scopes"\s*:/.test(data) ? { verification_scopes: null } : {};
  }
}

/** Each blueprint.json gate as a normalized space-joined command. */
export function blueprintGates(cwd) {
  return gateCommands(readBlueprint(gitRoot(cwd) || cwd));
}

function gateCommands(doc) {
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

function simpleCommand(value) {
  const words = typeof value === 'string' ? value.trim().split(/[ \t]+/) : value;
  if (!Array.isArray(words) || !words.length || !words.every((word) =>
    typeof word === 'string' && /^[\w./:@%+=,-]+$/.test(word))) return '';
  const tool = baseName(words[0]);
  if (words[0].includes('=') || ['eval', 'env', 'sudo', 'command', 'exec', 'timeout', 'nice', 'nohup', 'time', 'xargs', 'pwsh', 'powershell', 'cmd'].includes(tool)) return '';
  if (['bash', 'sh', 'dash', 'zsh', 'ksh', 'ash', 'csh', 'tcsh', 'fish'].includes(tool)
    && (!words[1] || /^[+-]/.test(words[1]))) return '';
  return words.join(' ');
}

function validDirectory(path) {
  return typeof path === 'string' && path.trim() === path && !/[\\:*?[\]{}\x00-\x1f]/.test(path)
    && path.split('/').every((part) => part && part !== '.' && part !== '..');
}

// undefined means defaults; an empty list means no file can be verified.
function scopedGates(doc, missing) {
  if (!Object.hasOwn(doc, 'verification_scopes')) return undefined;
  const scopes = doc.verification_scopes;
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes)
    || !doc.gates || typeof doc.gates !== 'object' || Array.isArray(doc.gates)) return [];
  const gates = [];
  for (const [name, dirs] of Object.entries(scopes)) {
    const command = simpleCommand(doc.gates[name]);
    if (!name.trim() || !Object.hasOwn(doc.gates, name) || !command || !Array.isArray(dirs) || !dirs.length
      || !dirs.every((dir) => dir === '.' || validDirectory(dir))) {
      missing.add(`invalid verification_scopes gate: ${name}`);
      return [];
    }
    gates.push({ name, dirs, command });
  }
  return gates;
}

function matchesScope(file, gate) {
  return !isAbsolute(file) && !file.startsWith('../')
    && gate.dirs.some((dir) => dir === '.' || file.startsWith(`${dir}/`));
}

function goPackages(tokens, plainSuite = false) {
  // A flag value or test binary argument that looks like a path is not a package.
  const paths = [];
  for (let i = 2; i < tokens.length; i++) {
    const arg = tokens[i];
    if (arg === '-args' || arg === '--' || arg === '2>&1') return plainSuite ? null : paths;
    if (plainSuite && arg.startsWith('-') && !/^-run(?:=|$)/.test(arg)) return null;
    if (['-run', '-timeout', '-count', '-tags'].includes(arg)) {
      if (++i === tokens.length) return null;
      continue;
    }
    if (/^-[\w.]+=/.test(arg) || ['-race', '-v', '-short', '-cover', '-json', '-failfast'].includes(arg)) continue;
    if (arg.startsWith('-')) return null;
    paths.push(arg);
  }
  return paths;
}

function isLocalTest({ tokens, dir, literal }) {
  if (!literal || dir === null || tokens[0] !== 'go' || tokens[1] !== 'test') return false;
  const paths = goPackages(tokens, true);
  return Boolean(paths && paths.every((path) => path === '.' || path === './...'
    || (path.startsWith('./') && validDirectory(path.slice(2).replace(/\/\.\.\.$/, '')))));
}

function coversFile(tokens, file, dir = '.') {
  if (dir === null) return false;
  if (baseName(tokens[0]) !== 'go' || !['test', 'vet'].includes(tokens[1])) return true;
  if (file.startsWith('../')) return false;
  if (dir !== '.') {
    if (!file.startsWith(`${dir}/`)) return false;
    file = file.slice(dir.length + 1);
  }
  const paths = goPackages(tokens);
  if (!paths) return false;
  if (!paths.length) return posix.dirname(file) === '.';
  return paths.some((path) => {
    if (path === './...') return true;
    if (path === '.') return posix.dirname(file) === '.';
    if (!path.startsWith('./')) return false;
    const recursive = path.endsWith('/...');
    const dir = path.slice(2, recursive ? -4 : undefined);
    return validDirectory(dir) && (recursive ? file.startsWith(`${dir}/`) : posix.dirname(file) === dir);
  });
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

function segmentOptions(opts, seg, args) {
  if (seg.subshell || seg.background) return opts;
  const next = applyShellSet(opts, args);
  if (seg.orRHS || seg.andRHS || seg.pipeline) {
    // A possibly skipped set cannot prove an option is on, but it might turn one off.
    next.errexit = next.errexit && opts.errexit;
    next.pipefail = next.pipefail && opts.pipefail;
  }
  return next;
}

function statusPropagates(rest, opts, inAndList) {
  let cur = { ...opts };
  let andList = inAndList;
  for (let k = 0; k < rest.length; k += 1) {
    const seg = rest[k];
    if (seg.background) return false;
    if (k > 0) {
      const tokens = stripLeadingEnvAndWrappers(tokenizeShell(seg.text));
      if (tokens.length > 0 && tokens[0] === 'set') cur = segmentOptions(cur, seg, tokens.slice(1));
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
        if (!cur.errexit || andList || seg.noErrexit) return false;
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
  return verificationCommands(command, gates, '.', '', depth).length > 0;
}

function verificationCommands(command, gates, dir, root, depth = 0) {
  if (depth > 4 || typeof command !== 'string') return [];
  const segs = splitShellSegmentsDetailed(command);
  let opts = { errexit: false, pipefail: false };
  let chain = opts;
  const checks = [];
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (i === 0 || !['&&', '|', '|&'].includes(segs[i - 1].sep)) chain = opts;
    const tokens = stripLeadingEnvAndWrappers(tokenizeShell(seg.text));
    if (tokens.length === 0) continue;
    if (tokens[0] === 'set') {
      opts = segmentOptions(opts, seg, tokens.slice(1));
      // Only a later stage in this && chain can rely on a guarded set.
      chain = segmentOptions(chain, { ...seg, andRHS: false }, tokens.slice(1));
      continue;
    }
    // A gate inside a ( ... ) subshell is not credited: the subshell can
    // reset errexit and mask the gate's failure.
    if (seg.background || seg.subshell) continue;
    if (seg.orRHS) {
      if (['cd', 'pushd', 'popd'].includes(tokens[0])) dir = null;
      continue;
    }
    if (['cd', 'pushd', 'popd'].includes(tokens[0])) {
      const literal = tokens[0] === 'cd' && tokens.length === 2 && tokens[1] !== '-' && /^[\w./-]+$/.test(tokens[1]);
      dir = literal && dir !== null && seg.sep === '&&'
        ? displayPath(tokens[1], root && resolve(root, dir), root) : null;
      if (dir === '..' || dir?.startsWith('../')) dir = null;
      continue;
    }
    if (!statusPropagates(segs.slice(i), chain, seg.andRHS)) continue;
    if (isVerificationCommand(tokens, gates)) {
      const literal = depth === 0 && simpleCommand(seg.text) === tokens.join(' ');
      checks.push({ tokens, dir, literal });
    } else {
      const inner = nestedShellScript(tokens);
      if (inner !== null) checks.push(...verificationCommands(inner, gates, dir, root, depth + 1));
    }
  }
  return checks;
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

function gitRoot(cwd) {
  if (!knownCwd(cwd)) return null;
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function dirtyCodeFingerprints(root) {
  const files = gitStatusCodePaths(root);
  if (files === null) return null;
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
    failures: new Map(),
    missingGates: [],
    passedByFile: new Map(),
    verificationFresh: false,
    lastGateCmd: '',
    lastGateAt: '',
    updatedAt: '',
  };
}

function newReceipt(sessionID, cwd) {
  const r = emptyReceipt(sessionID);
  const root = gitRoot(cwd);
  if (!root) return r;
  const fp = dirtyCodeFingerprints(root);
  if (fp !== null) {
    r.baselineCaptured = true;
    r.baselineCwd = root;
    r.baselineDirtyFiles = { ...fp };
    r.observedDirtyFiles = { ...fp };
  }
  return r;
}

function cloneReceipt(r) {
  const { passedByFile, failures, ...snapshot } = r;
  return {
    ...snapshot,
    failedCommands: [...failures.keys()].sort(),
    missingGates: [...r.missingGates],
    baselineDirtyFiles: { ...(r.baselineDirtyFiles || {}) },
    observedDirtyFiles: { ...(r.observedDirtyFiles || {}) },
    modifiedCodeFiles: [...r.modifiedCodeFiles],
    unverifiedCodeFiles: [...r.unverifiedCodeFiles],
  };
}

function commandKey(command, dir) {
  return dir === '.' ? command : `cd ${dir} && ${command}`;
}

function updateEvidence(r, doc, edited, cmd, response, now, dir = '.') {
  const missing = new Set();
  const scopes = scopedGates(doc, missing);
  const command = simpleCommand(cmd) || (scopes ? '' : cmd.trim());
  const key = commandKey(command, dir);
  const checks = scopes || !command ? [] : verificationCommands(cmd, gateCommands(doc), dir, r.baselineCwd);
  const recognized = scopes ? scopes.some((gate) => gate.command === key) : checks.length > 0;
  for (const [failed, info] of r.failures) {
    if ((info.strict && !scopes?.some((gate) => gate.command === failed))
      || (!info.strict && scopes?.length)) r.failures.delete(failed);
  }
  for (const file of edited) r.passedByFile.set(file, new Set());
  if (recognized && !bashSucceeded(response)) {
    // A compound failure may come from a different step than the test.
    const localTest = checks.length === 1 && isLocalTest(checks[0])
      && key === commandKey(checks[0].tokens.join(' '), checks[0].dir);
    r.failures.set(key, { strict: Boolean(scopes), localTest });
    for (const passed of r.passedByFile.values()) passed.delete(key);
  } else if (recognized && !edited.length) {
    r.failures.delete(key);
    for (const check of checks) {
      if (!check.literal || check.dir === null) continue;
      const passed = commandKey(check.tokens.join(' '), check.dir);
      r.failures.delete(passed);
      if (passed === 'go test ./...') {
        for (const [failed, info] of r.failures) {
          if (info.localTest) r.failures.delete(failed);
        }
      }
    }
    r.lastGateCmd = cmd.trim();
    r.lastGateAt = now;
    for (const [file, passed] of r.passedByFile) {
      if (scopes) {
        if (scopes.some((gate) => gate.command === key && matchesScope(file, gate))) passed.add(key);
      } else if (checks.some((check) => coversFile(check.tokens, file, check.dir))) {
        passed.add(key);
      }
    }
  }
  r.unverifiedCodeFiles = r.modifiedCodeFiles.filter((file) => {
    const passed = r.passedByFile.get(file);
    if (!scopes) return !passed.size;
    const required = scopes.filter((gate) => matchesScope(file, gate));
    if (!required.length) missing.add(`verification_scopes mapping for ${file}`);
    const pending = required.filter((gate) => !passed.has(gate.command));
    for (const gate of pending) missing.add(`${gate.name} (${gate.command})`);
    return !required.length || pending.length > 0;
  });
  r.missingGates = [...missing];
  r.verificationFresh = Boolean(r.lastGateCmd) && !r.unverifiedCodeFiles.length && !r.failures.size;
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
      const existing = receipts.get(sessionID);
      // Only ensureBaseline can observe the pre-execution repo state.
      const r = existing || emptyReceipt(sessionID);
      const root = r.baselineCwd || gitRoot(cwd) || cwd;
      let edited = [];
      let cmd = '';
      let dir = '.';
      if (RECEIPT_EDIT_TOOLS.has(name)) {
        edited = editedPaths(args).filter(isCodeFile).map((p) => displayPath(p, cwd, root))
          .filter((p) => !root || (!isAbsolute(p) && !p.startsWith('../')));
      } else if (RECEIPT_SHELL_TOOLS.has(name)) {
        const workdir = firstString(args, 'workdir', 'cwd');
        dir = displayPath(workdir || '.', cwd, root);
        if (dir !== '..' && !dir.startsWith('../') && !isAbsolute(dir) && (cwd || !r.baselineCwd)) {
          cmd = firstString(args, 'command', 'cmd', 'CommandLine');
        }
      }
      const now = rfc3339(clock());
      receipts.delete(sessionID); // keep insertion order as recency
      if (existing) {
        const observed = observeDirty(r, cwd);
        if (observed.length > 0) edited = mergePaths(edited, observed);
      }
      r.modifiedCodeFiles = mergePaths(r.modifiedCodeFiles, edited);
      updateEvidence(r, readBlueprint(root), edited, cmd, response, now, dir);
      r.updatedAt = now;
      receipts.set(sessionID, r);
      while (receipts.size > maxSessions) receipts.delete(receipts.keys().next().value);
      return cloneReceipt(r);
    },
    get(sessionID) {
      const r = receipts.get(sessionID);
      if (r?.baselineCwd) updateEvidence(r, readBlueprint(r.baselineCwd), [], '');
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
    failedCommands: list(raw.failedCommands ?? raw.failed_commands),
    missingGates: list(raw.missingGates ?? raw.missing_gates),
    verificationFresh: (raw.verificationFresh ?? raw.verification_fresh) === true,
  };
}

/** NUL-delimited `git status --porcelain=v1 -uall -z` code paths, like dirtyCodeFiles in main.go. */
export function dirtyCodeFiles(cwd) {
  return gitStatusCodePaths(cwd) || [];
}

/** Fallback prose check: a concrete passing runner receipt or an explicit gap. */
export function hasVerificationResultOrGap(text, files = [], dir = '.') {
  if (hasSpecificGap(text)) return true;
  for (const rawClause of text.split(CLAUSE_BREAK_PATTERN)) {
    const clause = rawClause.trim();
    if (!clause || clause.includes('?') || HEDGE_OR_NEGATE_PATTERN.test(clause)) continue;
    const match = RAN_RECEIPT_PATTERN.exec(clause) || DIRECT_RECEIPT_PATTERN.exec(clause);
    if (match) {
      // RECEIPT_ARGS also permits colons in paths, so the final separator
      // in "go test ./...: passed" may be in the command capture.
      const tokens = match[1].replace(/:$/, '').split(/\s+/);
      if (files.every((file) => coversFile(tokens, file, dir))) return true;
    }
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
    if (receipt.modifiedCodeFiles.length === 0 || (receipt.verificationFresh && !receipt.failedCommands.length)) return { ...ALLOW };
    if (!msg || !COMPLETION_CLAIM_PATTERN.test(msg) || hasSpecificGap(msg)) return { ...ALLOW };
    const files = receipt.unverifiedCodeFiles.length > 0 ? receipt.unverifiedCodeFiles : receipt.modifiedCodeFiles;
    const details = [`This session modified code files (${files.join(', ')}) after its last passing verification command or lacks a current pass.`];
    if (receipt.missingGates.length) details.push(`Missing: ${receipt.missingGates.join(', ')}.`);
    if (receipt.failedCommands.length) details.push(`Failed or inconclusive: ${receipt.failedCommands.join(', ')}.`);
    details.push('Run the relevant checks so the hook records them, or state NOT VERIFIED: <specific gap>.');
    return verdict(details.join(' '), mode);
  }
  const dirty = Array.isArray(input.dirtyCodeFiles) ? input.dirtyCodeFiles : dirtyCodeFiles(input.cwd);
  if (dirty.length === 0) return { ...ALLOW };
  if (!msg || !COMPLETION_CLAIM_PATTERN.test(msg) || hasSpecificGap(msg)) return { ...ALLOW };
  const root = gitRoot(input.cwd) || knownCwd(input.cwd);
  if (Object.hasOwn(readBlueprint(root), 'verification_scopes')) {
    return verdict(`Modified code files (${dirty.join(', ')}) require recorded verification_scopes gates or a specific NOT VERIFIED gap.`, mode);
  }
  if (hasVerificationResultOrGap(msg, dirty, displayPath('.', input.cwd, root))) return { ...ALLOW };
  return verdict(
    `Modified code files (${dirty.join(', ')}) lack a fresh verification command/result or explicit NOT VERIFIED gap in the final message. Run the relevant check or state what remains unverified.`,
    mode,
  );
}
