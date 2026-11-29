'use strict';

const { setTimeout: sleep } = require('node:timers/promises');

const LIMITS = Object.freeze({
  claimMs: 15000,
  executionMs: 15 * 60000,
  settlementMs: 10000,
  meterMs: 15000,
});

async function runBoundedJob({ execute, meter, settle, exit, classify, limits = LIMITS }) {
  const timers = new AbortController();
  const pause = (ms) => sleep(ms, undefined, { signal: timers.signal });
  const failed = (errorCode) => ({ status: 'failed', result: { errorCode } });
  async function monitor() {
    while (!timers.signal.aborted) {
      await pause(limits.meterMs);
      try {
        if ((await meter())?.exhausted) return failed('OUT_OF_MINUTES');
      } catch {
        return failed('METERING_UNAVAILABLE');
      }
    }
  }
  try {
    const outcome = await Promise.race([
      Promise.resolve().then(execute).then(
        (result) => ({ status: 'completed', result }),
        (error) => failed(classify(error)),
      ),
      monitor(),
      pause(limits.executionMs).then(() => failed('EXECUTION_TIMEOUT')),
    ]);
    // Keep exactly one local settlement attempt, including when the database
    // response is lost. Reclassifying a completed PR as failed would lose it.
    await Promise.race([Promise.resolve().then(() => settle(outcome)), pause(limits.settlementMs)]);
  } finally {
    timers.abort();
    exit();
  }
}

module.exports = { LIMITS, runBoundedJob };
