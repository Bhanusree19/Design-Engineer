'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOrRecoverPullRequest } = require('../services/pull-request');

const head = 'implement/job-123';
const base = 'main';
const details = { owner: 'customer', head, base, title: 'Implement Home' };
const existing = {
  head: { ref: head, repo: { owner: { login: 'Customer' } } },
  base: { ref: base },
  html_url: 'https://github.com/customer/app/pull/1',
};

test('an existing PR on the job branch is reused', async () => {
  const result = await createOrRecoverPullRequest(async (url, options) => {
    assert.equal(options, undefined);
    assert.equal(new URL(url, 'https://api.github.com').searchParams.get('head'), 'customer:' + head);
    return [existing];
  }, '/repos/customer/app/pulls', details);
  assert.equal(result, existing);
});

test('a lost create response is recovered by lookup without another create', async () => {
  let creates = 0;
  const result = await createOrRecoverPullRequest(async (_url, options) => {
    if (options?.method === 'POST') {
      creates++;
      assert.deepEqual(JSON.parse(options.body), { head, base, title: details.title });
      throw Error('response lost');
    }
    return creates ? [existing] : [];
  }, '/repos/customer/app/pulls', details);
  assert.equal(result, existing);
  assert.equal(creates, 1);
});
