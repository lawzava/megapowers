import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MEGAPOWERS_A_ANCHOR,
  createMegapowersEnforcePlugin,
  inspectCompletionClaim,
  inspectEditContent,
  inspectShellCommand,
} from './megapowers-enforce.mjs';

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
