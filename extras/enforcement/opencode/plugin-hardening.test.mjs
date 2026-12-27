import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BRAND_NAME, PLUGIN_ID, createMegapowersEnforcePlugin, createMegapowersEnforceV2Plugin } from './megapowers-enforce.mjs';
import { createSessionReceiptTracker } from './session-receipt.mjs';

function mockCtx(options = {}) {
  const hooks = new Map();
  const instructions = [];
  const register = (domain) => async (name, cb) => {
    hooks.set(`${domain}.${name}`, cb);
    return { dispose: async () => hooks.delete(`${domain}.${name}`) };
  };
  return {
    hooks,
    instructions,
    ctx: {
      options,
      permission: { hook: register('permission') },
      tool: { hook: register('tool') },
      session: {
        hook: register('session'),
        instructions: { entry: { put: async (e) => instructions.push(e) } },
      },
    },
  };
}

function quietConsole(t) {
  const errors = [];
  const orig = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => {
    console.error = orig;
  });
  return errors;
}

const editEvent = (extra) => ({
  action: 'edit',
  effect: 'allow',
  sessionID: 'ses_e',
  source: { type: 'tool', id: 'call_missing', messageID: 'msg_missing' },
  resources: ['a.go'],
  ...extra,
});

test('BRAND_NAME drives the plugin id', () => {
  assert.equal(BRAND_NAME, 'megapowers');
  assert.equal(PLUGIN_ID, `${BRAND_NAME}.enforce`);
});

test('edit cache miss classifies inline payloads instead of asking', async () => {
  const { ctx, hooks } = mockCtx();
  const dispose = await createMegapowersEnforceV2Plugin().setup(ctx);
  const evaluate = hooks.get('permission.evaluate');

  for (const extra of [
    { args: { filePath: 'a.go', newString: 'return nil' } },
    { input: { filePath: 'a.go', content: 'package a\n' } },
    { toolArgs: { filePath: 'a.go', edits: [{ newString: 'x := 1' }] } },
    { metadata: { args: { filePath: 'a.go', patchText: '*** Begin Patch\n*** Update File: a.go\n@@\n-x\n+y\n*** End Patch' } } },
  ]) {
    const ev = editEvent(extra);
    await evaluate(ev);
    assert.equal(ev.effect, 'allow', JSON.stringify(extra));
  }

  for (const extra of [
    { args: { filePath: 'a_test.go', newString: 't.Skip("later")' } },
    { metadata: { args: { filePath: 'a.js', newString: '// eslint-disable-next-line' } } },
  ]) {
    const ev = editEvent(extra);
    await evaluate(ev);
    assert.equal(ev.effect, 'ask', JSON.stringify(extra));
    assert.match(ev.message, /bar-guard/);
  }

  // No inspectable payload on a tool-sourced event still asks.
  const bare = editEvent({});
  await evaluate(bare);
  assert.equal(bare.effect, 'ask');
  assert.match(bare.message, /unavailable/);

  // Non-tool sources without payload are left alone (no popup storm).
  const nonTool = editEvent({ source: { type: 'session' } });
  await evaluate(nonTool);
  assert.equal(nonTool.effect, 'allow');
  await dispose();
});

test('F6: empty inline edit candidate does not suppress sibling payload or pass unclassified edits', async () => {
  for (const [mode, expectedEffect] of [
    ['ask', 'ask'],
    ['block', 'deny'],
  ]) {
    const { ctx, hooks } = mockCtx({ mode });
    const dispose = await createMegapowersEnforceV2Plugin().setup(ctx);
    const evaluate = hooks.get('permission.evaluate');

    // Empty args.edits must not short-circuit and hide a bar-lowering sibling in input.
    const shadowed = editEvent({
      args: { edits: [] },
      input: { new_string: 'it.skip("later", () => {})' },
    });
    await evaluate(shadowed);
    assert.equal(shadowed.effect, expectedEffect, `shadowed in ${mode}`);
    assert.match(shadowed.message, /bar-guard/);

    // Empty edits alone has zero extractable units: must NOT return a clean verdict.
    const emptyOnly = editEvent({ args: { edits: [] } });
    await evaluate(emptyOnly);
    assert.equal(emptyOnly.effect, expectedEffect, `emptyOnly in ${mode}`);
    assert.match(emptyOnly.message, /unavailable/i);

    // Conflicting edit payloads across sibling containers must not pass cleanly.
    const conflicting = editEvent({
      args: { filePath: 'a.go', newString: 'x := 1' },
      input: { filePath: 'a.go', newString: 'y := 2' },
    });
    await evaluate(conflicting);
    assert.equal(conflicting.effect, expectedEffect, `conflicting in ${mode}`);
    assert.match(conflicting.message, /conflicting/i);

    await dispose();
  }
});

