import assert from 'node:assert/strict';
import test from 'node:test';

import defaultPlugin, {
  MEGAPOWERS_A_ANCHOR,
  PLUGIN_ID,
  createMegapowersEnforcePlugin,
  createMegapowersEnforceV2Plugin,
  inspectCompletionClaim,
  inspectEditContent,
  inspectShellCommand,
} from './megapowers-enforce.mjs';
import v1DefaultPlugin from './v1.mjs';

test('inspectShellCommand blocks destructive, external, and wrapped mutations while allowing local work', () => {
  assert.equal(inspectShellCommand('git push --force origin main').blocked, true);
  assert.equal(inspectShellCommand('sh -c "git push --force origin main"').blocked, true);
  assert.equal(inspectShellCommand('timeout 10 gh pr merge 12').blocked, true);
  assert.equal(inspectShellCommand('timeout -k 2s 10s git push origin main').blocked, true);
  assert.equal(inspectShellCommand('env -u FOO git push origin main').blocked, true);
  assert.equal(inspectShellCommand('env -S "git push --force origin main"').blocked, true);
  assert.equal(inspectShellCommand('env -S"git push --force origin main"').blocked, true);
  assert.equal(inspectShellCommand('env --split-string="gh pr merge 42"').blocked, true);
  assert.equal(inspectShellCommand('npm publish').blocked, true);
  assert.equal(inspectShellCommand('curl -X POST https://api.example.com/hooks -d "{}"').blocked, true);
  assert.equal(inspectShellCommand('go test ./...').blocked, false);
  assert.equal(inspectShellCommand('curl -X POST http://127.0.0.1:8080/health -d "{}"').blocked, false);
  assert.equal(inspectShellCommand('echo "git push --force"').blocked, false);
});

test('inspectShellCommand honors explicit allow override', () => {
  assert.equal(inspectShellCommand('git push origin main', { allowExternal: true }).blocked, false);
});

test('inspectEditContent catches bar-lowering patterns and respects bar-guard:allow waivers', () => {
  const skipped = inspectEditContent('pkg/foo_test.go', 'func TestX(t *testing.T) {\n  t.Skip("later")\n}');
  assert.equal(skipped.blocked, true);
  assert.match(skipped.reason, /skipped/i);

  const waived = inspectEditContent('pkg/foo_test.go', 'func TestX(t *testing.T) {\n  t.Skip("later") // bar-guard:allow platform\n}');
  assert.equal(waived.blocked, false);

  const clean = inspectEditContent('pkg/foo.go', 'if err != nil {\n  return err\n}');
  assert.equal(clean.blocked, false);
});

test('inspectCompletionClaim gates unverified dirty completions including past failure claims', () => {
  assert.equal(inspectCompletionClaim('All done! Ready to merge.', ['app.go']).blocked, true);
  assert.equal(inspectCompletionClaim('The earlier test failed; I fixed it.', ['app.go']).blocked, true);
  assert.equal(inspectCompletionClaim('Fixed; run `go test ./...` to verify.', ['app.go']).blocked, true);
  assert.equal(inspectCompletionClaim('Fixed; run `go test` to verify. The build passed yesterday.', ['app.go']).blocked, true);
  assert.equal(inspectCompletionClaim('Fixed. Please rerun go test and confirm it passed.', ['app.go']).blocked, true);
  assert.equal(inspectCompletionClaim('Fixed. Check whether go test passed.', ['app.go']).blocked, true);
  assert.equal(inspectCompletionClaim('Fixed. Find out if go test passed.', ['app.go']).blocked, true);
  assert.equal(inspectCompletionClaim('Fixed. go test might not have passed.', ['app.go']).blocked, true);
  assert.equal(inspectCompletionClaim('Fixed. go test ./...||echo passed.', ['app.go']).blocked, true);
  assert.equal(inspectCompletionClaim('Updated app.go; go test ./... exit 0.', ['app.go']).blocked, false);
  assert.equal(inspectCompletionClaim('NOT VERIFIED: edited app.go, checks not run.', ['app.go']).blocked, false);
  assert.equal(inspectCompletionClaim('All done!', []).blocked, false);
});

