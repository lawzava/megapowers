import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createSessionReceiptTracker, evaluateStop } from './session-receipt.mjs';

const sequences = JSON.parse(readFileSync(new URL('../fixtures/receipt-sequences.json', import.meta.url), 'utf8'));
assert.ok(sequences.length >= 5);
for (const { id, blueprint, steps } of sequences) {
  test(`receipt sequence: ${id}`, (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'mp-sequence-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    execFileSync('git', ['-C', cwd, 'init', '-q']);
    for (const dir of ['a','b']) mkdirSync(join(cwd,dir));
    if (blueprint) writeFileSync(join(cwd, 'blueprint.json'), JSON.stringify(blueprint));
    const tracker = createSessionReceiptTracker();
    const session = { cwd, sessionID: id };
    tracker.ensureBaseline(id, cwd);
    for (const [i, step] of steps.entries()) {
      if (step.blueprint) writeFileSync(join(cwd, 'blueprint.json'), JSON.stringify(step.blueprint));
      if (step.edit) tracker.record({ ...session, tool: 'Edit', args: { file_path: step.edit } });
      if (step.command) {
        assert.ok(Number.isInteger(step.exit));
        tracker.record({ ...session, tool: 'Bash', args: { command: step.command }, response: { exit_code: step.exit } });
      }
      const result = evaluateStop({ ...session, lastAssistantMessage: step.message ?? 'Done.' }, tracker);
      assert.equal(result.decision, step.decision, `step ${i}: ${result.decision} ${result.reason || ''}`);
    }
  });
}