test('permission.evaluate errors fail closed in block, ask in ask, advise in advisory', async (t) => {
  const errors = quietConsole(t);
  const throwingAction = { toString() { throw new Error('boom'); } };
  for (const [mode, effect] of [['block', 'deny'], ['ask', 'ask'], ['advisory', 'allow']]) {
    const { ctx, hooks, instructions } = mockCtx({ mode });
    const dispose = await createMegapowersEnforceV2Plugin().setup(ctx);
    const ev = { action: throwingAction, effect: 'allow', sessionID: 'ses_err' };
    await hooks.get('permission.evaluate')(ev);
    assert.equal(ev.effect, effect, mode);
    if (mode === 'advisory') {
      assert.equal(instructions.length, 1);
      assert.match(instructions[0].value, /boom/);
    } else {
      assert.match(ev.message, /boom/);
    }
    await dispose();
  }
  assert.ok(errors.some((e) => /permission\.evaluate error/.test(e) && /boom/.test(e)));
});

test('execute.before errors leave a marker so permission.evaluate does not treat the call as clean', async (t) => {
  const errors = quietConsole(t);
  for (const [mode, effect] of [['ask', 'ask'], ['block', 'deny']]) {
    const { ctx, hooks } = mockCtx({ mode });
    const dispose = await createMegapowersEnforceV2Plugin().setup(ctx);
    const before = { id: 'call_bad', tool: 'bash', sessionID: 'ses_x', messageID: 'msg_x' };
    Object.defineProperty(before, 'input', { get() { throw new Error('input exploded'); } });
    await hooks.get('tool.execute.before')(before);
    const ev = {
      action: 'bash',
      effect: 'allow',
      sessionID: 'ses_x',
      source: { type: 'tool', id: 'call_bad', messageID: 'msg_x' },
      resources: ['ls'],
    };
    await hooks.get('permission.evaluate')(ev);
    assert.equal(ev.effect, effect, mode);
    assert.match(ev.message, /classification failed/);
    await dispose();
  }
  assert.ok(errors.some((e) => /execute\.before error/.test(e) && /input exploded/.test(e)));
});

test('session guards apply in V2 even with allowExternal', async () => {
  const { ctx, hooks } = mockCtx({ allowExternal: true });
  const dispose = await createMegapowersEnforceV2Plugin().setup(ctx);
  for (const [id, command, effect] of [
    ['c1', 'git commit --no-verify -m x', 'ask'],
    ['c2', 'sleep 30', 'deny'],
    ['c3', 'git push origin main', 'allow'],
  ]) {
    await hooks.get('tool.execute.before')({ id, tool: 'bash', sessionID: 's', messageID: 'm', input: { command } });
    const ev = { action: 'bash', effect: 'allow', sessionID: 's', source: { type: 'tool', id, messageID: 'm' }, resources: [command] };
    await hooks.get('permission.evaluate')(ev);
    assert.equal(ev.effect, effect, command);
  }
  await dispose();
});

test('foreground sleep never prompts: it denies with advice, and background or short waits pass', async () => {
  for (const [mode, input, effect] of [
    ['ask', { command: 'sleep 60' }, 'deny'],
    ['block', { command: 'sleep 60' }, 'deny'],
    ['advisory', { command: 'sleep 60' }, 'allow'],
    ['ask', { command: 'sleep 60', background: true }, 'allow'],
    ['ask', { command: 'sleep 60', background: 'true' }, 'deny'],
    ['ask', { command: 'sleep 5; echo ok' }, 'allow'],
    // A background or short wait must not hide an effect that needs approval.
    ['ask', { command: 'sleep 60; git push --force origin main', background: true }, 'ask'],
    ['ask', { command: 'sleep 2; git push --force origin main' }, 'ask'],
    ['ask', { command: 'sleep 2; (git push --force origin main)' }, 'ask'],
    ['ask', { command: 'sleep 60; git commit --no-verify -m x', background: true }, 'ask'],
  ]) {
    const { ctx, hooks, instructions } = mockCtx({ mode });
    const dispose = await createMegapowersEnforceV2Plugin().setup(ctx);
    const label = JSON.stringify([mode, input]);
    await hooks.get('tool.execute.before')({ id: 'c', tool: 'shell', sessionID: 's', messageID: 'm', input });
    const ev = { action: 'shell', effect: 'allow', sessionID: 's', source: { type: 'tool', id: 'c', messageID: 'm' }, resources: [input.command] };
    await hooks.get('permission.evaluate')(ev);
    assert.equal(ev.effect, effect, label);
    if (effect === 'deny') assert.match(ev.message, /foreground sleep/, label);
    if (mode === 'advisory') assert.match(instructions[0].value, /foreground sleep/);
    await dispose();
  }
});

