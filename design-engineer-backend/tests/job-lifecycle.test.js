'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runBoundedJob } = require('../services/job-lifecycle');

const pending = () => new Promise(() => {});
const result = { pullRequestUrl: 'https://github.com/example/repo/pull/1' };

for (const scenario of [
  { name: 'successful implementation', execute: async () => result, expected: { status: 'completed', result } },
  { name: 'agent failure', execute: async () => { throw new Error('agent failed'); }, code: 'AGENT_FAILED' },
  { name: 'quota exhaustion', meter: async () => ({ exhausted: true }), code: 'OUT_OF_MINUTES' },
  { name: 'metering failure', meter: async () => { throw new Error('database down'); }, code: 'METERING_UNAVAILABLE' },
  { name: 'stalled meter and settlement', settle: pending, code: 'EXECUTION_TIMEOUT' },
]) {
  test('exits exactly once after ' + scenario.name, { timeout: 2000 }, async () => {
    const outcomes = [];
    let exits = 0;
    await runBoundedJob({
      limits: { meterMs: 1, executionMs: 30, settlementMs: 10 },
      execute: scenario.execute || pending,
      meter: scenario.meter || pending,
      settle(outcome) {
        outcomes.push(outcome);
        return scenario.settle?.();
      },
      classify: () => 'AGENT_FAILED',
      exit: () => { exits++; },
    });
    assert.equal(exits, 1);
    assert.deepEqual(outcomes, [scenario.expected || {
      status: 'failed', result: { errorCode: scenario.code },
    }]);
  });
}

test('failed success settlement does not issue a failed settlement', async () => {
  const outcomes = [];
  let exited = false;
  await assert.rejects(runBoundedJob({
    execute: async () => result,
    meter: pending,
    async settle(outcome) {
      outcomes.push(outcome);
      throw new Error('response lost');
    },
    exit: () => { exited = true; },
  }), /response lost/);
  assert.deepEqual(outcomes, [{ status: 'completed', result }]);
  assert.equal(exited, true);
});
