import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  bashSucceeded,
  createSessionReceiptTracker,
  evaluateStop,
  isCodeFile,
  runsVerification,
} from './session-receipt.mjs';

// Cases mirror extras/enforcement/cmd/megapowers-enforce/session_receipt_test.go.
const passingBash = { stdout: 'ok  \tpkg\t0.1s', stderr: '', interrupted: false, isImage: false };

function scratchDir(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'mp-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function newDirtyRepo(t) {
  const repo = scratchDir(t);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  writeFileSync(join(repo, 'legacy.go'), 'package app\n');
  return repo;
}

const edit = (tracker, sessionID, cwd, file) =>
  tracker.record({ sessionID, cwd, tool: 'Edit', args: { file_path: file, old_string: 'a', new_string: 'b' } });
const bash = (tracker, sessionID, cwd, command, response) =>
  tracker.record({ sessionID, cwd, tool: 'Bash', args: { command }, response });
const stop = (tracker, sessionID, cwd, msg, opts) =>
  evaluateStop({ sessionID, cwd, lastAssistantMessage: msg }, tracker, opts);

test('isCodeFile matches the Go CLI extension set', () => {
  for (const ext of 'java kt kts css scss html vue svelte cs fs vb rb ex exs groovy scala clj swift mjs cjs mts cts'.split(' ')) {
    assert.equal(isCodeFile(`src/file.${ext}`), true, ext);
  }
  for (const p of ['a.go', 'b.TS', 'c.tsx', 'd.js', 'e.jsx', 'f.mjs', 'g.cjs', 'h.py', 'i.rs', 'j.sh', 'k.sql', 'dir/.go']) {
    assert.equal(isCodeFile(p), true, p);
  }
  for (const p of ['README.md', 'x.json', 'Makefile', 'go.mod', 'dir.go/file']) {
    assert.equal(isCodeFile(p), false, p);
  }
});

test('local Go tests cover only named packages or recursive package trees', (t) => {
  const cwd = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s', cwd);
  for (const path of ['a/a.go', 'a/sub/x.go', 'ab/x.go']) edit(tracker, 's', cwd, path);
  const run = (cmd) => bash(tracker, 's', cwd, cmd, passingBash);
  for (const cmd of ['go test ./b', 'timeout 10 go test ./b', 'go test -count=1 ./b', 'go test ./../a']) {
    assert.equal(run(cmd).verificationFresh, false, cmd);
    assert.match(stop(tracker, 's', cwd, 'Done.').reason, /a\/a.go/);
  }
  assert.deepEqual(run('go test ./a').unverifiedCodeFiles, ['a/sub/x.go', 'ab/x.go']);
  assert.deepEqual(run('go test ./a/...').unverifiedCodeFiles, ['ab/x.go']);
  assert.equal(run('go test ./...').verificationFresh, true);
});

test('Go flag values and changes of directory are not package evidence', (t) => {
  const cwd = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  edit(tracker, 's', cwd, 'a/a.go');
  for (const cmd of ['go test -run ./... ./b', 'go test ./b -args ./...', 'cd b && go test ./...']) {
    assert.equal(bash(tracker, 's', cwd, cmd, passingBash).verificationFresh, false, cmd);
  }
  assert.equal(tracker.record({ sessionID: 's', tool: 'bash', cwd, args: { command: 'go test ./...', workdir: join(cwd, 'b') }, response: passingBash }).verificationFresh, false);
});

test('fallback Go receipts must match dirty package paths', () => {
  const check = (cmd) => evaluateStop({ dirtyCodeFiles: ['a/a.go'], lastAssistantMessage: `Done. Ran \`${cmd}\`: passed.` }).decision;
  assert.equal(check('go test ./b'), 'block');
  assert.equal(check('go test ./a'), 'allow');
  assert.equal(check('go test ./...'), 'allow');
});

test('conflicting or interrupted output does not prove a pass', () => {
  for (const response of ['Exit code: 0\nExit code: 1', 'not passed', 'ok\nfailed', 'ok\ninterrupted',
    { metadata: { exit: 0 }, output: 'Command interrupted' }, { exitCode: 0, stdout: 'FAIL' }]) {
    assert.equal(bashSucceeded(response), false, JSON.stringify(response));
  }
});

test('failed suites remain outstanding across edits, other successes and ambiguous results', (t) => {
  const cwd = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s', cwd);
  edit(tracker, 's', cwd, 'a/a.go');
  const run = (cmd, exit) => bash(tracker, 's', cwd, cmd, { metadata: { exit } });
  assert.equal(run('go test ./a', 0).verificationFresh, true);
  assert.equal(run('go test ./a', 1).verificationFresh, false);
  assert.deepEqual(tracker.get('s').unverifiedCodeFiles, ['a/a.go']);
  run('npm test', 1);
  edit(tracker, 's', cwd, 'a/a.go');
  assert.equal(run('go test ./...', 0).verificationFresh, false);
  const reason = stop(tracker, 's', cwd, 'Done.').reason;
  assert.match(reason, /npm test/);
  assert.doesNotMatch(reason, /go test \.\/a/);
  assert.equal(run('go test ./a', 0).verificationFresh, false);
  assert.equal(run('npm test', 0).verificationFresh, true);
  for (const response of [
    { interrupted: true, exitCode: 0 }, { metadata: { exit: 0, timedOut: true } },
    { exitCode: 0, metadata: { exit: 1 } }, { output: 'running' }, 'interrupted', undefined,
  ]) {
    assert.equal(bash(tracker, 's', cwd, 'npm test', response).verificationFresh, false, JSON.stringify(response));
    assert.equal(run('npm test', 0).verificationFresh, true);
  }
});