test('a denied sleep stays denied past the cache TTL until its call finishes', async () => {
  let now = 0;
  const { ctx, hooks } = mockCtx();
  const dispose = await createMegapowersEnforceV2Plugin({}, { cacheTtlMs: 1000, clock: () => now }).setup(ctx);
  const call = { id: 'c', tool: 'shell', sessionID: 's', messageID: 'm', input: { command: 'sleep 60' } };
  const evaluate = async (messageID = 'm') => {
    const ev = { action: 'shell', effect: 'allow', sessionID: 's', source: { type: 'tool', id: 'c', messageID }, resources: ['sleep 60'] };
    await hooks.get('permission.evaluate')(ev);
    return ev.effect;
  };
  await hooks.get('tool.execute.before')(call);
  now = 5000;
  assert.equal(await evaluate('other'), 'allow', 'another message must not reuse the verdict');
  assert.equal(await evaluate(), 'deny');
  await hooks.get('tool.execute.after')(call);
  assert.equal(await evaluate(), 'allow', 'verdict is forgotten once the call finishes');
  await dispose();
});

test('shell cache miss skips the sleep guard because loop and background context is lost', async () => {
  const { ctx, hooks } = mockCtx();
  const dispose = await createMegapowersEnforceV2Plugin().setup(ctx);
  for (const [resources, effect] of [
    [['test -f ready', 'sleep 10'], 'allow'],
    [['sleep 60'], 'allow'],
    [['sleep 60', 'git push --force origin main'], 'ask'],
    [['sleep 60', 'git commit --no-verify -m x'], 'ask'],
  ]) {
    const ev = { action: 'shell', effect: 'allow', sessionID: 's', source: { type: 'tool', id: 'gone', messageID: 'm' }, resources };
    await hooks.get('permission.evaluate')(ev);
    assert.equal(ev.effect, effect, JSON.stringify(resources));
  }
  await dispose();
});

test('V2 tool.execute.after records session receipts and plugin evaluateStop reads them', async () => {
  const tracker = createSessionReceiptTracker();
  const plugin = createMegapowersEnforceV2Plugin({}, { receiptTracker: tracker });
  assert.equal(plugin.receipts, tracker);
  const { ctx, hooks } = mockCtx();
  const dispose = await plugin.setup(ctx);
  const before = hooks.get('tool.execute.before');
  const after = hooks.get('tool.execute.after');

  // Args captured in before are reused when after omits them.
  await before({ id: 'e1', tool: 'edit', sessionID: 'ses_r', messageID: 'm1', input: { filePath: 'app.go', newString: 'ok()' } });
  await after({ id: 'e1', tool: 'edit', sessionID: 'ses_r', messageID: 'm1' });
  assert.deepEqual(tracker.get('ses_r').modifiedCodeFiles, ['app.go']);
  assert.equal(plugin.evaluateStop({ sessionID: 'ses_r', lastAssistantMessage: 'Done.' }).decision, 'warn');
  assert.equal(plugin.evaluateStop({ sessionID: 'ses_r', lastAssistantMessage: 'Done.' }, { mode: 'block' }).decision, 'block');

  // Failing shell result keeps the receipt stale; passing result with OpenCode metadata marks it fresh.
  await after({ id: 's1', tool: 'bash', sessionID: 'ses_r', messageID: 'm2', input: { command: 'go test ./...' }, output: { output: 'FAIL', metadata: { exit: 1 } } });
  assert.equal(tracker.get('ses_r').verificationFresh, false);
  await after({ id: 's2', tool: 'bash', sessionID: 'ses_r', messageID: 'm3', input: { command: 'go test ./...' }, output: { output: 'ok', metadata: { exit: 0 } } });
  assert.equal(tracker.get('ses_r').verificationFresh, true);
  assert.equal(plugin.evaluateStop({ sessionID: 'ses_r', lastAssistantMessage: 'Done.' }).decision, 'allow');
  await dispose();
});

test('V1 plugin tracks receipts across before/after and blocks session guards', async () => {
  const tracker = createSessionReceiptTracker();
  const plugin = createMegapowersEnforcePlugin({ receiptTracker: tracker });
  await assert.rejects(
    () => plugin['tool.execute.before']({ tool: 'bash' }, { args: { command: 'HUSKY=0 git commit -m x' } }),
    /hook or signing bypass/,
  );
  await plugin['tool.execute.before']({ tool: 'edit', sessionID: 'v1s', callID: 'c1' }, { args: { filePath: 'x.py', newString: 'print(1)' } });
  await plugin['tool.execute.after']({ tool: 'edit', sessionID: 'v1s', callID: 'c1' }, { title: '', output: '', metadata: {} });
  assert.deepEqual(tracker.get('v1s').modifiedCodeFiles, ['x.py']);
  await plugin['tool.execute.before']({ tool: 'bash', sessionID: 'v1s', callID: 'c2' }, { args: { command: 'pytest -q' } });
  await plugin['tool.execute.after']({ tool: 'bash', sessionID: 'v1s', callID: 'c2' }, { title: '', output: '3 passed', metadata: { exit: 0 } });
  assert.equal(tracker.get('v1s').verificationFresh, true);
});

function newTempGitRepo(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'mp-v2-f2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { env, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'main.go'), 'package main\n');
  git('add', 'main.go');
  git('commit', '-q', '-m', 'init');
  return dir;
}

