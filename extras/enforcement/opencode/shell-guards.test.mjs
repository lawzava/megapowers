import assert from 'node:assert/strict';
import test from 'node:test';

import { inspectShellCommand } from './megapowers-enforce.mjs';
import { BRAND_NAME } from './brand.mjs';
import { inspectSessionGuards } from './shell-guards.mjs';

test('eval of one quoted argument has the same guards as the direct command', () => {
  for (const cmd of ['git commit --no-verify -m x', 'sleep 10', 'git push --force origin main', 'git status', 'echo sleep 10']) {
    for (const quote of ["'", '"']) {
      assert.equal(inspectShellCommand(`eval ${quote}${cmd}${quote}`).blocked, inspectShellCommand(cmd).blocked, cmd);
    }
  }
});

// Cases mirror extras/enforcement/cmd/megapowers-enforce/shell_guards_test.go.
const bypassCases = [
  ['commit --no-verify', 'git commit --no-verify -m fix', true],
  ['commit --no-gpg-sign', 'git commit --no-gpg-sign -m fix', true],
  ['commit short -n', 'git commit -n -m fix', true],
  ['commit combined -anm', 'git commit -anm "fix"', true],
  ['push --no-verify', 'git push --no-verify origin feature', true],
  ['merge --no-verify', 'git merge --no-verify feature', true],
  ['rebase --no-gpg-sign', 'git rebase --no-gpg-sign main', true],
  ['git -C commit --no-verify', 'git -C /repo commit --no-verify -m x', true],
  ['git -c core.hooksPath', 'git -c core.hooksPath=/dev/null commit -m x', true],
  ['HUSKY=0 prefix', 'HUSKY=0 git commit -m fix', true],
  ['LEFTHOOK=0 prefix', 'LEFTHOOK=0 git push origin feature', true],
  ['HUSKY_SKIP_HOOKS=1 prefix', 'HUSKY_SKIP_HOOKS=1 git commit -m fix', true],
  ['env HUSKY=0 prefix', 'env HUSKY=0 git commit -m fix', true],
  ['export HUSKY=0', 'export HUSKY=0 && git commit -m fix', true],
  ['nested sh -c', 'sh -c "git commit --no-verify -m x"', true],
  ['nested bash -c', "bash -c 'git commit -n -m x'", true],
  ['chained after test', 'go test ./... && git commit --no-verify -m x', true],
  ['git status', 'git status --short', false],
  ['echo quoted flag', 'echo "--no-verify"', false],
  ['grep for flag', 'grep -rn -- "--no-verify" .', false],
  ['log grep flag value', 'git log --grep=--no-verify', false],
  ['commit message mentions flag', 'git commit -m "docs: explain --no-verify policy"', false],
  ['commit message value -n', 'git commit -m -n', false],
  ['push dry-run -n', 'git push -n origin feature', false],
  ['heredoc body', "cat <<'EOF'\ngit commit --no-verify -m x\nEOF\n", false],
  ['HUSKY=1 is fine', 'HUSKY=1 git commit -m fix', false],
  ['plain signed commit', 'git commit -S -m fix', false],
  ['approved push', 'git push origin feature', false],
];

const sleepCases = [
  ['bare sleep', 'sleep 6', true],
  ['sleep then chain', 'sleep 30 && curl http://127.0.0.1:8080/health', true],
  ['sleep then semicolon', 'sleep 10; echo done', true],
  ['sleep seconds suffix', 'sleep 6s', true],
  ['sleep minutes suffix', 'sleep 1m', true],
  ['sleep fractional over limit', 'sleep 5.5', true],
  ['sleep fractional minutes', 'sleep 0.1m', true],
  ['sleep operands add up', 'sleep 3 3', true],
  ['short sleep at limit', 'sleep 5', false],
  ['short sleep suffix', 'sleep 5s', false],
  ['short sleep fractional', 'sleep 0.5', false],
  ['short sleep then chain', 'sleep 2 && curl http://127.0.0.1:8080/health', false],
  ['short sleep then long sleep', 'sleep 1; sleep 60', true],
  ['sleep variable', 'sleep $DELAY', true],
  ['sleep infinity', 'sleep infinity', true],
  ['after cd', 'cd /tmp && sleep 20', true],
  ['timeout wrapper', 'timeout 60 sleep 50', true],
  ['nested bash -c', 'bash -c "sleep 50"', true],
  ['redirect not background', 'sleep 50 2>&1', true],
  ['zero sleep', 'sleep 0', false],
  ['zero seconds', 'sleep 0s', false],
  ['backgrounded', 'sleep 50 &', false],
  ['backgrounded then wait', 'sleep 50 & echo started', false],
  ['backgrounded subshell', '(sleep 50; kill $PID) &', false],
  ['bounded for poll loop', 'for i in $(seq 1 30); do curl -sf http://127.0.0.1:8080/ && break; sleep 20; done', false],
  ['bounded while poll loop', 'while ! curl -sf http://127.0.0.1:8080/; do sleep 10; done', false],
  ['bounded until poll loop', 'until test -f ready; do sleep 10; done', false],
  ['echo text', 'echo "sleep 50"', false],
  ['heredoc body', "cat <<'EOF'\nsleep 50\nEOF\n", false],
  ['no sleep', 'go test ./... 2>&1 | tee /tmp/log', false],
];

test('BRAND_NAME is centralized', () => {
  assert.equal(BRAND_NAME, 'megapowers');
});

for (const [name, cmd, block] of bypassCases) {
  test(`bypass guard: ${name}`, () => {
    const res = inspectShellCommand(cmd, { allowExternal: true });
    assert.equal(res.blocked, block, `cmd=${JSON.stringify(cmd)} reason=${res.reason}`);
    if (block) {
      assert.match(res.reason, /bypass/);
      assert.match(res.reason, /MEGAPOWERS_ENFORCE_ALLOW_EXTERNAL does not/);
    }
  });
}

for (const [name, cmd, block] of sleepCases) {
  test(`sleep guard: ${name}`, () => {
    const res = inspectShellCommand(cmd, { allowExternal: true });
    assert.equal(res.blocked, block, `cmd=${JSON.stringify(cmd)} reason=${res.reason}`);
    if (block) {
      assert.match(res.reason, /Use bounded event waits or background watchers instead of foreground sleep/);
    }
  });
}

test('session guards run regardless of allowExternal and keep external check otherwise', () => {
  assert.equal(inspectSessionGuards('git status'), '');
  assert.match(inspectSessionGuards('git commit --no-verify -m x'), /hook or signing bypass/);
  assert.equal(inspectShellCommand('git commit --no-verify -m x').blocked, true);
  assert.equal(inspectShellCommand('git push --force origin main').blocked, true);
  assert.equal(inspectShellCommand('git push origin main', { allowExternal: true }).blocked, false);
});