test('literal cd and workdir constrain Go coverage and retain failed reruns', (t) => {
  const cwd = newDirtyRepo(t);
  mkdirSync(join(cwd, 'b'));
  for (const args of [{ command: 'cd b && go test ./...' }, { command: 'go test ./...', workdir: 'b' }]) {
    const tracker = createSessionReceiptTracker();
    tracker.ensureBaseline('s', cwd);
    for (const path of ['a/a.go', 'b/b.go']) edit(tracker, 's', cwd, path);
    const run = (exit) => tracker.record({ sessionID: 's', tool: 'bash', cwd, args, response: { exit } });
    assert.deepEqual(run(0).unverifiedCodeFiles, ['a/a.go']);
    assert.equal(bash(tracker, 's', cwd, 'go test ./...', passingBash).verificationFresh, true);
    assert.equal(run(1).verificationFresh, false);
    assert.equal(bash(tracker, 's', cwd, 'go test ./a', passingBash).verificationFresh, false);
    assert.equal(run(0).verificationFresh, true);
  }
});

test('incidental cancellation text does not contradict explicit success', () => {
  for (const output of ['✔ interrupted requests return an error', 'context canceled', '--- PASS: TestCase/interrupted']) {
    assert.equal(bashSucceeded({ metadata: { exit: 0 }, output }), true, output);
  }
});

test('only plain repository-wide go test subsumes ordinary and filtered local failures', (t) => {
  const cwd = newDirtyRepo(t);
  for (const [command, cleared] of [
    ['go test ./a', true], ['go test -run TestX ./a', true], ['go test ./a/...', true],
    ['go vet ./a', false], ['go test -race ./a', false], ['go test -tags integration ./a', false],
    ['GOFLAGS=-race go test ./a', false], ['go test ./a && ./custom-check', false],
  ]) {
    const tracker = createSessionReceiptTracker();
    tracker.ensureBaseline('s', cwd);
    edit(tracker, 's', cwd, 'a/a.go');
    bash(tracker, 's', cwd, command, { exit: 1 });
    assert.equal(bash(tracker, 's', cwd, 'go test -run TestOther ./...', passingBash).verificationFresh, false);
    assert.equal(bash(tracker, 's', cwd, 'go test ./...', passingBash).verificationFresh, cleared, command);
  }
});

test('retiring a strict gate retires its failure, but still requires the replacement', (t) => {
  const cwd = newDirtyRepo(t);
  const declare = (command) => writeFileSync(join(cwd, 'blueprint.json'),
    JSON.stringify({ gates: { unit: command }, verification_scopes: { unit: ['.'] } }));
  declare('make old');
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s', cwd);
  edit(tracker, 's', cwd, 'a/a.go');
  bash(tracker, 's', cwd, 'make old', { exit: 1 });
  declare('make new');
  assert.equal(tracker.get('s').verificationFresh, false);
  assert.equal(bash(tracker, 's', cwd, 'make new', passingBash).verificationFresh, true);
});

test('go vet, separated flag values and successful && lists use package coverage', (t) => {
  const cwd = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s', cwd);
  const run = (cmd) => bash(tracker, 's', cwd, cmd, passingBash);
  edit(tracker, 's', cwd, 'a/a.go');
  assert.equal(run('go vet ./b').verificationFresh, false);
  assert.equal(run('go vet ./a').verificationFresh, true);
  edit(tracker, 's', cwd, 'a/a.go');
  assert.equal(run('go test -timeout 5m -count 1 -tags integration -run TestX ./a').verificationFresh, true);
  for (const path of ['a/a.go', 'b/b.go']) edit(tracker, 's', cwd, path);
  bash(tracker, 's', cwd, 'go test ./b', { exit: 1 });
  assert.equal(run('go test ./a && go test ./b').verificationFresh, true);
});