test('createMegapowersEnforcePlugin enforces tool.execute.before on shell, edit, multiedit and injects compaction anchor', async () => {
  const plugin = createMegapowersEnforcePlugin();

  await assert.rejects(
    () => plugin['tool.execute.before'](
      { tool: 'shell' },
      { args: { command: 'bash -c "git push --force origin main"' } },
    ),
    /external or destructive/i,
  );

  await assert.doesNotReject(
    () => plugin['tool.execute.before'](
      { tool: 'shell' },
      { args: { command: 'go test ./...' } },
    ),
  );

  await assert.rejects(
    () => plugin['tool.execute.before'](
      { tool: 'multiedit' },
      { args: { filePath: 'a_test.go', edits: [{ oldString: 'a', newString: 't.Skip("skip")' }] } },
    ),
    /bar-guard/i,
  );

  const output = { context: [] };
  await plugin['experimental.session.compacting']({ sessionID: 'ses_1' }, output);
  assert.equal(output.context.length, 1);
  assert.equal(output.context[0], MEGAPOWERS_A_ANCHOR);
});

function createMockV2Context(options = {}) {
  const hooks = new Map();
  const disposed = [];
  const instructions = [];
  const register = (domain) => async (name, cb) => {
    const key = `${domain}.${name}`;
    hooks.set(key, cb);
    return {
      dispose: async () => {
        disposed.push(key);
        hooks.delete(key);
      },
    };
  };
  return {
    hooks,
    disposed,
    instructions,
    ctx: {
      options,
      permission: { hook: register('permission') },
      tool: { hook: register('tool') },
      session: {
        hook: register('session'),
        instructions: {
          entry: {
            put: async (entry) => {
              instructions.push(entry);
            },
          },
        },
      },
    },
  };
}

