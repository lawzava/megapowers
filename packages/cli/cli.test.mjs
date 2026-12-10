import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { resolveBinary, runCLI } from './lib/launcher.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');

test('packages/cli/package.json stays synced with extras/brand.json and plugin version', () => {
  const brand = JSON.parse(readFileSync(join(REPO_ROOT, 'extras', 'brand.json'), 'utf8'));
  const plugin = JSON.parse(readFileSync(join(REPO_ROOT, 'plugins', 'megapowers', '.claude-plugin', 'plugin.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(HERE, 'package.json'), 'utf8'));
  assert.equal(pkg.name, brand.npm_package);
  assert.equal(pkg.version, plugin.version);
  assert.equal(pkg.bin[brand.cli], `./bin/${brand.cli}.mjs`);
  assert.ok(pkg.files.includes('lib/'), 'package.json files must include lib/');
  for (const target of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']) {
    const dep = `@${brand.slug}/cli-${target}`;
    assert.equal(pkg.optionalDependencies[dep], plugin.version, `missing optionalDependency ${dep}`);
  }
});

test('resolveBinary checks env override, optional dependency, then ~/.config/<brand>/bin', () => {
  const fake = '/abs/bin/megapowers';
  assert.equal(
    resolveBinary({
      env: { MEGAPOWERS_BIN: fake },
      exists: (p) => p === fake,
      requireFn: { resolve: () => { throw new Error('nope'); } },
    }),
    fake,
  );

  const fakeHome = '/var/tmp/mp-fake-home';
  const optBin = '/node_modules/@megapowers/cli-linux-x64/bin/megapowers';
  assert.equal(
    resolveBinary({
      platform: 'linux',
      arch: 'x64',
      env: {},
      home: fakeHome,
      exists: (p) => p === optBin,
      requireFn: { resolve: () => optBin },
    }),
    optBin,
  );

  const localBin = `${fakeHome}/.config/megapowers/bin/megapowers`;
  assert.equal(
    resolveBinary({
      platform: 'linux',
      arch: 'x64',
      env: {},
      home: fakeHome,
      exists: (p) => p === localBin,
      requireFn: { resolve: () => { throw new Error('missing'); } },
    }),
    localBin,
  );
});

test('runCLI spawns resolved binary and propagates exit code', (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'mp-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'megapowers');
  writeFileSync(bin, '#!/bin/sh\nexit "$1"\n');
  chmodSync(bin, 0o755);

  assert.equal(runCLI(['0'], { env: { ...process.env, MEGAPOWERS_BIN: bin }, stdio: 'ignore' }), 0);
  assert.equal(runCLI(['3'], { env: { ...process.env, MEGAPOWERS_BIN: bin }, stdio: 'ignore' }), 3);

  let errText = '';
  const code = runCLI(['--help'], {
    platform: 'linux',
    arch: 'x64',
    env: {},
    home: dir,
    exists: () => false,
    requireFn: { resolve: () => { throw new Error('missing'); } },
    stderr: { write: (s) => { errText += s; } },
  });
  assert.equal(code, 1);
  assert.match(errText, /native binary not found/);
});

test('F1: bin/megapowers.mjs runs even when invoked through a symlink (npm bin layout)', (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'mp-cli-symlink-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fakeNative = join(dir, 'fake-native');
  writeFileSync(fakeNative, '#!/bin/sh\nprintf "INVOKED:%s\\n" "$*"\n');
  chmodSync(fakeNative, 0o755);

  const link = join(dir, 'megapowers-link');
  symlinkSync(join(HERE, 'bin', 'megapowers.mjs'), link);

  const out = execFileSync(process.execPath, [link, 'init', '--dry-run'], {
    env: { ...process.env, MEGAPOWERS_BIN: fakeNative },
    encoding: 'utf8',
  });
  assert.equal(out.trim(), 'INVOKED:init --dry-run');
});