test('subdir sessions resolve physical root for strict scopes, edits, and workdir', (t) => {
  const root = newDirtyRepo(t);
  const alias = join(scratchDir(t), 'alias');
  mkdirSync(join(root, 'a'));
  symlinkSync(root, alias);
  writeFileSync(join(root, 'blueprint.json'), JSON.stringify({ gates: { check: 'make check' }, verification_scopes: { check: ['a'] } }));
  for (const cwd of [join(root, 'a'), join(alias, 'a')]) {
    const tracker = createSessionReceiptTracker();
    tracker.ensureBaseline('s', cwd);
    edit(tracker, 's', cwd, join(cwd, 'x.go'));
    assert.deepEqual(edit(tracker, 's', cwd, 'x.go').modifiedCodeFiles, ['a/x.go']);
    assert.equal(bash(tracker, 's', cwd, 'npm test', passingBash).verificationFresh, false);
    assert.equal(stop(undefined, 's', cwd, 'Done. npm test passed.').decision, 'block');
    assert.equal(bash(tracker, 's', cwd, 'make check', passingBash).verificationFresh, false);
    const rootCall = { sessionID: 's', tool: 'bash', cwd, args: { command: 'make check', workdir: '..' } };
    assert.equal(tracker.record({ ...rootCall, response: passingBash }).verificationFresh, true);
  }
});

test('a symlinked root and a physical edit path share Go coverage', (t) => {
  const root = newDirtyRepo(t);
  const cwd = join(scratchDir(t), 'alias');
  symlinkSync(root, cwd);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s', cwd);
  assert.deepEqual(edit(tracker, 's', cwd, join(root, 'a/x.go')).modifiedCodeFiles, ['a/x.go']);
  assert.equal(bash(tracker, 's', cwd, 'go test ./a', passingBash).verificationFresh, true);
});

test('default subdir checks and prose fallback cover only that subtree', (t) => {
  const root = newDirtyRepo(t);
  const cwd = join(root, 'a');
  mkdirSync(cwd);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s', cwd);
  edit(tracker, 's', cwd, 'x.go');
  edit(tracker, 's', cwd, '../legacy.go');
  assert.deepEqual(bash(tracker, 's', cwd, 'go test ./...', passingBash).unverifiedCodeFiles, ['legacy.go']);
  assert.equal(stop(undefined, 's', cwd, 'Done. go test ./... passed.').decision, 'block');
  assert.equal(bash(tracker, 's', cwd, 'cd .. && go test ./...', passingBash).verificationFresh, true);
});

test('malformed blueprints require explicit strict key and symlinks are ignored', (t) => {
  const cwd = newDirtyRepo(t);
  const path = join(cwd, 'blueprint.json');
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s', cwd);
  edit(tracker, 's', cwd, 'x.go');
  const run = () => bash(tracker, 's', cwd, 'npm test', passingBash).verificationFresh;
  writeFileSync(path, '{"gates":');
  assert.equal(run(), true);
  writeFileSync(path, '{"verification_scopes":');
  assert.equal(run(), false);
  unlinkSync(path);
  symlinkSync('legacy.go', path);
  assert.equal(run(), true);
});

test('Markdown gaps accept a specific inline or list item, not formatted placeholders', () => {
  const check = (gap) => evaluateStop({ dirtyCodeFiles: ['a.go'], lastAssistantMessage: `Done. ${gap}` }).decision;
  for (const gap of ['**NOT VERIFIED**: DB tests', '**NOT VERIFIED:** browser checks', '**NOT VERIFIED**:\n- DB tests', 'NOT VERIFIED:\n* DB tests', '**NOT VERIFIED**\n- API checks']) {
    assert.equal(check(gap), 'allow', gap);
  }
  for (const gap of ['**NOT VERIFIED:** none', '**NOT VERIFIED**:\n- none', 'NOT VERIFIED: **n/a**']) {
    assert.equal(check(gap), 'block', gap);
  }
});

test('scoped blueprint requires each matching exact gate after each file edit', (t) => {
  const cwd = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  const gates = { unit: ['go', 'test', './a/...'], lint: './lint --all', other: 'npm test' };
  writeFileSync(join(cwd, 'blueprint.json'), JSON.stringify({ gates, verification_scopes: { unit: ['a'], lint: ['.'] } }));
  tracker.ensureBaseline('s', cwd);
  for (const file of ['a/a.go', 'ab/b.go']) edit(tracker, 's', cwd, file);
  const run = (cmd, exit = 0) => bash(tracker, 's', cwd, cmd, { exitCode: exit });
  for (const cmd of ['npm test', 'go test ./...', './lint --all extra', 'true && ./lint --all', './lint --all | cat', 'env ./lint --all']) {
    assert.deepEqual(run(cmd).unverifiedCodeFiles, ['a/a.go', 'ab/b.go'], cmd);
  }
  assert.deepEqual(run('./lint --all').unverifiedCodeFiles, ['a/a.go']);
  assert.match(stop(tracker, 's', cwd, 'Done.').reason, /unit/);
  assert.equal(run('go test ./a/...').verificationFresh, true);
  edit(tracker, 's', cwd, 'ab/b.go');
  assert.equal(run('./lint --all').verificationFresh, true);
  edit(tracker, 's', cwd, 'a/a.go');
  assert.equal(run('./lint --all').verificationFresh, false);
  assert.equal(run('go test ./a/...').verificationFresh, true);
  assert.equal(run('./lint --all', 1).verificationFresh, false);
  assert.equal(run('go test ./a/...').verificationFresh, false);
  assert.equal(run('./lint --all').verificationFresh, true);
});

