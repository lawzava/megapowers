import { BRAND_NAME } from './enforce/brand.mjs';
import { createMegapowersEnforceV2Plugin } from './enforce/megapowers-enforce.mjs';
import { createSessionReceiptTracker, evaluateStop } from './enforce/session-receipt.mjs';
import { createRunawayGuard } from './runaway-guard.mjs';
import { registerSkillCatalog } from './skill-catalog.mjs';

export const PACKAGE_ID = `opencode-${BRAND_NAME}`;
export const PLUGIN_ID = `${BRAND_NAME}.opencode`;

const BASE_OPTION_KEYS = new Set(['enabled', 'mode', 'shell', 'barGuard', 'compaction', 'allowExternal']);
const WRAPPER_OPTION_KEYS = new Set([
  'runawayGuard',
  'turnEndReceipt',
  'autoRegisterSkills',
  'maxIdenticalCalls',
  'maxConsecutiveFailures',
  'skillPaths',
]);
const VALID_MODES = new Set(['ask', 'block', 'advisory']);
const ADVISORY_KEY = `${BRAND_NAME}.opencode.advisory`;
const ADVISORY_TIMEOUT_MS = 1000;

function parseBoolOpt(raw, key, defaultValue) {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'boolean') {
    throw new TypeError(`${PLUGIN_ID}: option "${key}" must be a boolean`);
  }
  return raw;
}

function parsePositiveInt(raw, key, defaultValue) {
  if (raw === undefined) return defaultValue;
  if (!Number.isInteger(raw) || raw < 1) {
    throw new TypeError(`${PLUGIN_ID}: option "${key}" must be a positive integer`);
  }
  return raw;
}

function resolveOptions(defaultOptions, ctxOptions) {
  if (defaultOptions !== undefined && (typeof defaultOptions !== 'object' || defaultOptions === null || Array.isArray(defaultOptions))) {
    throw new TypeError(`${PLUGIN_ID}: default options must be an object`);
  }
  if (ctxOptions !== undefined && (typeof ctxOptions !== 'object' || ctxOptions === null || Array.isArray(ctxOptions))) {
    throw new TypeError(`${PLUGIN_ID}: plugin options must be an object`);
  }
  const merged = { ...(defaultOptions || {}), ...(ctxOptions || {}) };
  for (const key of Object.keys(merged)) {
    if (!BASE_OPTION_KEYS.has(key) && !WRAPPER_OPTION_KEYS.has(key)) {
      throw new TypeError(`${PLUGIN_ID}: unknown option "${key}"`);
    }
  }

  const rawEnvMode = typeof process !== 'undefined' ? process.env?.MEGAPOWERS_ENFORCE_MODE : undefined;
  let envMode = 'ask';
  if (rawEnvMode !== undefined && rawEnvMode !== '') {
    if (!VALID_MODES.has(rawEnvMode)) {
      throw new TypeError(`${PLUGIN_ID}: invalid MEGAPOWERS_ENFORCE_MODE "${rawEnvMode}" (expected ask, block, or advisory)`);
    }
    envMode = rawEnvMode;
  }

  const enabled = parseBoolOpt(merged.enabled, 'enabled', true);
  const mode = merged.mode === undefined ? envMode : merged.mode;
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) {
    throw new TypeError(`${PLUGIN_ID}: option "mode" must be one of ask, block, advisory`);
  }

  const baseOptions = {};
  for (const key of BASE_OPTION_KEYS) {
    if (merged[key] !== undefined) baseOptions[key] = merged[key];
  }
  const skillPaths = merged.skillPaths === undefined ? [] : merged.skillPaths;
  if (!Array.isArray(skillPaths) || !skillPaths.every((p) => typeof p === 'string')) {
    throw new TypeError(`${PLUGIN_ID}: option "skillPaths" must be an array of strings`);
  }

  return {
    enabled,
    mode,
    baseOptions,
    runawayEnabled: parseBoolOpt(merged.runawayGuard, 'runawayGuard', true),
    turnEndEnabled: parseBoolOpt(merged.turnEndReceipt, 'turnEndReceipt', true),
    autoSkillsEnabled: parseBoolOpt(merged.autoRegisterSkills, 'autoRegisterSkills', true),
    maxIdenticalCalls: parsePositiveInt(merged.maxIdenticalCalls, 'maxIdenticalCalls', 5),
    maxConsecutiveFailures: parsePositiveInt(merged.maxConsecutiveFailures, 'maxConsecutiveFailures', 6),
    skillPaths,
  };
}