test('F2: V2 tool.execute.before captures baseline before first bash call writes code', async (t) => {
  const repo = newTempGitRepo(t);
  const tracker = createSessionReceiptTracker();
  const plugin = createMegapowersEnforceV2Plugin({}, { receiptTracker: tracker });
  const { ctx, hooks } = mockCtx();
  ctx.directory = repo;
  const dispose = await plugin.setup(ctx);
  const before = hooks.get('tool.execute.before');
  const after = hooks.get('tool.execute.after');

  const cmd = "echo 'package main' > foo.go && go test ./...";
  await before({ id: 'b1', tool: 'bash', sessionID: 'ses_f2', messageID: 'm1', input: { command: cmd } });
  // Simulate the bash tool creating foo.go during execution.
  writeFileSync(join(repo, 'foo.go'), 'package main\nfunc Foo() {}\n');
  await after({ id: 'b1', tool: 'bash', sessionID: 'ses_f2', messageID: 'm1', output: { output: 'ok', metadata: { exit: 0 } } });

  const r = tracker.get('ses_f2');
  assert.equal(r.baselineCaptured, true);
  assert.equal(r.baselineDirtyFiles['foo.go'], undefined);
  assert.equal(r.verificationFresh, false);
  assert.deepEqual(r.modifiedCodeFiles, ['foo.go']);
  const stopRes = plugin.evaluateStop({ sessionID: 'ses_f2', cwd: repo, lastAssistantMessage: 'Done.' }, { mode: 'block' });
  assert.equal(stopRes.decision, 'block');
  assert.match(stopRes.reason, /foo\.go/);
  await dispose();
});

test('F6: multi-edit with partial malformed item is never treated as clean', async () => {
  for (const [mode, expectedEffect] of [['ask', 'ask'], ['block', 'deny']]) {
    const { ctx, hooks } = mockCtx({ mode });
    const dispose = await createMegapowersEnforceV2Plugin().setup(ctx);
    const ev = editEvent({
      args: {
        file_path: 'a.js',
        edits: [{ new_string: 'const a = 1;' }, { broken: true }],
      },
    });
    await hooks.get('permission.evaluate')(ev);
    assert.equal(ev.effect, expectedEffect, `inline malformed edit in ${mode} mode`);
    assert.match(ev.message, /malformed|incomplete/i);

    // Also test non-object item in edits[] via cached tool.execute.before path.
    await hooks.get('tool.execute.before')({
      id: 'call_malformed',
      tool: 'multiedit',
      sessionID: 'ses_m',
      messageID: 'msg_m',
      input: {
        file_path: 'a.js',
        edits: [{ new_string: 'const a = 1;' }, null],
      },
    });
    const cachedEv = {
      action: 'multiedit',
      effect: 'allow',
      sessionID: 'ses_m',
      source: { type: 'tool', id: 'call_malformed', messageID: 'msg_m' },
    };
    await hooks.get('permission.evaluate')(cachedEv);
    assert.equal(cachedEv.effect, expectedEffect, `cached malformed edit in ${mode} mode`);
    await dispose();
  }
});

test('F6: conflicting target paths across sibling containers are detected as conflict', async () => {
  for (const [mode, expectedEffect] of [['ask', 'ask'], ['block', 'deny']]) {
    const { ctx, hooks } = mockCtx({ mode });
    const dispose = await createMegapowersEnforceV2Plugin().setup(ctx);
    // Direct file_path conflict across sibling containers with identical hunk.
    const ev = editEvent({
      args: { file_path: 'a.js', new_string: 'const a = 1;' },
      input: { file_path: 'b.js', new_string: 'const a = 1;' },
    });
    await hooks.get('permission.evaluate')(ev);
    assert.equal(ev.effect, expectedEffect, `direct target path conflict in ${mode} mode`);
    assert.match(ev.message, /conflicting/i);

    // Patch file header conflict across sibling containers with identical hunk lines.
    const patchEv = editEvent({
      args: { patchText: '--- a/a.js\n+++ b/a.js\n@@ -1,1 +1,1 @@\n-old\n+const a = 1;\n' },
      input: { patchText: '--- a/b.js\n+++ b/b.js\n@@ -1,1 +1,1 @@\n-old\n+const a = 1;\n' },
    });
    await hooks.get('permission.evaluate')(patchEv);
    assert.equal(patchEv.effect, expectedEffect, `patch header conflict in ${mode} mode`);
    assert.match(patchEv.message, /conflicting/i);

    // Normalized equivalent paths (./a.js vs a.js) with identical hunk stay clean.
    const cleanEv = editEvent({
      args: { file_path: './a.js', new_string: 'const a = 1;' },
      input: { filePath: 'a.js', new_string: 'const a = 1;' },
    });
    await hooks.get('permission.evaluate')(cleanEv);
    assert.equal(cleanEv.effect, 'allow', `equivalent normalized path in ${mode} mode`);

    // F6: On POSIX, dir\file.js and dir/file.js are distinct paths and must conflict.
    if (process.platform !== 'win32') {
      const backslashEv = editEvent({
        args: { file_path: 'dir\\file.js', new_string: 'const a = 1;' },
        input: { file_path: 'dir/file.js', new_string: 'const a = 1;' },
      });
      await hooks.get('permission.evaluate')(backslashEv);
      assert.equal(backslashEv.effect, expectedEffect, `POSIX backslash vs slash path conflict in ${mode} mode`);
      assert.match(backslashEv.message, /conflicting/i);
    }

    // F6: Conflicting *** Move to: destinations in sibling patches must conflict.
    const moveEv = editEvent({
      args: { patchText: '*** Begin Patch\n*** Update File: src.js\n*** Move to: a.js\n@@\n-old\n+const a = 1;\n*** End Patch\n' },
      input: { patchText: '*** Begin Patch\n*** Update File: src.js\n*** Move to: b.js\n@@\n-old\n+const a = 1;\n*** End Patch\n' },
    });
    await hooks.get('permission.evaluate')(moveEv);
    assert.equal(moveEv.effect, expectedEffect, `Move to destination conflict in ${mode} mode`);
    assert.match(moveEv.message, /conflicting/i);

    await dispose();
  }
});