test('Stop rechecks a changed gate declaration without another tool call', (t) => {
  const cwd = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  const declare = (command) => writeFileSync(join(cwd, 'blueprint.json'),
    JSON.stringify({ gates: { unit: [command] }, verification_scopes: { unit: ['.'] } }));
  declare('check1');
  tracker.ensureBaseline('s', cwd);
  edit(tracker, 's', cwd, 'a.go');
  bash(tracker, 's', cwd, 'check1', passingBash);
  assert.equal(stop(tracker, 's', cwd, 'Done.').decision, 'allow');
  declare('check2');
  assert.equal(stop(tracker, 's', cwd, 'Done.').decision, 'block');
  assert.equal(bashSucceeded('0 passed'), false);
  assert.equal(bashSucceeded({ exit_code: 0, backgroundTaskId: 'running' }), false);
});

test('invalid or missing scope mappings never fall back to built-in runners', (t) => {
  const cwd = newDirtyRepo(t);
  for (const scopes of [null, [], {}, { ghost: ['.'] }, { test: 'a' }, { test: [] }, { test: ['b'] },
    ...['', '/a', './a', 'a/', 'a/../b', 'a/*', 'a\\b'].map((path) => ({ test: ['.', path] }))]) {
    const tracker = createSessionReceiptTracker();
    writeFileSync(join(cwd, 'blueprint.json'), JSON.stringify({ gates: { test: 'npm test' }, verification_scopes: scopes }));
    tracker.ensureBaseline('s', cwd);
    edit(tracker, 's', cwd, 'a/a.go');
    assert.equal(bash(tracker, 's', cwd, 'npm test', passingBash).verificationFresh, false, JSON.stringify(scopes));
    assert.match(stop(tracker, 's', cwd, 'Done.').reason, /verification_scopes/);
  }
});

test('strict scope diagnostics identify invalid gate names and reject prose fallback', (t) => {
  const cwd = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  writeFileSync(join(cwd, 'blueprint.json'), JSON.stringify({ gates: { test: 'npm test' }, verification_scopes: { typo: ['.'] } }));
  tracker.ensureBaseline('s', cwd);
  edit(tracker, 's', cwd, 'a.go');
  assert.match(stop(tracker, 's', cwd, 'Done.').reason, /typo/);
  assert.equal(stop(undefined, 's', cwd, 'Done. npm test passed.').decision, 'block');
});

test('only specific NOT VERIFIED gaps excuse a completion claim in either mode', (t) => {
  const cwd = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s', cwd);
  edit(tracker, 's', cwd, 'a.go');
  for (const source of [tracker, undefined]) {
    for (const gap of ['skipped', 'blocked', '0 skipped', 'NOT VERIFIED', 'NOT VERIFIED: none.',
      'NOT VERIFIED. Remaining: N/A', 'NOT VERIFIED: <gap>', 'NOT VERIFIED: skipped', 'NOT VERIFIED: blocked',
      'NOT VERIFIED: <specific gap>', 'NOT VERIFIED: 0 passed, 0 skipped']) {
      assert.equal(stop(source, 's', cwd, `Done, ${gap}`).decision, 'block', gap);
    }
    for (const gap of ['NOT VERIFIED. Remaining: browser checks', 'NOT VERIFIED: npm test failed']) {
      assert.equal(stop(source, 's', cwd, `Done. ${gap}`).decision, 'allow', gap);
    }
  }
});

test('receipt allows stop in dirty worktree without session code edits; fallback blocks otherwise', (t) => {
  const repo = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s-clean', repo);
  bash(tracker, 's-clean', repo, 'ls -la', passingBash);
  edit(tracker, 's-clean', repo, join(repo, 'README.md'));
  assert.equal(stop(tracker, 's-clean', repo, 'Done.').decision, 'allow');
  for (const session of ['', 's-unknown']) {
    const res = stop(tracker, session, repo, 'Done.');
    assert.equal(res.decision, 'block', `session=${session}`);
    assert.match(res.reason, /legacy\.go/);
  }
});

test('stale receipt rejects prose-only receipts and passes gaps or non-claims', (t) => {
  const repo = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s-stale', repo);
  edit(tracker, 's-stale', repo, 'app.go');
  for (const msg of ['Done. Ran `go test ./...`: passed.', 'All set; go test ./... passed', 'Fixed and ran make test: passed.']) {
    const res = stop(tracker, 's-stale', repo, msg);
    assert.equal(res.decision, 'block', msg);
    assert.match(res.reason, /app\.go/);
    assert.doesNotMatch(res.reason, /legacy\.go/);
  }
  for (const msg of ['NOT VERIFIED: app.go edited, tests not run.', 'I edited app.go; next I will look at the handler.']) {
    assert.equal(stop(tracker, 's-stale', repo, msg).decision, 'allow', msg);
  }
  for (const mode of ['ask', 'advisory']) {
    const res = stop(tracker, 's-stale', repo, 'Done.', { mode });
    assert.equal(res.decision, 'warn');
    assert.match(res.reason, /app\.go/);
  }
  assert.equal(evaluateStop({ sessionID: 's-stale', lastAssistantMessage: 'Done.', stopHookActive: true }, tracker).decision, 'allow');
  assert.equal(tracker.get('s-stale').verificationFresh, false);
});

