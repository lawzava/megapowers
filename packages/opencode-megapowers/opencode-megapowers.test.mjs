import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createOpenCodeMegapowersPlugin,
  createRunawayGuard,
  discoverSkillCatalog,
} from './src/index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');

function mockCtx({ directory = '', options = { mode: 'ask' }, useInstructions = true } = {}) {
  const hookMap = new Map();
  const prompts = [];
  const instructions = [];
  const registeredSkillDirs = [];

  const register = (domain, name, fn) => {
    const key = `${domain}.${name}`;
    if (!hookMap.has(key)) hookMap.set(key, []);
    hookMap.get(key).push(fn);
    return {
      dispose() {
        const list = hookMap.get(key) || [];
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
    };
  };

  const emit = async (key, event) => {
    for (const fn of hookMap.get(key) || []) {
      await fn(event);
    }
  };

  const session = {
    hook: (name, fn) => register('session', name, fn),
    prompt: async (p) => prompts.push(p),
  };
  if (useInstructions) {
    session.instructions = {
      entry: {
        put: async (entry) => instructions.push(entry),
      },
    };
  }

  const ctx = {
    directory,
    options,
    permission: { hook: (name, fn) => register('permission', name, fn) },
    tool: { hook: (name, fn) => register('tool', name, fn) },
    session,
    skills: {
      registerDir: async (dir) => registeredSkillDirs.push(dir),
    },
  };
  return { ctx, emit, prompts, instructions, registeredSkillDirs, hookMap };
}

test('package.json stays synced with brand.json and src/enforce matches extras/enforcement/opencode byte-for-byte', () => {
  const brand = JSON.parse(readFileSync(join(REPO_ROOT, 'extras', 'brand.json'), 'utf8'));
  const pluginManifest = JSON.parse(readFileSync(join(REPO_ROOT, 'plugins', 'megapowers', '.claude-plugin', 'plugin.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'));
  assert.equal(pkg.name, brand.opencode_package);
  assert.equal(pkg.version, pluginManifest.version);

  for (const file of ['brand.mjs', 'shell-parse.mjs', 'shell-guards.mjs', 'session-receipt.mjs', 'megapowers-enforce.mjs', 'v1.mjs']) {
    const a = readFileSync(join(HERE, 'src', 'enforce', file));
    const b = readFileSync(join(REPO_ROOT, 'extras', 'enforcement', 'opencode', file));
    assert.deepEqual(a, b, `src/enforce/${file} drifted from extras/enforcement/opencode/${file}`);
  }
});

test('F6: runaway guard handles identical loops, failure streaks across output/result/response, and allows recovery without deadlock', () => {
  const guard = createRunawayGuard({ maxIdenticalCalls: 3, maxConsecutiveFailures: 2 });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(guard.beforeTool({ sessionID: 's1', tool: 'bash', input: { command: 'ls' } }).blocked, false);
  }
  const loopHit = guard.beforeTool({ sessionID: 's1', tool: 'bash', input: { command: 'ls' } });
  assert.equal(loopHit.blocked, true);
  assert.equal(loopHit.kind, 'identical-loop');

  // Different call resets identical streak; null output must NOT mask failing result/response (F6).
  assert.equal(guard.beforeTool({ sessionID: 's1', tool: 'read', input: { path: 'a.go' } }).blocked, false);
  guard.afterTool({ sessionID: 's1', output: null, result: { exitCode: 1 } });
  guard.afterTool({ sessionID: 's1', output: null, result: null, response: { isError: true } });
  const failHit = guard.beforeTool({ sessionID: 's1', tool: 'read', input: { path: 'b.go' } });
  assert.equal(failHit.blocked, true);
  assert.equal(failHit.kind, 'failure-streak');

  // Denied call has no execute.after; next recovery call with a different tool must NOT be deadlocked.
  assert.equal(guard.beforeTool({ sessionID: 's1', tool: 'grep', input: { pattern: 'err' } }).blocked, false);
});

test('discoverSkillCatalog finds repo and XDG skill catalogs without hardcoded paths', (t) => {
  const home = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'mp-oc-skills-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const customDir = join(home, '.config', 'megapowers', 'skills');
  mkdirSync(join(customDir, 'verify-and-finish'), { recursive: true });
  writeFileSync(join(customDir, 'verify-and-finish', 'SKILL.md'), '# Verify\n');

  const found = discoverSkillCatalog({ home, workspaceDir: REPO_ROOT });
  assert.ok(found.some((c) => c.dir === join(REPO_ROOT, 'plugins', 'megapowers', 'skills') && c.skills.includes('verify-and-finish')));
  assert.ok(found.some((c) => c.dir === customDir && c.skills.includes('verify-and-finish')));
});

test('F5: host ctx.options control mode, enablement, and wrapper options without base unknown-option rejection', async () => {
  // 1. Host enables advisory mode and passes wrapper option maxIdenticalCalls.
  const plugin = createOpenCodeMegapowersPlugin();
  const { ctx, emit, instructions } = mockCtx({
    directory: REPO_ROOT,
    options: { mode: 'advisory', maxIdenticalCalls: 1, autoRegisterSkills: false },
  });
  const dispose = await plugin.setup(ctx);
  await emit('tool.execute.before', { id: 'a1', sessionID: 's_opt', tool: 'bash', input: { command: 'pwd' } });
  await emit('tool.execute.before', { id: 'a2', sessionID: 's_opt', tool: 'bash', input: { command: 'pwd' } });
  const permEv = { action: 'bash', sessionID: 's_opt', source: { type: 'tool', id: 'a2' }, effect: 'allow' };
  await emit('permission.evaluate', permEv);
  // Advisory mode must NOT turn into ask/deny, and must publish advisory instruction.
  assert.equal(permEv.effect, 'allow');
  assert.equal(instructions.length, 1);
  assert.match(instructions[0].value, /consecutive identical/);
  await dispose();

  // 2. Host enabled: false disables ALL wrapper hooks too.
  const disabledPlugin = createOpenCodeMegapowersPlugin();
  const disabledMock = mockCtx({ directory: REPO_ROOT, options: { enabled: false } });
  const disposeDisabled = await disabledPlugin.setup(disabledMock.ctx);
  assert.equal(disabledMock.hookMap.size, 0);
  assert.equal(disabledMock.registeredSkillDirs.length, 0);
  await disposeDisabled();

  // 3. Unknown option still fails fast.
  const badPlugin = createOpenCodeMegapowersPlugin();
  await assert.rejects(() => badPlugin.setup(mockCtx({ options: { bogusOption: true } }).ctx), /unknown option/);
});

test('packaged adapter advises at idle after a failed rerun, even in block mode', async (t) => {
  const directory = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'mp-oc-idle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  execFileSync('git', ['-C', directory, 'init', '-q']);
  const { ctx, emit, instructions, prompts } = mockCtx({ directory, options: { mode: 'block', autoRegisterSkills: false } });
  const plugin = createOpenCodeMegapowersPlugin();
  t.after(await plugin.setup(ctx));
  const sessionID = 'idle';
  const idle = { sessionID, lastAssistantMessage: 'Done.', effect: 'allow' };
  const call = async (id, tool, input, exit) => {
    await emit('tool.execute.before', { id, tool, sessionID, input });
    await emit('tool.execute.after', { id, tool, sessionID, output: { metadata: { exit } } });
  };
  await call('edit', 'edit', { filePath: 'a/a.go', new_string: 'package a' }, 0);
  await call('pass', 'bash', { command: 'go test ./a' }, 0);
  await emit('session.idle', idle);
  assert.equal(instructions.length, 0);
  await call('fail', 'bash', { command: 'go test ./a' }, 1);
  await call('other', 'bash', { command: 'npm test' }, 0);
  await emit('session.idle', idle);
  assert.equal(instructions.length, 1);
  assert.match(instructions[0].value, /go test \.\/a/);
  assert.equal(idle.effect, 'allow');
  assert.equal(prompts.length, 0);
  await call('recover', 'bash', { command: 'go test ./a' }, 0);
  await emit('session.idle', idle);
  assert.equal(instructions.length, 1);
});

test('F7: standalone plugin integrates enforcement, runaway guard, skill registration, and advisory turn-end check without fabricating Done', async (t) => {
  const repo = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'mp-oc-repo-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env: gitEnv, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'app.go'), 'package app\n');
  git('add', 'app.go');
  git('commit', '-q', '-m', 'init');

  const plugin = createOpenCodeMegapowersPlugin(
    { mode: 'block', maxIdenticalCalls: 2 },
    { home: repo },
  );
  const { ctx, emit, instructions, registeredSkillDirs } = mockCtx({ directory: REPO_ROOT, options: { mode: 'block' } });
  const dispose = await plugin.setup(ctx);

  assert.ok(registeredSkillDirs.includes(join(REPO_ROOT, 'plugins', 'megapowers', 'skills')));

  // Runaway guard escalates on 3rd identical call.
  for (let i = 1; i <= 3; i += 1) {
    await emit('tool.execute.before', { id: `c${i}`, sessionID: 'ses_1', cwd: repo, tool: 'bash', input: { command: 'git status' } });
    const permEv = { action: 'bash', sessionID: 'ses_1', source: { type: 'tool', id: `c${i}` }, effect: 'allow' };
    await emit('permission.evaluate', permEv);
    if (i <= 2) assert.equal(permEv.effect, 'allow');
    else assert.equal(permEv.effect, 'deny');
    await emit('tool.execute.after', { id: `c${i}`, sessionID: 'ses_1', cwd: repo, tool: 'bash', output: { metadata: { exit: 0 } } });
  }

  // Edit code file without running tests.
  await emit('tool.execute.before', { id: 'e1', sessionID: 'ses_2', cwd: repo, tool: 'edit', input: { file_path: join(repo, 'app.go'), new_string: 'package app\nfunc X(){}\n' } });
  writeFileSync(join(repo, 'app.go'), 'package app\nfunc X(){}\n');
  await emit('tool.execute.after', { id: 'e1', sessionID: 'ses_2', cwd: repo, tool: 'edit', output: { metadata: { exit: 0 } } });

  // Idle without assistant message text must NOT fabricate "Done." and warn.
  await emit('session.idle', { sessionID: 'ses_2', cwd: repo });
  assert.equal(instructions.length, 0);

  // Idle with explicit completion claim publishes advisory via session.instructions.entry.put.
  await emit('session.idle', { sessionID: 'ses_2', cwd: repo, lastAssistantMessage: 'Done.' });
  assert.equal(instructions.length, 1);
  assert.match(instructions[0].value, /app\.go/);

  await dispose();

  // F7: Absence of session.instructions.entry.put logs the advisory via console.error and never injects a session.prompt.
  const noInstrPlugin = createOpenCodeMegapowersPlugin({ mode: 'advisory', maxIdenticalCalls: 1, autoRegisterSkills: false });
  const noInstrMock = mockCtx({ directory: REPO_ROOT, options: { mode: 'advisory', maxIdenticalCalls: 1, autoRegisterSkills: false }, useInstructions: false });
  const disposeNoInstr = await noInstrPlugin.setup(noInstrMock.ctx);
  const logged = [];
  const origErr = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await noInstrMock.emit('tool.execute.before', { id: 'x1', sessionID: 's_no', tool: 'bash', input: { command: 'pwd' } });
    await noInstrMock.emit('tool.execute.before', { id: 'x2', sessionID: 's_no', tool: 'bash', input: { command: 'pwd' } });
    await noInstrMock.emit('permission.evaluate', { action: 'bash', sessionID: 's_no', source: { type: 'tool', id: 'x2' }, effect: 'allow' });
  } finally {
    console.error = origErr;
  }
  assert.equal(noInstrMock.prompts.length, 0);
  assert.ok(logged.some((line) => /advisory:.*consecutive identical/.test(line)), `expected console.error advisory, got ${JSON.stringify(logged)}`);
  await disposeNoInstr();
});