test('V2 with non-string ctx.directory records edits and a later edit invalidates a passing gate', async (t) => {
  const errors = quietConsole(t);
  const repo = newTempGitRepo(t);
  const tracker = createSessionReceiptTracker();
  const plugin = createMegapowersEnforceV2Plugin({}, { receiptTracker: tracker });
  const { ctx, hooks } = mockCtx();
  ctx.directory = { path: repo };
  const dispose = await plugin.setup(ctx);
  const before = hooks.get('tool.execute.before');
  const after = hooks.get('tool.execute.after');
  const file = join(repo, 'main.go');

  await before({ id: 'e1', tool: 'edit', sessionID: 'ses_obj', messageID: 'm1', input: { file_path: file, new_string: 'x()' } });
  await after({ id: 'e1', tool: 'edit', sessionID: 'ses_obj', messageID: 'm1' });
  assert.deepEqual(tracker.get('ses_obj')?.modifiedCodeFiles, [file]);

  await before({ id: 's1', tool: 'bash', sessionID: 'ses_obj', messageID: 'm2', input: { command: 'go test ./...' } });
  await after({ id: 's1', tool: 'bash', sessionID: 'ses_obj', messageID: 'm2', output: { output: 'ok', metadata: { exit: 0 } } });
  assert.equal(tracker.get('ses_obj').verificationFresh, true);

  await before({ id: 'e2', tool: 'edit', sessionID: 'ses_obj', messageID: 'm3', input: { file_path: file, new_string: 'y()' } });
  await after({ id: 'e2', tool: 'edit', sessionID: 'ses_obj', messageID: 'm3' });
  const r = tracker.get('ses_obj');
  assert.equal(r.verificationFresh, false);
  assert.deepEqual(r.unverifiedCodeFiles, [file]);
  assert.deepEqual(errors.filter((e) => /session receipt error/.test(e)), []);
  await dispose();
});

test('V1 with non-string input.cwd records edits and a later edit invalidates a passing gate', async (t) => {
  const errors = quietConsole(t);
  const tracker = createSessionReceiptTracker();
  const plugin = createMegapowersEnforcePlugin({ receiptTracker: tracker });
  const cwd = { path: '/repo' };
  await plugin['tool.execute.before']({ tool: 'edit', sessionID: 'v1o', callID: 'c1', cwd }, { args: { filePath: '/repo/x.py', newString: 'print(1)' } });
  await plugin['tool.execute.after']({ tool: 'edit', sessionID: 'v1o', callID: 'c1', cwd }, { title: '', output: '', metadata: {} });
  assert.deepEqual(tracker.get('v1o')?.modifiedCodeFiles, ['/repo/x.py']);
  await plugin['tool.execute.before']({ tool: 'bash', sessionID: 'v1o', callID: 'c2', cwd }, { args: { command: 'pytest -q' } });
  await plugin['tool.execute.after']({ tool: 'bash', sessionID: 'v1o', callID: 'c2', cwd }, { title: '', output: '3 passed', metadata: { exit: 0 } });
  assert.equal(tracker.get('v1o').verificationFresh, true);
  await plugin['tool.execute.before']({ tool: 'edit', sessionID: 'v1o', callID: 'c3', cwd }, { args: { filePath: '/repo/x.py', newString: 'print(2)' } });
  await plugin['tool.execute.after']({ tool: 'edit', sessionID: 'v1o', callID: 'c3', cwd }, { title: '', output: '', metadata: {} });
  assert.equal(tracker.get('v1o').verificationFresh, false);
  assert.deepEqual(errors.filter((e) => /session receipt error/.test(e)), []);
});

// F1: receipt cwd candidates. An omitted or undefined property falls back to
// the next host-level source; a present malformed value makes the cwd unknown.
const MALFORMED_CWDS = [['empty', ''], ['null', null], ['zero', 0], ['false', false], ['object', { path: '/x' }]];
const GATE = './custom-gate --all';