test('fresh after passing gate, then stale after next edit naming only unverified files', (t) => {
  const repo = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s-fresh', repo);
  edit(tracker, 's-fresh', repo, 'app.go');
  bash(tracker, 's-fresh', repo, 'go test ./...', passingBash);
  const r = tracker.get('s-fresh');
  assert.equal(r.verificationFresh, true);
  assert.equal(r.lastGateCmd, 'go test ./...');
  assert.match(r.lastGateAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(stop(tracker, 's-fresh', repo, 'Done.').decision, 'allow');
  edit(tracker, 's-fresh', repo, 'other.ts');
  const res = stop(tracker, 's-fresh', repo, 'Done.');
  assert.equal(res.decision, 'block');
  assert.match(res.reason, /other\.ts/);
  assert.doesNotMatch(res.reason, /app\.go/);
  assert.deepEqual(tracker.get('s-fresh').modifiedCodeFiles, ['app.go', 'other.ts']);
});

test('failing or unproven shell results never mark the receipt fresh', (t) => {
  const cases = [
    ['exit_code 1', 'go test ./...', { stdout: '', exit_code: 1 }],
    ['exitCode 2', 'go test ./...', { stdout: '', exitCode: 2 }],
    ['is_error', 'go test ./...', { stdout: 'boom', is_error: true }],
    ['interrupted', 'go test ./...', { stdout: '', interrupted: true }],
    ['string exit code', 'go test ./...', 'Exit code: 1\nWall time: 2s\nOutput:\n--- FAIL: TestX'],
    ['FAIL marker', 'go test ./...', { stdout: '--- FAIL: TestX (0.00s)\nFAIL\tpkg\t0.1s', stderr: '' }],
    ['jest failed count', 'npx jest', { stdout: 'Tests: 2 failed, 10 passed', stderr: '' }],
    ['absent response', 'go test ./...', undefined],
    ['masked by or-true', 'go test ./... || true', passingBash],
    ['masked by trailing semicolon', 'go test ./...; echo done', passingBash],
    ['masked by pipe', 'go test ./... | tee /tmp/log', passingBash],
    ['backgrounded', 'go test ./... &', passingBash],
    ['not a runner', 'echo go test ./...', passingBash],
    ['go build only', 'go build ./...', passingBash],
    ['opencode metadata exit 1', 'go test ./...', { output: 'ok', metadata: { exit: 1, output: 'ok' } }],
  ];
  const repo = newDirtyRepo(t);
  for (const [name, cmd, response] of cases) {
    const tracker = createSessionReceiptTracker();
    edit(tracker, 's-fail', repo, 'app.go');
    bash(tracker, 's-fail', repo, cmd, response);
    assert.equal(tracker.get('s-fail').verificationFresh, false, name);
    assert.equal(stop(tracker, 's-fail', repo, 'Done.').decision, 'block', name);
  }
});

test('recognizes expanded runners and passing response shapes', (t) => {
  const cases = [
    ['go test ./...', { stdout: 'ok', exit_code: 0 }],
    ['go vet ./...', { stdout: '', exitCode: 0 }],
    ['go test ./...', 'Exit code: 0\nWall time: 1.2 seconds\nOutput:\nok  \tpkg\t0.2s'],
    ['go test ./...', { output: 'ok', metadata: { exit: 0, output: 'ok' } }],
    ...[
      'cd web && pnpm test', 'npm run test', 'npm test -- --watch=false', 'pnpm run test', 'yarn test', 'bun test',
      'npx jest --ci', 'npx vitest run', 'npx playwright test', 'vitest run', 'jest', 'pytest -q', 'uv run pytest',
      'poetry run pytest tests/', 'python3 -m pytest', 'cargo test', 'cargo check', './gradlew test', 'gradlew check',
      'mvn test', 'dotnet test', 'mix test', 'bundle exec rspec', 'rspec spec/models', 'rails test', 'turbo test',
      'turbo run test', 'just test', 'bazel test //...', 'make test', 'scripts/validate.sh', 'bash scripts/validate.sh',
      'node --test extras/x.test.mjs', 'archlint .', 'timeout 300 go test ./...',
      'set -euo pipefail; go test ./... | tee /tmp/log', 'set -e; go test ./...; echo done', 'bash -c "go test ./..."',
    ].map((cmd) => [cmd, passingBash]),
  ];
  const repo = newDirtyRepo(t);
  for (const [cmd, response] of cases) {
    const tracker = createSessionReceiptTracker();
    edit(tracker, 's-run', repo, 'app.go');
    bash(tracker, 's-run', repo, cmd, response);
    const r = tracker.get('s-run');
    assert.equal(r.verificationFresh, true, cmd);
    assert.equal(r.lastGateCmd, cmd);
  }
});

test('recognizes blueprint.json gates from cwd', (t) => {
  const repo = newDirtyRepo(t);
  writeFileSync(
    join(repo, 'blueprint.json'),
    '{"gates":{"lint":["go","run","./scripts/cmd/maintainer","validate"],"e2e":"./ci/e2e.sh --fast"}}',
  );
  const tracker = createSessionReceiptTracker();
  edit(tracker, 's-bp', repo, 'app.go');
  bash(tracker, 's-bp', repo, 'go run ./scripts/cmd/other', passingBash);
  assert.equal(tracker.get('s-bp').verificationFresh, false);
  bash(tracker, 's-bp', repo, 'go run ./scripts/cmd/maintainer validate', passingBash);
  assert.equal(tracker.get('s-bp').verificationFresh, true);
  edit(tracker, 's-bp', repo, 'app.go');
  bash(tracker, 's-bp', repo, './ci/e2e.sh --fast', passingBash);
  assert.equal(tracker.get('s-bp').verificationFresh, true);
});

test('extracts apply_patch paths, records code files only, relativizes absolute paths', (t) => {
  const repo = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.record({
    sessionID: 's-patch',
    cwd: repo,
    tool: 'apply_patch',
    args: {
      patchText:
        '*** Begin Patch\n*** Update File: pkg/a.go\n@@\n-x\n+y\n*** Add File: docs/notes.md\n+hi\n*** Update File: web/old.ts\n*** Move to: web/new.ts\n@@\n-a\n+b\n*** End Patch',
    },
  });
  const got = tracker.get('s-patch').modifiedCodeFiles;
  for (const want of ['pkg/a.go', 'web/old.ts', 'web/new.ts']) assert.ok(got.includes(want), `${want} in ${got}`);
  assert.ok(!got.some((p) => p.includes('notes.md')));
  tracker.record({ sessionID: 's-patch', cwd: repo, tool: 'Write', args: { path: join(repo, 'cmd/main.py'), content: 'print(1)\n' } });
  assert.ok(tracker.get('s-patch').modifiedCodeFiles.includes('cmd/main.py'));
});

test('evaluateStop accepts a plain receipt object (snake or camel case) for parity corpora', (t) => {
  const repo = scratchDir(t);
  execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'ignore' });
  const stale = {
    baseline_captured: true,
    baseline_cwd: repo,
    modified_code_files: ['app.go'],
    unverified_code_files: ['app.go'],
    verification_fresh: false,
  };
  assert.equal(evaluateStop({ cwd: repo, lastAssistantMessage: 'Done.' }, stale).decision, 'block');
  assert.equal(evaluateStop({ cwd: repo, lastAssistantMessage: 'Done.' }, { ...stale, verification_fresh: true }).decision, 'allow');
  assert.equal(
    evaluateStop(
      { cwd: repo, lastAssistantMessage: 'Done.' },
      { baselineCaptured: true, baselineCwd: repo, modifiedCodeFiles: [], verificationFresh: false },
    ).decision,
    'allow',
  );
});