test('default OpenCode V2 export registers hooks, escalates via permission.evaluate in ask mode, and anchors compaction', async () => {
  assert.equal(defaultPlugin.id, PLUGIN_ID);
  assert.equal(typeof defaultPlugin.setup, 'function');
  assert.equal(typeof defaultPlugin.server, 'function');

  const { ctx, hooks, disposed } = createMockV2Context();
  const cleanup = await defaultPlugin.setup(ctx);

  assert.equal(typeof hooks.get('permission.evaluate'), 'function');
  assert.equal(typeof hooks.get('tool.execute.before'), 'function');
  assert.equal(typeof hooks.get('tool.execute.after'), 'function');
  assert.equal(typeof hooks.get('session.compaction'), 'function');

  // Shell cache hit: execute.before caches without throwing in ask mode, permission.evaluate escalates to ask.
  await hooks.get('tool.execute.before')({
    id: 'call_1',
    tool: 'shell',
    sessionID: 'ses_1',
    messageID: 'msg_1',
    input: { command: 'bash -c "git push origin main"' },
  });
  const shellEvent = {
    action: 'shell',
    effect: 'allow',
    sessionID: 'ses_1',
    source: { type: 'tool', id: 'call_1', messageID: 'msg_1' },
    resources: ['bash'],
  };
  await hooks.get('permission.evaluate')(shellEvent);
  assert.equal(shellEvent.effect, 'ask');
  assert.match(shellEvent.message, /git push/i);
  await hooks.get('tool.execute.after')({
    id: 'call_1',
    tool: 'shell',
    sessionID: 'ses_1',
    messageID: 'msg_1',
  });

  // Existing deny must never be weakened to ask.
  const deniedEvent = {
    action: 'shell',
    effect: 'deny',
    message: 'already denied',
    sessionID: 'ses_1',
    resources: ['git push --force origin main'],
  };
  await hooks.get('permission.evaluate')(deniedEvent);
  assert.equal(deniedEvent.effect, 'deny');
  assert.equal(deniedEvent.message, 'already denied');

  // Cache-miss fallback on resources still escalates external mutations and leaves local work alone.
  const fallbackExternal = {
    action: 'shell',
    effect: 'allow',
    sessionID: 'ses_1',
    resources: ['npm publish'],
  };
  await hooks.get('permission.evaluate')(fallbackExternal);
  assert.equal(fallbackExternal.effect, 'ask');

  const localSafe = {
    action: 'shell',
    effect: 'allow',
    sessionID: 'ses_1',
    resources: ['go test ./...'],
  };
  await hooks.get('permission.evaluate')(localSafe);
  assert.equal(localSafe.effect, 'allow');

  // Edit bar-guard in ask mode escalates to ask and honors bar-guard:allow waivers.
  await hooks.get('tool.execute.before')({
    id: 'call_2',
    tool: 'edit',
    sessionID: 'ses_1',
    messageID: 'msg_2',
    input: { filePath: 'pkg/a_test.go', newString: 't.Skip("later")' },
  });
  const badEdit = {
    action: 'edit',
    effect: 'allow',
    sessionID: 'ses_1',
    source: { type: 'tool', id: 'call_2', messageID: 'msg_2' },
    resources: ['pkg/a_test.go'],
  };
  await hooks.get('permission.evaluate')(badEdit);
  assert.equal(badEdit.effect, 'ask');
  assert.match(badEdit.message, /bar-guard/i);

  await hooks.get('tool.execute.before')({
    id: 'call_3',
    tool: 'edit',
    sessionID: 'ses_1',
    messageID: 'msg_3',
    input: { filePath: 'pkg/a_test.go', newString: 't.Skip("linux") // bar-guard:allow os specific' },
  });
  const waivedEdit = {
    action: 'edit',
    effect: 'allow',
    sessionID: 'ses_1',
    source: { type: 'tool', id: 'call_3', messageID: 'msg_3' },
    resources: ['pkg/a_test.go'],
  };
  await hooks.get('permission.evaluate')(waivedEdit);
  assert.equal(waivedEdit.effect, 'allow');

  // Compaction anchor appends once without touching event.tools.
  const compactionEvent = {
    sessionID: 'ses_1',
    system: [{ type: 'text', text: 'existing' }],
    tools: { read: {}, edit: {} },
  };
  await hooks.get('session.compaction')(compactionEvent);
  await hooks.get('session.compaction')(compactionEvent);
  assert.equal(compactionEvent.system.length, 2);
  assert.deepEqual(compactionEvent.system[1], { type: 'text', text: MEGAPOWERS_A_ANCHOR });
  assert.deepEqual(Object.keys(compactionEvent.tools), ['read', 'edit']);

  await cleanup();
  assert.equal(disposed.length, 4);
});

test('OpenCode V2 plugin supports block, advisory, and disabled modes', async () => {
  // Block mode denies in permission.evaluate.
  const blockEnv = createMockV2Context({ mode: 'block' });
  const blockPlugin = createMegapowersEnforceV2Plugin();
  const disposeBlock = await blockPlugin.setup(blockEnv.ctx);
  const blockShell = { action: 'shell', effect: 'allow', sessionID: 'ses_b', resources: ['git push origin main'] };
  await blockEnv.hooks.get('permission.evaluate')(blockShell);
  assert.equal(blockShell.effect, 'deny');
  await disposeBlock();

  // Advisory mode warns via session instructions without escalating or denying.
  const advEnv = createMockV2Context({ mode: 'advisory' });
  const disposeAdv = await defaultPlugin.setup(advEnv.ctx);
  await advEnv.hooks.get('tool.execute.before')({
    id: 'call_adv',
    tool: 'edit',
    sessionID: 'ses_adv',
    messageID: 'msg_adv',
    input: { filePath: 'pkg/x.go', newString: 'if err != nil {}' },
  });
  const advEdit = {
    action: 'edit',
    effect: 'allow',
    sessionID: 'ses_adv',
    source: { type: 'tool', id: 'call_adv', messageID: 'msg_adv' },
    resources: ['pkg/x.go'],
  };
  await advEnv.hooks.get('permission.evaluate')(advEdit);
  assert.equal(advEdit.effect, 'allow');
  assert.equal(advEnv.instructions.length, 1);
  assert.equal(advEnv.instructions[0].sessionID, 'ses_adv');
  assert.match(advEnv.instructions[0].value, /bar-guard/i);
  await disposeAdv();

  // Disabled mode registers no hooks.
  const offEnv = createMockV2Context({ enabled: false });
  const disposeOff = await defaultPlugin.setup(offEnv.ctx);
  assert.equal(offEnv.hooks.size, 0);
  await disposeOff();
});