// A git repo with a blueprint gate only it defines: using it as cwd shows up as
// a captured baseline, a relative display path, and a recognized gate.
function newGatedRepo(t) {
  const dir = newTempGitRepo(t);
  writeFileSync(join(dir, 'blueprint.json'), JSON.stringify({ gates: { check: GATE } }));
  return dir;
}

// Runs edit -> gate pass -> go test pass -> edit through before/after hooks.
// `call(id, tool, input, output)` drives one tool call; returns observations.
async function runReceiptSequence(tracker, sid, file, call) {
  await call('e1', 'edit', { file_path: file, new_string: 'x()' });
  const afterEdit = tracker.get(sid);
  await call('g1', 'bash', { command: GATE }, { output: 'ok', metadata: { exit: 0 } });
  const gateFresh = tracker.get(sid).verificationFresh;
  await call('t1', 'bash', { command: 'go test ./...' }, { output: 'ok', metadata: { exit: 0 } });
  const testFresh = tracker.get(sid).verificationFresh;
  await call('e2', 'edit', { file_path: file, new_string: 'y()' });
  return { afterEdit, gateFresh, testFresh, final: tracker.get(sid) };
}

function v1Caller(plugin, sid, input) {
  return async (callID, tool, args, output = { title: '', output: '', metadata: {} }) => {
    await plugin['tool.execute.before']({ tool, sessionID: sid, callID, ...input }, { args });
    await plugin['tool.execute.after']({ tool, sessionID: sid, callID, ...input }, output);
  };
}

function v2Caller(hooks, sid, extra) {
  return async (id, tool, input, output) => {
    await hooks.get('tool.execute.before')({ id, tool, sessionID: sid, messageID: id, input, ...extra });
    await hooks.get('tool.execute.after')({ id, tool, sessionID: sid, messageID: id, ...(output ? { output } : {}), ...extra });
  };
}

function assertUnknownCwd(obs, file, label) {
  assert.deepEqual(obs.afterEdit?.modifiedCodeFiles, [file], `${label}: edit recorded with absolute path`);
  assert.equal(obs.afterEdit.baselineCaptured, false, `${label}: no baseline from fallback or process.cwd`);
  assert.equal(obs.gateFresh, false, `${label}: fallback blueprint gate not used`);
  assert.equal(obs.testFresh, true, `${label}: generic verification still recorded`);
  assert.equal(obs.final.verificationFresh, false, `${label}: later edit invalidates the pass`);
}

function assertUsesCwd(obs, repo, label) {
  assert.deepEqual(obs.afterEdit?.modifiedCodeFiles, ['main.go'], `${label}: display path relative to ${repo}`);
  assert.equal(obs.afterEdit.baselineCaptured, true, `${label}: baseline captured`);
  assert.equal(obs.afterEdit.baselineCwd, repo, `${label}: baseline from expected dir`);
  assert.equal(obs.gateFresh, true, `${label}: blueprint gate recognized`);
  assert.equal(obs.final.verificationFresh, false, `${label}: later edit invalidates the pass`);
}

test('F1: V1 malformed input.cwd makes the receipt cwd unknown, never options.cwd or process.cwd', async (t) => {
  const errors = quietConsole(t);
  const fallback = newGatedRepo(t);
  const file = join(fallback, 'main.go');
  for (const [name, cwd] of MALFORMED_CWDS) {
    const tracker = createSessionReceiptTracker();
    const plugin = createMegapowersEnforcePlugin({ receiptTracker: tracker, cwd: fallback });
    const sid = `v1m_${name}`;
    assertUnknownCwd(await runReceiptSequence(tracker, sid, file, v1Caller(plugin, sid, { cwd })), file, `V1 ${name}`);
  }
  assert.deepEqual(errors.filter((e) => /session (receipt|baseline) error/.test(e)), []);
});

test('F1: V1 omitted or undefined input.cwd falls back to options.cwd; a valid string wins', async (t) => {
  const fallback = newGatedRepo(t);
  const other = newGatedRepo(t);
  for (const [name, input] of [['omitted', {}], ['undefined', { cwd: undefined }]]) {
    const tracker = createSessionReceiptTracker();
    const plugin = createMegapowersEnforcePlugin({ receiptTracker: tracker, cwd: fallback });
    const sid = `v1f_${name}`;
    assertUsesCwd(await runReceiptSequence(tracker, sid, join(fallback, 'main.go'), v1Caller(plugin, sid, input)), fallback, `V1 ${name}`);
  }
  const tracker = createSessionReceiptTracker();
  const plugin = createMegapowersEnforcePlugin({ receiptTracker: tracker, cwd: fallback });
  assertUsesCwd(await runReceiptSequence(tracker, 'v1v', join(other, 'main.go'), v1Caller(plugin, 'v1v', { cwd: other })), other, 'V1 valid');
});