test('fallback mode recognizes modern runner receipts and rejects hedged prose', () => {
  const dirty = { dirtyCodeFiles: ['legacy.go'] };
  for (const msg of [
    'Done. Ran `pnpm test`: passed.', 'Done. Ran `uv run pytest`: passed.', 'Done. Ran `poetry run pytest -q`: passed.',
    'Done. Ran `bundle exec rspec`: passed.', 'Done. Ran `./gradlew test`: passed.', 'Done. Ran `mvn test`: passed.',
    'Done. Ran `dotnet test`: passed.', 'Done. Ran `mix test`: passed.', 'Done. Ran `bun test`: passed.',
    'Done. Ran `yarn test`: passed.', 'Done. Ran `turbo run test`: passed.', 'Done. Ran `just test`: passed.',
    'Done. Ran `bazel test //...`: passed.', 'Done. Ran `npx jest`: passed.', 'Done. Ran `npx playwright test`: passed.',
    'Done. Ran `cargo check`: passed.', 'Done. Ran `go vet ./...`: passed.', 'Done. Ran `archlint .`: passed.',
    'Done. Ran `scripts/validate.sh`: passed.', 'Done. Ran `rails test`: passed.',
  ]) {
    assert.equal(evaluateStop({ ...dirty, lastAssistantMessage: msg }, undefined).decision, 'allow', msg);
  }
  for (const msg of ['Fixed. Please run `pnpm test` to confirm it passed.', 'Done. pnpm test might pass.']) {
    assert.equal(evaluateStop({ ...dirty, lastAssistantMessage: msg }, undefined).decision, 'block', msg);
  }
  assert.equal(evaluateStop({ dirtyCodeFiles: [], lastAssistantMessage: 'Done.' }, undefined).decision, 'allow');
});