async function publishNote(ctx, sessionID, text) {
  const put = ctx?.session?.instructions?.entry?.put;
  if (typeof put !== 'function' || typeof sessionID !== 'string' || !sessionID) {
    console.error(`${PLUGIN_ID}: advisory: ${text}`);
    return;
  }
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => put({ sessionID, key: ADVISORY_KEY, value: text })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('advisory instruction timeout')), ADVISORY_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch (err) {
    console.error(`${PLUGIN_ID}: advisory (${err?.message || err}): ${text}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function extractAssistantMessage(event) {
  if (!event || typeof event !== 'object') return '';
  if (typeof event.lastAssistantMessage === 'string') return event.lastAssistantMessage;
  if (typeof event.message === 'string') return event.message;
  if (event.message && typeof event.message.text === 'string') return event.message.text;
  return '';
}

/**
 * Standalone OpenCode V2 plugin combining:
 * - Megapowers enforcement (shell guards, bar-guard, session receipts, compaction anchor)
 * - Runaway loop & failure-streak guard
 * - Advisory turn-end session receipt check on `session.idle`
 * - Automatic skill-catalog discovery and registration
 */
export function createOpenCodeMegapowersPlugin(rawOptions = {}, deps = {}) {
  // Validate default options eagerly so callers fail fast on bad construction args.
  const initialOpts = resolveOptions(rawOptions, undefined);
  const receiptTracker = deps.receiptTracker || createSessionReceiptTracker();
  let activeRunaway = deps.runawayGuard || createRunawayGuard({
    maxIdenticalCalls: initialOpts.maxIdenticalCalls,
    maxConsecutiveFailures: initialOpts.maxConsecutiveFailures,
  });

  const pendingRunaway = new Map();
  let lastSkillRegistration = { catalogs: [], registered: [] };

  const plugin = {
    id: PLUGIN_ID,
    get receiptTracker() {
      return receiptTracker;
    },
    get runawayGuard() {
      return activeRunaway;
    },
    get skillRegistration() {
      return lastSkillRegistration;
    },
    evaluateStop(stopInput, opts) {
      return evaluateStop(stopInput, receiptTracker, opts);
    },
    async setup(ctx) {
      const opts = resolveOptions(rawOptions, ctx?.options);
      const basePlugin = createMegapowersEnforceV2Plugin(opts.baseOptions, { receiptTracker });
      const baseCtx = ctx && typeof ctx === 'object' ? { ...ctx, options: opts.baseOptions } : ctx;
      if (!deps.runawayGuard) {
        activeRunaway = createRunawayGuard({
          maxIdenticalCalls: opts.maxIdenticalCalls,
          maxConsecutiveFailures: opts.maxConsecutiveFailures,
        });
      }

      const disposers = [];
      const disposeAll = async () => {
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          try {
            await disposers[i]();
          } catch (err) {
            console.error(`${PLUGIN_ID}: dispose error: ${err?.message || err}`);
          }
        }
        disposers.length = 0;
        pendingRunaway.clear();
      };

      const registerOptional = async (domain, name, callback) => {
        if (!domain || typeof domain.hook !== 'function') return;
        const reg = await domain.hook(name, callback);
        if (reg && typeof reg.dispose === 'function') {
          disposers.push(() => reg.dispose());
        }
      };

      try {
        const baseDispose = await basePlugin.setup(baseCtx);
        if (typeof baseDispose === 'function') disposers.push(baseDispose);

        if (!opts.enabled) {
          return disposeAll;
        }

        if (opts.autoSkillsEnabled) {
          lastSkillRegistration = await registerSkillCatalog(ctx, {
            skillPaths: opts.skillPaths,
            home: deps.home,
            workspaceDir: ctx?.directory || '',
            exists: deps.exists,
          });
        }

        if (opts.runawayEnabled) {
          await registerOptional(ctx?.tool, 'execute.before', (event) => {
            const verdict = activeRunaway.beforeTool({
              sessionID: event?.sessionID,
              tool: event?.tool,
              input: event?.input,
            });
            if (verdict.blocked && event?.id) {
              pendingRunaway.set(event.id, verdict);
            }
          });
          await registerOptional(ctx?.permission, 'evaluate', async (event) => {
            if (!event || event.effect === 'deny') return;
            const callID = event.source?.id || event.callID;
            const verdict = callID ? pendingRunaway.get(callID) : undefined;
            if (!verdict) return;
            pendingRunaway.delete(callID);
            if (opts.mode === 'advisory') {
              await publishNote(ctx, event.sessionID, verdict.reason);
            } else {
              event.effect = opts.mode === 'block' ? 'deny' : 'ask';
              event.message = verdict.reason;
            }
          });
          await registerOptional(ctx?.tool, 'execute.after', (event) => {
            if (event?.id) pendingRunaway.delete(event.id);
            activeRunaway.afterTool({
              sessionID: event?.sessionID,
              output: event?.output,
              result: event?.result,
              response: event?.response,
            });
          });
        }

        if (opts.turnEndEnabled) {
          await registerOptional(ctx?.session, 'idle', async (event) => {
            const sessionID = event?.sessionID;
            const msg = extractAssistantMessage(event).trim();
            // Do not synthesize a completion claim when the host provides no
            // final assistant message (for example when asking a question).
            if (!sessionID || !msg) return;
            const res = evaluateStop(
              {
                sessionID,
                cwd: event?.cwd || ctx?.directory || '',
                lastAssistantMessage: msg,
              },
              receiptTracker,
            );
            if (res.decision === 'block') {
              await publishNote(ctx, sessionID, `${PLUGIN_ID}: ${res.reason}`);
            }
          });
        }
      } catch (err) {
        await disposeAll();
        throw err;
      }

      return disposeAll;
    },
  };

  return plugin;
}

export { createRunawayGuard } from './runaway-guard.mjs';
export { discoverSkillCatalog, registerSkillCatalog } from './skill-catalog.mjs';
export { createSessionReceiptTracker, evaluateStop } from './enforce/session-receipt.mjs';
export { createMegapowersEnforceV2Plugin } from './enforce/megapowers-enforce.mjs';

export default createOpenCodeMegapowersPlugin();
