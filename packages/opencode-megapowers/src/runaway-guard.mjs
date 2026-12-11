import { BRAND_NAME } from './enforce/brand.mjs';

const DEFAULT_MAX_IDENTICAL_CALLS = 5;
const DEFAULT_MAX_CONSECUTIVE_FAILURES = 6;
const DEFAULT_MAX_SESSIONS = 64;

function stableStringify(value, depth = 0) {
  if (depth > 6) return '"[depth]"';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v, depth + 1)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k], depth + 1)}`).join(',')}}`;
}

export function normalizeToolOutcome(eventOrOutput) {
  if (!eventOrOutput || typeof eventOrOutput !== 'object') return null;
  if ('output' in eventOrOutput && eventOrOutput.output != null) return eventOrOutput.output;
  if ('result' in eventOrOutput && eventOrOutput.result != null) return eventOrOutput.result;
  if ('response' in eventOrOutput && eventOrOutput.response != null) return eventOrOutput.response;
  return eventOrOutput;
}

function isFailedResult(outcome) {
  if (!outcome || typeof outcome !== 'object') return false;
  if (outcome.isError === true || outcome.error) return true;
  if (typeof outcome.exit === 'number' && outcome.exit !== 0) return true;
  if (typeof outcome.exitCode === 'number' && outcome.exitCode !== 0) return true;
  const meta = outcome.metadata;
  if (meta && typeof meta === 'object') {
    if (typeof meta.exit === 'number' && meta.exit !== 0) return true;
    if (typeof meta.exitCode === 'number' && meta.exitCode !== 0) return true;
    if (meta.failed === true) return true;
  }
  return false;
}

/**
 * Tracks per-session consecutive identical tool calls and failure streaks to
 * stop runaway loops deterministically without deadlocking recovery attempts.
 */
export function createRunawayGuard({
  maxIdenticalCalls = DEFAULT_MAX_IDENTICAL_CALLS,
  maxConsecutiveFailures = DEFAULT_MAX_CONSECUTIVE_FAILURES,
  maxSessions = DEFAULT_MAX_SESSIONS,
} = {}) {
  const sessions = new Map();

  function getState(sessionID) {
    const key = typeof sessionID === 'string' && sessionID.trim() ? sessionID.trim() : '__default__';
    let state = sessions.get(key);
    if (!state) {
      state = { lastFingerprint: '', identicalStreak: 0, failureStreak: 0 };
      sessions.set(key, state);
      while (sessions.size > maxSessions) {
        sessions.delete(sessions.keys().next().value);
      }
    }
    return state;
  }

  return {
    beforeTool({ sessionID, tool, input } = {}) {
      const state = getState(sessionID);
      const toolName = String(tool || '').toLowerCase();
      const fp = `${toolName}:${stableStringify(input ?? null)}`;
      if (fp === state.lastFingerprint) {
        state.identicalStreak += 1;
      } else {
        state.lastFingerprint = fp;
        state.identicalStreak = 1;
      }
      if (state.identicalStreak > maxIdenticalCalls) {
        return {
          blocked: true,
          kind: 'identical-loop',
          count: state.identicalStreak,
          reason: `${BRAND_NAME}.runaway: detected ${state.identicalStreak} consecutive identical ${toolName || 'tool'} calls (limit ${maxIdenticalCalls}); stop retrying and diagnose root cause.`,
        };
      }
      if (state.failureStreak >= maxConsecutiveFailures) {
        const count = state.failureStreak;
        // Reset the streak once this intervention fires so a subsequent
        // recovery call is not permanently deadlocked in block mode.
        state.failureStreak = 0;
        return {
          blocked: true,
          kind: 'failure-streak',
          count,
          reason: `${BRAND_NAME}.runaway: ${count} consecutive tool failures (limit ${maxConsecutiveFailures}); pause and change approach before running another tool.`,
        };
      }
      return { blocked: false };
    },

    afterTool({ sessionID, output, result, response } = {}) {
      const state = getState(sessionID);
      const outcome = normalizeToolOutcome({ output, result, response });
      if (isFailedResult(outcome)) {
        state.failureStreak += 1;
      } else {
        state.failureStreak = 0;
      }
      return { failureStreak: state.failureStreak };
    },

    reset(sessionID) {
      if (sessionID) sessions.delete(sessionID);
      else sessions.clear();
    },
  };
}