test('bashSucceeded and runsVerification match Go edge cases', () => {
  assert.equal(bashSucceeded(null), false);
  assert.equal(bashSucceeded(undefined), false);
  assert.equal(bashSucceeded(''), false);
  assert.equal(bashSucceeded('   \n\t  '), false);
  assert.equal(bashSucceeded({}), false);
  assert.equal(bashSucceeded({ stdout: '', stderr: '' }), false);
  assert.equal(bashSucceeded({ output: '   ' }), false);
  assert.equal(bashSucceeded({ success: false }), false);
  assert.equal(bashSucceeded({ error: 'boom' }), false);
  assert.equal(bashSucceeded({ exit_code: '0' }), true);
  assert.equal(bashSucceeded({ exit_code: 0.5 }), false);
  assert.equal(bashSucceeded({ status: 0 }), true);
  assert.equal(bashSucceeded({ status: 1 }), false);
  assert.equal(bashSucceeded({ metadata: { exit: 0 } }), true);
  assert.equal(bashSucceeded({ metadata: { exit: 1 } }), false);
  assert.equal(bashSucceeded({ stdout: 'all good' }), true);
  assert.equal(runsVerification('go test ./... && echo ok', []), true);
  assert.equal(runsVerification('false || go test ./...', []), false);
  assert.equal(runsVerification('go test ./... 2>&1', []), true);
  // F1: chronological set -e/+e and set -o/+o pipefail + ambiguous control flow
  assert.equal(runsVerification('set -e; false && go test ./...; true', []), false);
  assert.equal(runsVerification('set -e; go test ./... && echo ok; true', []), false);
  assert.equal(runsVerification('set -e; set +e; go test ./...; true', []), false);
  assert.equal(runsVerification('set -o pipefail; set +o pipefail; go test ./... | tee log', []), false);
  assert.equal(runsVerification('set +e; (set -e); go test ./...; true', []), false);
  assert.equal(runsVerification('(set -o pipefail); go test ./... | tee log', []), false);
  // F1: a gate inside a subshell is never credited.
  assert.equal(runsVerification('set -e; (set +e; go test ./...; true)', []), false);
  assert.equal(runsVerification('(go test ./...)', []), false);
  assert.equal(runsVerification('set -e; set +e; set -e; go test ./...; echo ok', []), true);
  assert.equal(runsVerification('set -o pipefail; set +o pipefail; set -o pipefail; go test ./... | tee log', []), true);
});

test('F2: baseline tracks shell-written code and pre-existing dirty edits while ignoring untouched dirt', (t) => {
  const repo = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  // A pre-execution hook captures the baseline containing legacy.go.
  tracker.ensureBaseline('s-base', repo);
  bash(tracker, 's-base', repo, 'ls -la', passingBash);
  const initial = tracker.get('s-base');
  assert.equal(initial.baselineCaptured, true);
  assert.ok(initial.baselineDirtyFiles['legacy.go'], 'legacy.go fingerprinted in baseline');
  assert.equal(stop(tracker, 's-base', repo, 'Done.').decision, 'allow');

  // Shell command creates a new code file: receipt becomes stale.
  writeFileSync(join(repo, 'shell_gen.go'), 'package app\nfunc Gen() {}\n');
  bash(tracker, 's-base', repo, 'printf "package app" > shell_gen.go', passingBash);
  assert.deepEqual(tracker.get('s-base').modifiedCodeFiles, ['shell_gen.go']);
  assert.equal(tracker.get('s-base').verificationFresh, false);
  const staleRes = stop(tracker, 's-base', repo, 'Done.');
  assert.equal(staleRes.decision, 'block');
  assert.match(staleRes.reason, /shell_gen\.go/);
  assert.doesNotMatch(staleRes.reason, /legacy\.go/);

  // Same bash call modifies code AND runs a gate: must NOT mark fresh.
  writeFileSync(join(repo, 'shell_gen.go'), 'package app\nfunc Gen() int { return 1 }\n');
  bash(tracker, 's-base', repo, 'echo edit > shell_gen.go && go test ./...', passingBash);
  assert.equal(tracker.get('s-base').verificationFresh, false);
  assert.equal(stop(tracker, 's-base', repo, 'Done.').decision, 'block');

  // Clean passing gate with no further code edits marks receipt fresh.
  bash(tracker, 's-base', repo, 'go test ./...', passingBash);
  assert.equal(tracker.get('s-base').verificationFresh, true);
  assert.equal(stop(tracker, 's-base', repo, 'Done.').decision, 'allow');

  // Modifying pre-existing dirty legacy.go after the gate marks receipt stale at stop time.
  writeFileSync(join(repo, 'legacy.go'), 'package app\n// modified during session\n');
  const legacyRes = stop(tracker, 's-base', repo, 'Done.');
  assert.equal(legacyRes.decision, 'block');
  assert.match(legacyRes.reason, /legacy\.go/);
});

test('F2: empty receipt without captured baseline falls back to git-dirty state', (t) => {
  const repo = newDirtyRepo(t);
  const nonGit = scratchDir(t);
  const tracker = createSessionReceiptTracker();
  bash(tracker, 's-nobase', nonGit, 'ls -la', passingBash);
  assert.equal(tracker.get('s-nobase').baselineCaptured, false);
  const res = stop(tracker, 's-nobase', repo, 'Done.');
  assert.equal(res.decision, 'block');
  assert.match(res.reason, /legacy\.go/);
});