test('F1: V2 malformed ctx.directory makes the receipt cwd unknown, never ctx.worktree or process.cwd', async (t) => {
  const errors = quietConsole(t);
  const fallback = newGatedRepo(t);
  const file = join(fallback, 'main.go');
  for (const [name, directory] of MALFORMED_CWDS) {
    const tracker = createSessionReceiptTracker();
    const plugin = createMegapowersEnforceV2Plugin({}, { receiptTracker: tracker });
    const { ctx, hooks } = mockCtx();
    ctx.directory = directory;
    ctx.worktree = fallback;
    ctx.cwd = fallback;
    const dispose = await plugin.setup(ctx);
    const sid = `v2d_${name}`;
    assertUnknownCwd(await runReceiptSequence(tracker, sid, file, v2Caller(hooks, sid, {})), file, `V2 directory ${name}`);
    await dispose();
  }
  assert.deepEqual(errors.filter((e) => /receipt/.test(e)), []);
});

test('F1: V2 malformed event.cwd makes the receipt cwd unknown, never the setup directory', async (t) => {
  const errors = quietConsole(t);
  const fallback = newGatedRepo(t);
  const file = join(fallback, 'main.go');
  for (const [name, cwd] of MALFORMED_CWDS) {
    const tracker = createSessionReceiptTracker();
    const plugin = createMegapowersEnforceV2Plugin({}, { receiptTracker: tracker });
    const { ctx, hooks } = mockCtx();
    ctx.directory = fallback;
    const dispose = await plugin.setup(ctx);
    const sid = `v2e_${name}`;
    assertUnknownCwd(await runReceiptSequence(tracker, sid, file, v2Caller(hooks, sid, { cwd })), file, `V2 event ${name}`);
    await dispose();
  }
  assert.deepEqual(errors.filter((e) => /receipt/.test(e)), []);
});

test('F1: V2 omitted or undefined cwd sources fall back; a valid string wins', async (t) => {
  const fallback = newGatedRepo(t);
  const other = newGatedRepo(t);
  const cases = [
    ['directory omitted', {}, {}],
    ['directory undefined', { directory: undefined }, {}],
    ['event cwd omitted', { directory: fallback }, {}],
    ['event cwd undefined', { directory: fallback }, { cwd: undefined }],
  ];
  for (const [name, ctxProps, extra] of cases) {
    const tracker = createSessionReceiptTracker();
    const plugin = createMegapowersEnforceV2Plugin({}, { receiptTracker: tracker });
    const { ctx, hooks } = mockCtx();
    Object.assign(ctx, ctxProps);
    if (!('directory' in ctxProps) || ctxProps.directory === undefined) ctx.worktree = fallback;
    const dispose = await plugin.setup(ctx);
    const sid = `v2f_${name.replace(/ /g, '_')}`;
    assertUsesCwd(await runReceiptSequence(tracker, sid, join(fallback, 'main.go'), v2Caller(hooks, sid, extra)), fallback, `V2 ${name}`);
    await dispose();
  }
  for (const [name, ctxProps, extra] of [
    ['valid directory', { directory: other, worktree: fallback }, {}],
    ['valid event cwd', { directory: fallback }, { cwd: other }],
  ]) {
    const tracker = createSessionReceiptTracker();
    const plugin = createMegapowersEnforceV2Plugin({}, { receiptTracker: tracker });
    const { ctx, hooks } = mockCtx();
    Object.assign(ctx, ctxProps);
    const dispose = await plugin.setup(ctx);
    const sid = `v2v_${name.replace(/ /g, '_')}`;
    assertUsesCwd(await runReceiptSequence(tracker, sid, join(other, 'main.go'), v2Caller(hooks, sid, extra)), other, `V2 ${name}`);
    await dispose();
  }
});

// F2: process.cwd() runs only when every cwd candidate is undefined. A host
// with a deleted working directory must still record receipts from a valid cwd.
// The stub throws on every call and counts every call, so any process.cwd use
// during the probe, direct or indirect, fails the zero-call assertions.
function stubThrowingCwd(t) {
  const original = process.cwd;
  const calls = { total: 0 };
  process.cwd = function stubCwd() {
    calls.total++;
    throw new Error('ENOENT: uv_cwd');
  };
  t.after(() => {
    process.cwd = original;
  });
  const restore = () => {
    process.cwd = original;
  };
  restore.calls = calls;
  return restore;
}

// The stub must see process.cwd calls, or a zero count proves nothing.
test('F2: the process.cwd stub counts process.cwd calls when every candidate is undefined', async (t) => {
  quietConsole(t);
  const tracker = createSessionReceiptTracker();
  const plugin = createMegapowersEnforcePlugin({ receiptTracker: tracker });
  const restore = stubThrowingCwd(t);
  try {
    await v1Caller(plugin, 'f2probe', {})('e1', 'edit', { file_path: '/repo/x.py', new_string: 'x()' });
  } finally {
    restore();
  }
  assert.ok(restore.calls.total > 0, 'process.cwd call counted');
});

