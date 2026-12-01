import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { githubReviewCommits, LISTING_BYTES_MAX, normalize, REVIEW_COMMITS } from './github.js';

const node = JSON.parse(readFileSync(new URL('./github.fixture.json', import.meta.url), 'utf8')).data.repository.open.nodes[0];

it('keeps the files GitHub lists with their line counts, each once, leaving out a malformed entry', () => {
  const files = { nodes: [
    { path: 'src/a.ts', additions: 4, deletions: 1 }, { path: 'src/b.ts', additions: 0, deletions: 7 },
    { path: 'src/a.ts', additions: 5, deletions: 1 }, null, { path: '', additions: 1, deletions: 1 },
    { path: 'src/c.ts', additions: -1, deletions: 0 }, { path: 'src/d.ts', additions: 1.5, deletions: 0 }, { path: 7, additions: 1, deletions: 1 },
  ] };
  expect(normalize('acme/app', { ...node, files }).files).toEqual([{ path: 'src/a.ts', additions: 5, deletions: 1 }, { path: 'src/b.ts', additions: 0, deletions: 7 }]);
  expect(normalize('acme/app', { ...node, files: { nodes: [] } }).files).toEqual([]);
});

it('says nothing of files when GitHub was not asked for them, so the stored ones are kept', () => {
  const { files: _files, ...without } = node;
  expect(normalize('acme/app', without)).not.toHaveProperty('files');
});

const TOKEN = 'FICTITIOUS_FORGE_TOKEN';
const secrets = { resolveGitHub: async () => 'forge', withValue: async <T>(_: string, use: (token: string) => Promise<T>) => use(TOKEN) };
it('reads a pull request\'s last commits for the review loop\'s author with one fixed, bounded query, the token kept out of the answer (t-2501)', async () => {
  const commit = (oid: string, message: string) => ({ commit: { oid, message } });
  const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [
    commit('c'.repeat(40), 'Fix the pump\n\nCo-Authored-By: GPT-6 <noreply@openai.com>'), commit('A'.repeat(40), `Leaked ${TOKEN}\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`)] } } } } })));
  expect(await githubReviewCommits(secrets, request)('Acme/App', 3)).toEqual([
    { oid: 'c'.repeat(40), message: 'Fix the pump\n\nCo-Authored-By: GPT-6 <noreply@openai.com>' },
    { oid: 'a'.repeat(40), message: 'Leaked [redacted]\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>' }]);
  const [url, init] = request.mock.calls[0];
  expect(url).toBe('https://api.github.com/graphql');
  expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer ' + TOKEN } });
  const body = JSON.parse(String(init!.body));
  expect(body.variables).toEqual({ owner: 'acme', name: 'app', number: 3 });
  expect(body.query).toContain(`commits(last:${REVIEW_COMMITS})`);
  // An error, a malformed answer, more commits than asked or a body past the bound: one bare failure.
  const fails = async (answer: Response) => expect(githubReviewCommits(secrets, async () => answer)('acme/app', 3)).rejects.toThrow('GitHub read unavailable');
  await fails(new Response(JSON.stringify({ errors: [{ message: 'nope' }], data: null })));
  await fails(new Response(JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: [commit('short', 'x')] } } } } })));
  await fails(new Response(JSON.stringify({ data: { repository: { pullRequest: { commits: { nodes: Array.from({ length: REVIEW_COMMITS + 1 }, () => commit('c'.repeat(40), 'x')) } } } } })));
  await fails(new Response('{}', { status: 502 }));
  await fails(new Response('{}', { headers: { 'content-length': String(LISTING_BYTES_MAX + 1) } }));
  const never = vi.fn<typeof fetch>();
  await expect(githubReviewCommits(secrets, never)('acme/app', 0)).rejects.toThrow('GitHub read unavailable');
  expect(never).not.toHaveBeenCalled();
});