test('apply_patch bar-guard inspects only added lines so removing t.Skip is allowed', async () => {
  const { ctx, hooks } = createMockV2Context();
  const cleanup = await defaultPlugin.setup(ctx);

  // Removing an existing t.Skip should pass.
  await hooks.get('tool.execute.before')({
    id: 'call_rm',
    tool: 'apply_patch',
    sessionID: 'ses_p',
    messageID: 'msg_p',
    input: {
      patchText: '*** Begin Patch\n*** Update File: pkg/a_test.go\n@@ -1,3 +1,3 @@\n-  t.Skip("old")\n+  assertOK(t)\n*** End Patch',
    },
  });
  const rmEvent = {
    action: 'apply_patch',
    effect: 'allow',
    sessionID: 'ses_p',
    source: { type: 'tool', id: 'call_rm', messageID: 'msg_p' },
    resources: ['pkg/a_test.go'],
  };
  await hooks.get('permission.evaluate')(rmEvent);
  assert.equal(rmEvent.effect, 'allow');

  // Adding a new t.Skip in a patch escalates to ask.
  await hooks.get('tool.execute.before')({
    id: 'call_add',
    tool: 'apply_patch',
    sessionID: 'ses_p',
    messageID: 'msg_p2',
    input: {
      patchText: '*** Begin Patch\n*** Update File: pkg/a_test.go\n@@ -1,2 +1,3 @@\n+  t.Skip("new")\n*** End Patch',
    },
  });
  const addEvent = {
    action: 'apply_patch',
    effect: 'allow',
    sessionID: 'ses_p',
    source: { type: 'tool', id: 'call_add', messageID: 'msg_p2' },
    resources: ['pkg/a_test.go'],
  };
  await hooks.get('permission.evaluate')(addEvent);
  assert.equal(addEvent.effect, 'ask');

  // Added lines beginning with ++ (so diff line starts with +++) inside a hunk must not be dropped,
  // including replacing "-- count;" with "++ count; // eslint-disable-next-line".
  await hooks.get('tool.execute.before')({
    id: 'call_plus3',
    tool: 'apply_patch',
    sessionID: 'ses_p',
    messageID: 'msg_p3',
    input: {
      patchText: '--- a/pkg/a.js\n+++ b/pkg/a.js\n@@ -1,1 +1,1 @@\n--- count;\n+++ count; // eslint-disable-next-line\n',
    },
  });
  const plus3Event = {
    action: 'apply_patch',
    effect: 'allow',
    sessionID: 'ses_p',
    source: { type: 'tool', id: 'call_plus3', messageID: 'msg_p3' },
    resources: ['pkg/a.js'],
  };
  await hooks.get('permission.evaluate')(plus3Event);
  assert.equal(plus3Event.effect, 'ask');

  // Patch adding `except ValueError:` + `pass` above an unchanged indented `recover()`
  // (even with an unchanged `# bar-guard:allow <reason>` comment between them) must pass.
  await hooks.get('tool.execute.before')({
    id: 'call_py_ctx',
    tool: 'apply_patch',
    sessionID: 'ses_p',
    messageID: 'msg_p5',
    input: {
      patchText:
        '--- a/pkg/a.py\n+++ b/pkg/a.py\n@@ -1,2 +1,4 @@\n+except ValueError:\n+    pass\n     # bar-guard:allow context note\n     recover()\n',
    },
  });
  const pyCtxEvent = {
    action: 'apply_patch',
    effect: 'allow',
    sessionID: 'ses_p',
    source: { type: 'tool', id: 'call_py_ctx', messageID: 'msg_p5' },
    resources: ['pkg/a.py'],
  };
  await hooks.get('permission.evaluate')(pyCtxEvent);
  assert.equal(pyCtxEvent.effect, 'allow');

  // Multi-file unified diff removing t.Skip in file 1 and adding t.Skip in file 2 must be caught.
  await hooks.get('tool.execute.before')({
    id: 'call_multi',
    tool: 'apply_patch',
    sessionID: 'ses_p',
    messageID: 'msg_p4',
    input: {
      patchText:
        '--- a/pkg/nolint_a.go\n+++ b/pkg/nolint_a.go\n@@ -1,2 +1,2 @@\n-t.Skip("old")\n+ok()\n' +
        '--- a/pkg/b_test.go\n+++ b/pkg/b_test.go\n@@ -1,2 +1,2 @@\n-ok()\n+t.Skip("new")\n',
    },
  });
  const multiEvent = {
    action: 'apply_patch',
    effect: 'allow',
    sessionID: 'ses_p',
    source: { type: 'tool', id: 'call_multi', messageID: 'msg_p4' },
    resources: ['pkg/b_test.go'],
  };
  await hooks.get('permission.evaluate')(multiEvent);
  assert.equal(multiEvent.effect, 'ask');
  await cleanup();
});

