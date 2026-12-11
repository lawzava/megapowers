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
    ['c2', 'sleep 30', 'ask'],
    ['c3', 'git push origin main', 'allow'],
  ]) {
    await hooks.get('tool.execute.before')({ id, tool: 'bash', sessionID: 's', messageID: 'm', input: { command } });
    const ev = { action: 'bash', effect: 'allow', sessionID: 's', source: { type: 'tool', id, messageID: 'm' }, resources: [command] };
    await hooks.get('permission.evaluate')(ev);
    assert.equal(ev.effect, effect, command);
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
