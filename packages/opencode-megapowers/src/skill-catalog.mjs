import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { BRAND_NAME } from './enforce/brand.mjs';

/**
 * Discovers installed skill directories without relying on hardcoded machine paths.
 * Checks explicit `skillPaths`, standard XDG/Claude/Codex install locations under `home`,
 * and an optional `workspaceDir`.
 */
export function discoverSkillCatalog({
  skillPaths = [],
  home = homedir(),
  workspaceDir = '',
  exists = existsSync,
} = {}) {
  const candidates = [];
  for (const p of skillPaths) {
    if (typeof p === 'string' && p.trim()) candidates.push(resolve(p.trim()));
  }
  if (workspaceDir) {
    candidates.push(join(workspaceDir, 'plugins', BRAND_NAME, 'skills'));
  }
  if (home) {
    candidates.push(join(home, '.config', BRAND_NAME, 'skills'));
    candidates.push(join(home, '.config', 'opencode', 'skills', BRAND_NAME));
    candidates.push(join(home, '.claude', 'plugins', 'marketplaces', BRAND_NAME, 'plugins', BRAND_NAME, 'skills'));
  }

  const discovered = [];
  const seen = new Set();
  for (const dir of candidates) {
    if (seen.has(dir) || !exists(dir)) continue;
    const indexPath = join(dir, 'index.json');
    if (exists(indexPath)) {
      try {
        const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
        if (parsed && Array.isArray(parsed.skills) && parsed.skills.length > 0) {
          seen.add(dir);
          discovered.push({
            dir,
            indexPath,
            skills: parsed.skills.map((s) => s.name).filter(Boolean),
          });
          continue;
        }
      } catch {
        // Fall through to directory scan.
      }
    }
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      const skills = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.') && exists(join(dir, e.name, 'SKILL.md')))
        .map((e) => e.name)
        .sort();
      if (skills.length > 0) {
        seen.add(dir);
        discovered.push({ dir, indexPath: null, skills });
      }
    } catch {
      // Ignore unreadable candidate directories.
    }
  }
  return discovered;
}

/**
 * Registers discovered skill directories with an OpenCode V2 context when the
 * host exposes a skill registration hook or config list. Never throws if the
 * host does not support programmatic skill registration.
 */
export async function registerSkillCatalog(ctx, opts = {}) {
  const catalogs = discoverSkillCatalog({
    skillPaths: opts.skillPaths,
    home: opts.home,
    workspaceDir: opts.workspaceDir || ctx?.directory || '',
    exists: opts.exists,
  });
  const registered = [];
  for (const cat of catalogs) {
    if (typeof ctx?.skills?.registerDir === 'function') {
      await ctx.skills.registerDir(cat.dir);
      registered.push(cat.dir);
    } else if (typeof ctx?.skills?.addPath === 'function') {
      await ctx.skills.addPath(cat.dir);
      registered.push(cat.dir);
    } else if (Array.isArray(ctx?.config?.skills?.paths)) {
      if (!ctx.config.skills.paths.includes(cat.dir)) {
        ctx.config.skills.paths.push(cat.dir);
      }
      registered.push(cat.dir);
    }
  }
  return { catalogs, registered };
}
