import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const BRAND_SLUG = 'megapowers';
export const CLI_NAME = 'megapowers';

export const PLATFORM_PACKAGES = {
  'darwin-arm64': `@${BRAND_SLUG}/cli-darwin-arm64`,
  'darwin-x64': `@${BRAND_SLUG}/cli-darwin-x64`,
  'linux-arm64': `@${BRAND_SLUG}/cli-linux-arm64`,
  'linux-x64': `@${BRAND_SLUG}/cli-linux-x64`,
  'win32-x64': `@${BRAND_SLUG}/cli-win32-x64`,
};

export function resolveBinary({
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  home = homedir(),
  requireFn = createRequire(import.meta.url),
  exists = existsSync,
} = {}) {
  const overrideKey = `${BRAND_SLUG.toUpperCase()}_BIN`;
  const override = env?.[overrideKey];
  if (typeof override === 'string' && override.trim() && exists(override.trim())) {
    return override.trim();
  }

  const exeName = platform === 'win32' ? `${CLI_NAME}.exe` : CLI_NAME;
  const key = `${platform}-${arch}`;
  const pkg = PLATFORM_PACKAGES[key];
  if (pkg) {
    try {
      const candidate = requireFn.resolve(`${pkg}/bin/${exeName}`);
      if (exists(candidate)) return candidate;
    } catch {
      // Optional dependency not installed for this platform; try local install path.
    }
  }

  const localInstalled = join(home, '.config', BRAND_SLUG, 'bin', exeName);
  if (exists(localInstalled)) {
    return localInstalled;
  }
  return null;
}

export function runCLI(argv = process.argv.slice(2), opts = {}) {
  const bin = resolveBinary(opts);
  if (!bin) {
    const key = `${opts.platform || process.platform}-${opts.arch || process.arch}`;
    const pkg = PLATFORM_PACKAGES[key] || `@${BRAND_SLUG}/cli-${key}`;
    const msg =
      `${CLI_NAME}: native binary not found for ${key} (expected optional package ${pkg} or ~/.config/${BRAND_SLUG}/bin/${CLI_NAME}).\n` +
      `Install from source with Go: go install github.com/lawzava/megapowers/cmd/${CLI_NAME}@latest\n`;
    if (opts.stderr) opts.stderr.write(msg);
    else process.stderr.write(msg);
    return 1;
  }
  const child = spawnSync(bin, argv, { stdio: opts.stdio || 'inherit', env: opts.env || process.env });
  if (child.error) {
    const msg = `${CLI_NAME}: failed to execute ${bin}: ${child.error.message}\n`;
    if (opts.stderr) opts.stderr.write(msg);
    else process.stderr.write(msg);
    return 1;
  }
  return typeof child.status === 'number' ? child.status : 1;
}
