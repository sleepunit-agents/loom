import { expect, it } from 'vitest';
import { modelCatalog } from './model-catalog.js';
import { eligibleModels, rolePurpose, workRoleCatalog } from './work-roles.js';
import { jobPurpose } from './dispatcher.js';
import { withCatalogue } from '../shared-startup.js';

const catalog = modelCatalog([
  {model:'sol', provider:'openai', harness:'codex', series:'gpt-6', ranks:{coding:1, planning:2, review:2}},
  {model:'astra', provider:'openai', harness:'codex', series:'gpt-6', ranks:{coding:2, planning:1, review:1}},
  {model:'pro', provider:'google', harness:'agy', series:'gemini-3', ranks:{coding:3}},
]);
const role = (id: string, tags?: string[]) => workRoleCatalog.parse([{agent:'art', id, description:'Work', ...(tags ? {tags} : {models:['sol']})}])[0]!;

it('ranks a named handoff by any ranked purpose tag it selects, not only the three standard ones', () => {
  expect(rolePurpose(role('plan', ['codex','planning']), catalog)).toBe('planning');
  expect(rolePurpose(role('fix', ['codex','coding']), catalog)).toBe('coding');
  expect(rolePurpose(role('plain', ['codex']), catalog)).toBe('review');
  expect(rolePurpose(role('both', ['coding','planning']), catalog)).toBe('review');
});

it('ranks by a rank key that also names a harness when the role selects it', () => {
  const keyed = modelCatalog([
    {model:'sol', provider:'openai', harness:'codex', series:'gpt-6', ranks:{codex:2, planning:1}},
    {model:'astra', provider:'openai', harness:'codex', series:'gpt-6', ranks:{codex:1}},
  ]);
  expect(rolePurpose(role('c', ['codex']), keyed)).toBe('codex');
  expect(jobPurpose({review:true, role:role('c', ['codex'])}, keyed)).toBe('codex');
  expect(rolePurpose(role('p', ['codex','planning']), keyed)).toBe('planning');
  expect(rolePurpose(role('o', ['openai','codex']), keyed)).toBe('codex');
});

it('chooses each job kind its purpose', () => {
  expect(jobPurpose({review:true, role:role('build', ['codex'])}, catalog)).toBe('coding');
  expect(jobPurpose({review:true, frozen:true, role:role('build', ['codex'])}, catalog)).toBe('review');
  expect(jobPurpose({round:true, review:true}, catalog)).toBe('review');
  expect(jobPurpose({review:true, role:role('plan', ['codex','planning'])}, catalog)).toBe('planning');
  expect(jobPurpose({review:true}, catalog)).toBe('review');
  expect(jobPurpose({}, catalog)).toBe('chat');
});

it('lets a role select a model family by name', () => {
  expect(eligibleModels(role('g', ['gemini','coding']), catalog, new Set(['codex','agy'])).map(row => row.model)).toEqual(['pro']);
});

it('keeps adapter models the program catalogue does not name', () => {
  const merged = withCatalogue(catalog, () => [{model:'opus', provider:'anthropic', harness:'claude', series:'opus'}, {model:'sol', provider:'x', harness:'claude', series:'x'}]);
  expect(merged().map(row => row.model)).toEqual(['sol','astra','pro','opus']);
  expect(merged().find(row => row.model === 'sol')?.provider).toBe('openai');
  expect(withCatalogue(catalog)()).toBe(catalog);
});