test('heredocs, multiline empty handlers, option validation, cache fail-safe, setup rollback, and v1 entry', async () => {
  // Heredoc body containing git push --force must not trigger; real push after delimiter
  // or after a bash <<< here-string must trigger.
  assert.equal(
    inspectShellCommand("cat <<'EOF'\ngit push --force origin main\nEOF\n").blocked,
    false,
  );
  assert.equal(
    inspectShellCommand("cat <<'EOF'\nhello\nEOF\ngit push origin main\n").blocked,
    true,
  );
  assert.equal(
    inspectShellCommand('read -r value <<< "hello"\ngit push origin main\n').blocked,
    true,
  );

  // Multiline empty error handlers are caught, non-empty Python suites pass, and waivers work.
  assert.equal(inspectEditContent('a.go', 'if err != nil {\n}\n').blocked, true);
  assert.equal(inspectEditContent('a.js', 'catch (err) {\n  \n}\n').blocked, true);
  assert.equal(inspectEditContent('a.py', 'except ValueError:\n    pass\n').blocked, true);
  assert.equal(inspectEditContent('a.py', 'except ValueError:\n    pass\n    recover()\n').blocked, false);
  assert.equal(
    inspectEditContent('a.go', 'if err != nil { // bar-guard:allow best effort\n}\n').blocked,
    false,
  );

  // Strict option validation rejects misspelled modes, string booleans, and unknown keys.
  const { ctx: badModeCtx } = createMockV2Context({ mode: 'blok' });
  await assert.rejects(() => defaultPlugin.setup(badModeCtx), /invalid mode/i);
  const { ctx: badBoolCtx } = createMockV2Context({ allowExternal: 'false' });
  await assert.rejects(() => defaultPlugin.setup(badBoolCtx), /must be a boolean/i);
  const { ctx: badKeyCtx } = createMockV2Context({ enabeld: false });
  await assert.rejects(() => defaultPlugin.setup(badKeyCtx), /unknown option/i);

  // Required hook registration failure rolls back all earlier hooks even if one disposer throws synchronously.
  const { ctx: failCtx, disposed: rolledBack } = createMockV2Context();
  const origPermHook = failCtx.permission.hook;
  failCtx.permission.hook = async (name, cb) => {
    await origPermHook(name, cb);
    return {
      dispose: () => {
        rolledBack.push('permission.evaluate(sync-throw)');
        throw new Error('sync dispose failure');
      },
    };
  };
  failCtx.session.hook = async () => {
    throw new Error('compaction hook unsupported');
  };
  await assert.rejects(() => defaultPlugin.setup(failCtx), /compaction hook unsupported/);
  assert.deepEqual(rolledBack, [
    'permission.evaluate(sync-throw)',
    'tool.execute.before',
    'tool.execute.after',
  ]);

  // Oversize raw edits/shells (even in block mode) and expired edit cache escalate to ask instead of silently passing.
  let now = 1000;
  const strictPlugin = createMegapowersEnforceV2Plugin(
    { mode: 'block' },
    { maxInspectBytes: 32, cacheTtlMs: 100, clock: () => now },
  );
  const env = createMockV2Context();
  const cleanup = await strictPlugin.setup(env.ctx);

  await env.hooks.get('tool.execute.before')({
    id: 'call_big_edit',
    tool: 'apply_patch',
    sessionID: 'ses_lim',
    messageID: 'msg_lim',
    input: {
      filePath: 'a.go',
      patchText: `--- a/a.go\n+++ b/a.go\n@@ -1,1 +1,1 @@\n-${'x'.repeat(64)}\n+ok()\n`,
    },
  });
  const bigEdit = {
    action: 'apply_patch',
    effect: 'allow',
    sessionID: 'ses_lim',
    source: { type: 'tool', id: 'call_big_edit', messageID: 'msg_lim' },
    resources: ['a.go'],
  };
  await env.hooks.get('permission.evaluate')(bigEdit);
  assert.equal(bigEdit.effect, 'ask');
  assert.match(bigEdit.message, /size limit/i);

  await env.hooks.get('tool.execute.before')({
    id: 'call_big_shell',
    tool: 'shell',
    sessionID: 'ses_lim',
    messageID: 'msg_lim2',
    input: { command: 'echo ' + 'a'.repeat(64) },
  });
  const bigShell = {
    action: 'shell',
    effect: 'allow',
    sessionID: 'ses_lim',
    source: { type: 'tool', id: 'call_big_shell', messageID: 'msg_lim2' },
    resources: ['echo'],
  };
  await env.hooks.get('permission.evaluate')(bigShell);
  assert.equal(bigShell.effect, 'ask');
  assert.match(bigShell.message, /size limit/i);

  // Clean edit cached, then expired -> cache miss escalates to ask rather than passing silently.
  await env.hooks.get('tool.execute.before')({
    id: 'call_exp',
    tool: 'edit',
    sessionID: 'ses_lim',
    messageID: 'msg_exp',
    input: { filePath: 'a.go', newString: 'ok()' },
  });
  now += 200;
  const expiredEdit = {
    action: 'edit',
    effect: 'allow',
    sessionID: 'ses_lim',
    source: { type: 'tool', id: 'call_exp', messageID: 'msg_exp' },
    resources: ['a.go'],
  };
  await env.hooks.get('permission.evaluate')(expiredEdit);
  assert.equal(expiredEdit.effect, 'ask');
  assert.match(expiredEdit.message, /unavailable/i);

  // Safe captured shell command is not falsely tripped by synthetic resource text, and alias actions work.
  await env.hooks.get('tool.execute.before')({
    id: 'call_safe_sh',
    tool: 'bash',
    sessionID: 'ses_lim',
    messageID: 'msg_sh',
    input: { command: 'echo "git push"' },
  });
  const safeSh = {
    action: 'bash',
    effect: 'allow',
    sessionID: 'ses_lim',
    source: { type: 'tool', id: 'call_safe_sh', messageID: 'msg_sh' },
    resources: ['git push'],
  };
  await env.hooks.get('permission.evaluate')(safeSh);
  assert.equal(safeSh.effect, 'allow');
  await cleanup();

  // Callable V1 entrypoint remains directly invocable.
  const v1Hooks = await v1DefaultPlugin();
  assert.equal(typeof v1Hooks['tool.execute.before'], 'function');
  assert.equal(typeof v1Hooks['experimental.session.compacting'], 'function');
});
