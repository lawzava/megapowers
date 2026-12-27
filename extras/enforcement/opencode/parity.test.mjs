import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createMegapowersEnforcePlugin, evaluateStop } from './megapowers-enforce.mjs';

// Runs the shared golden corpus. The Go runtime runs the same file in
// extras/enforcement/cmd/megapowers-enforce/parity_test.go.
const corpusPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'enforce-parity.jsonl');

function loadCorpus() {
  const cases = [];
  const seen = new Set();
  readFileSync(corpusPath, 'utf8')
    .split('\n')
    .forEach((line, idx) => {
      const text = line.trim();
      if (!text) return;
      const c = JSON.parse(text);
      if (!c.id || seen.has(c.id)) throw new Error(`line ${idx + 1}: missing or duplicate id ${c.id}`);
      seen.add(c.id);
      cases.push(c);
    });
  return cases;
}

async function runToolGuard(tool, args, allowExternal) {
  const plugin = createMegapowersEnforcePlugin({ allowExternal });
  try {
    await plugin['tool.execute.before']({ tool, callID: 'parity' }, { args });
    return { blocked: false, reason: '' };
  } catch (err) {
    return { blocked: true, reason: String(err?.message || err) };
  }
}

async function evaluate(c, t) {
  switch (c.kind) {
    case 'shell':
      return runToolGuard('bash', { command: c.input.command, background: c.input.background }, Boolean(c.options?.allow_external));
    case 'edit':
      return runToolGuard(String(c.input.tool_name).toLowerCase(), c.input.tool_input, false);
    case 'stop': {
      let receipt = c.input.receipt;
      let cwd;
      if (receipt) {
        // Mirror parity_test.go: a trusted receipt requires a captured baseline in a real repo.
        cwd = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'mp-parity-'));
        t.after(() => rmSync(cwd, { recursive: true, force: true }));
        execFileSync('git', ['-C', cwd, 'init', '-q'], { stdio: 'ignore' });
        receipt = { baseline_captured: true, baseline_cwd: cwd, ...receipt };
      }
      const res = evaluateStop(
        {
          sessionID: `parity-${c.id}`,
          cwd,
          lastAssistantMessage: c.input.last_assistant_message,
          dirtyCodeFiles: c.input.dirty_code_files ?? [],
        },
        receipt,
      );
      return { blocked: res.decision === 'block', reason: res.reason };
    }
    default:
      throw new Error(`unknown kind ${c.kind}`);
  }
}

const cases = loadCorpus();

test('parity corpus covers every kind with at least 35 cases', () => {
  assert.ok(cases.length >= 35, `corpus has ${cases.length} cases`);
  for (const kind of ['shell', 'edit', 'stop']) {
    assert.ok(
      cases.some((c) => c.kind === kind),
      `no ${kind} cases`,
    );
  }
});

for (const c of cases) {
  test(`parity: ${c.id}`, async (t) => {
    const res = await evaluate(c, t);
    assert.equal(res.blocked, c.expected.blocked, `blocked mismatch; reason: ${res.reason}`);
    if (c.expected.category) {
      assert.ok(res.reason.includes(c.expected.category), `reason ${JSON.stringify(res.reason)} lacks ${c.expected.category}`);
    }
  });
}