test('F2: non-empty receipt without captured baseline always falls back to git-dirty state', (t) => {
  const repo = newDirtyRepo(t);
  const receipt = {
    baselineCaptured: false,
    modifiedCodeFiles: ['app.go'],
    unverifiedCodeFiles: [],
    verificationFresh: true,
  };
  const res = evaluateStop({ cwd: repo, lastAssistantMessage: 'Done.' }, receipt);
  assert.equal(res.decision, 'block');
  assert.match(res.reason, /legacy\.go/);
});

test('F2: reverted or deleted dirty file after a passing gate invalidates freshness', (t) => {
  const repo = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s-rev', repo);
  const foo = join(repo, 'foo.go');
  writeFileSync(foo, 'package app\nfunc Foo() {}\n');
  bash(tracker, 's-rev', repo, 'echo write', passingBash);
  bash(tracker, 's-rev', repo, 'go test ./...', passingBash);
  assert.equal(stop(tracker, 's-rev', repo, 'Done.').decision, 'allow');

  // Remove foo.go after the gate: bidirectional diffDirty must detect it.
  unlinkSync(foo);
  const res = stop(tracker, 's-rev', repo, 'Done.');
  assert.equal(res.decision, 'block');
  assert.match(res.reason, /foo\.go/);
});

test('F2: non-git dir -> ensureBaseline -> git init + write main.go -> record -> Stop blocks', (t) => {
  const dir = scratchDir(t);
  const tracker = createSessionReceiptTracker();
  // Pre-execution baseline capture fails in a non-git directory.
  assert.equal(tracker.ensureBaseline('s-gitinit', dir), undefined);
  // Tool initializes git and writes main.go.
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { env: gitEnv });
  writeFileSync(join(dir, 'main.go'), 'package main\n');
  // Post-tool record must NOT capture post-tool dirt as pre-existing baseline.
  const rec = bash(tracker, 's-gitinit', dir, 'git init && echo "package main" > main.go', passingBash);
  assert.equal(rec.baselineCaptured, false);
  const res = stop(tracker, 's-gitinit', dir, 'Done.');
  assert.equal(res.decision, 'block');
  assert.match(res.reason, /main\.go/);
});

test('baseline anchors absolute edit paths even without a tool cwd', (t) => {
  const cwd = newDirtyRepo(t);
  const tracker = createSessionReceiptTracker();
  tracker.ensureBaseline('s', cwd);
  for (const file of [join(cwd, '..', 'scratch.go'), join(cwd, 'api', 'app.go')]) {
    tracker.record({ sessionID: 's', tool: 'Edit', args: {file_path: file} });
  }
  assert.deepEqual(tracker.get('s').modifiedCodeFiles, ['api/app.go']);
  assert.equal(stop(tracker,'s',cwd,'Done.').decision, 'block');
});

test('non-string cwd is treated as unknown: record does not throw and still records edits', () => {
  for (const [label, cwd] of [['object', { path: '/repo' }], ['number', 42], ['undefined', undefined], ['empty', '']]) {
    const tracker = createSessionReceiptTracker();
    const sid = `s-cwd-${label}`;
    assert.equal(tracker.ensureBaseline(sid, cwd), undefined, label);
    const r1 = edit(tracker, sid, cwd, '/repo/main.go');
    assert.deepEqual(r1.modifiedCodeFiles, ['/repo/main.go'], label);
    assert.equal(r1.verificationFresh, false, label);
    assert.equal(bash(tracker, sid, cwd, 'go test ./...', { output: 'ok', metadata: { exit: 0 } }).verificationFresh, true, label);
    const r2 = edit(tracker, sid, cwd, 'dir\\other.go');
    assert.equal(r2.verificationFresh, false, label);
    assert.deepEqual(r2.unverifiedCodeFiles, ['dir/other.go'], label);
  }
});

test('valid string cwd: edit after a passing gate invalidates the pass and keeps relative paths', (t) => {
  const repo = scratchDir(t);
  const tracker = createSessionReceiptTracker();
  edit(tracker, 's-str', repo, join(repo, 'main.go'));
  assert.equal(bash(tracker, 's-str', repo, 'go test ./...', passingBash).verificationFresh, true);
  const r = edit(tracker, 's-str', repo, join(repo, 'pkg', 'b.go'));
  assert.equal(r.verificationFresh, false);
  assert.deepEqual(r.unverifiedCodeFiles, ['pkg/b.go']);
  assert.deepEqual(r.modifiedCodeFiles, ['main.go', 'pkg/b.go']);
});

test('shell gate with missing response never marks verification fresh', (t) => {
  const repo = scratchDir(t);
  const tracker = createSessionReceiptTracker();
  edit(tracker, 's-noresp', repo, join(repo, 'main.go'));
  for (const response of [undefined, null, {}, '']) {
    assert.equal(bash(tracker, 's-noresp', repo, 'go test ./...', response).verificationFresh, false, JSON.stringify(response));
  }
  assert.equal(tracker.record({ sessionID: 's-noresp', cwd: repo, tool: 'Bash', args: { command: 'go test ./...' } }).verificationFresh, false);
});