// F1: candidates are read lazily. A lower-priority getter that throws or
// returns a stale dir must not run once a higher-priority candidate is defined.
function throwingGetter(obj, key, reads) {
  Object.defineProperty(obj, key, {
    configurable: true,
    enumerable: true,
    get() {
      reads[key] = (reads[key] || 0) + 1;
      throw new Error(`unused ${key} getter read`);
    },
  });
}

test('F1: V1 never reads options.cwd when input.cwd is defined', async (t) => {
  const errors = quietConsole(t);
  const repo = newGatedRepo(t);
  for (const [name, cwd, check] of [
    ['valid', repo, (obs) => assertUsesCwd(obs, repo, 'V1 lazy valid')],
    ['malformed', null, (obs) => assertUnknownCwd(obs, join(repo, 'main.go'), 'V1 lazy malformed')],
  ]) {
    const reads = {};
    const options = { receiptTracker: createSessionReceiptTracker() };
    throwingGetter(options, 'cwd', reads);
    const plugin = createMegapowersEnforcePlugin(options);
    const restore = stubThrowingCwd(t);
    const sid = `v1lazy_${name}`;
    let obs;
    try {
      obs = await runReceiptSequence(options.receiptTracker, sid, join(repo, 'main.go'), v1Caller(plugin, sid, { cwd }));
    } finally {
      restore();
    }
    check(obs);
    assert.deepEqual(reads, {}, `V1 ${name}: options.cwd never read`);
    assert.equal(restore.calls.total, 0, `V1 ${name}: process.cwd never called`);
  }
  assert.deepEqual(errors.filter((e) => /session (receipt|baseline) error/.test(e)), []);
});

test('F1: V2 setup never reads ctx.worktree or ctx.cwd when ctx.directory is defined', async (t) => {
  const errors = quietConsole(t);
  const repo = newGatedRepo(t);
  for (const [name, directory, check] of [
    ['valid', repo, (obs) => assertUsesCwd(obs, repo, 'V2 lazy valid')],
    ['malformed', null, (obs) => assertUnknownCwd(obs, join(repo, 'main.go'), 'V2 lazy malformed')],
  ]) {
    const reads = {};
    const tracker = createSessionReceiptTracker();
    const plugin = createMegapowersEnforceV2Plugin({}, { receiptTracker: tracker });
    const { ctx, hooks } = mockCtx();
    ctx.directory = directory;
    throwingGetter(ctx, 'worktree', reads);
    throwingGetter(ctx, 'cwd', reads);
    const restore = stubThrowingCwd(t);
    const sid = `v2lazy_${name}`;
    let obs;
    let dispose;
    try {
      dispose = await plugin.setup(ctx);
      obs = await runReceiptSequence(tracker, sid, join(repo, 'main.go'), v2Caller(hooks, sid, {}));
    } finally {
      restore();
    }
    await dispose();
    check(obs);
    assert.deepEqual(reads, {}, `V2 ${name}: ctx.worktree and ctx.cwd never read`);
    assert.equal(restore.calls.total, 0, `V2 ${name}: process.cwd never called`);
  }
  assert.deepEqual(errors.filter((e) => /receipt/.test(e)), []);
});

test('F2: V1 with a valid input.cwd records receipts when process.cwd throws', async (t) => {
  const errors = quietConsole(t);
  const repo = newGatedRepo(t);
  const tracker = createSessionReceiptTracker();
  const plugin = createMegapowersEnforcePlugin({ receiptTracker: tracker });
  const restore = stubThrowingCwd(t);
  let obs;
  try {
    obs = await runReceiptSequence(tracker, 'f2v1', join(repo, 'main.go'), v1Caller(plugin, 'f2v1', { cwd: repo }));
  } finally {
    restore();
  }
  assertUsesCwd(obs, repo, 'V1 throwing process.cwd');
  assert.equal(obs.testFresh, true, 'V1 go test pass recorded');
  assert.equal(restore.calls.total, 0, 'V1 process.cwd never called');
  assert.deepEqual(errors.filter((e) => /session (receipt|baseline) error/.test(e)), []);
});

test('F2: V2 setup with a valid ctx.directory succeeds and records when process.cwd throws', async (t) => {
  const errors = quietConsole(t);
  const repo = newGatedRepo(t);
  const tracker = createSessionReceiptTracker();
  const plugin = createMegapowersEnforceV2Plugin({}, { receiptTracker: tracker });
  const { ctx, hooks } = mockCtx();
  ctx.directory = repo;
  const restore = stubThrowingCwd(t);
  let obs;
  let dispose;
  try {
    dispose = await plugin.setup(ctx);
    obs = await runReceiptSequence(tracker, 'f2v2', join(repo, 'main.go'), v2Caller(hooks, 'f2v2', {}));
  } finally {
    restore();
  }
  await dispose();
  assertUsesCwd(obs, repo, 'V2 throwing process.cwd');
  assert.equal(obs.testFresh, true, 'V2 go test pass recorded');
  assert.equal(restore.calls.total, 0, 'V2 process.cwd never called');
  assert.deepEqual(errors.filter((e) => /receipt/.test(e)), []);
});
