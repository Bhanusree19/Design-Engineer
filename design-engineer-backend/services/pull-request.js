'use strict';

async function createOrRecoverPullRequest(request, endpoint, { owner, head, base, ...details }) {
  async function findExisting() {
    const filters = new URLSearchParams({ state: 'all', head: owner + ':' + head, base });
    const pulls = await request(endpoint + '?' + filters);
    return pulls.find(pull => pull.head?.ref === head &&
      pull.head?.repo?.owner?.login?.toLowerCase() === owner.toLowerCase() &&
      pull.base?.ref === base && typeof pull.html_url === 'string');
  }

  const existing = await findExisting();
  if (existing) return existing;
  try {
    return await request(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ head, base, ...details }),
    });
  } catch (error) {
    // GitHub may have created the PR even if the response was lost.
    const recovered = await findExisting().catch(() => null);
    if (recovered) return recovered;
    throw error;
  }
}

module.exports = { createOrRecoverPullRequest };
