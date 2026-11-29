import { expect, it } from 'vitest';
import { modelCatalog } from './model-catalog.js';
import { eligibleModels, roleRevision, workRoleCatalog } from './work-roles.js';

it('selects every requested tag and admits a new matching model with the same role revision', () => {
  const [role] = workRoleCatalog.parse([{agent:'art', id:'build', description:'Build', tags:['codex','coding']}]);
  const revision = roleRevision(role);
  const existing = {model:'first', provider:'openai', harness:'codex', series:'gpt', ranks:{coding:2}};
  const roles = modelCatalog([existing, {...existing, model:'new', ranks:{coding:1}},
    {...existing, model:'chat', ranks:{chat:1}}, {...existing, model:'other', harness:'claude', ranks:{coding:3}}]);
  expect(eligibleModels(role, roles, new Set(['codex','claude'])).map(row => row.model)).toEqual(['first','new']);
  expect(roleRevision(role)).toBe(revision);
});
