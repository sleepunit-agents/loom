import { expect, it } from 'vitest';
import { modelCatalog } from './model-catalog.js';
import { eligibleModels, frozenRoleRevision, matchesFrozenRole, roleRevision, workRoleCatalog } from './work-roles.js';

it('selects every requested tag and admits a new matching model with the same role revision', () => {
  const [role] = workRoleCatalog.parse([{agent:'art', id:'build', description:'Build', tags:['codex','coding']}]);
  const revision = roleRevision(role);
  const existing = {model:'first', provider:'openai', harness:'codex', series:'gpt', ranks:{coding:2}};
  const roles = modelCatalog([existing, {...existing, model:'new', ranks:{coding:1}},
    {...existing, model:'chat', ranks:{chat:1}}, {...existing, model:'other', harness:'claude', ranks:{coding:3}}]);
  expect(eligibleModels(role, roles, new Set(['codex','claude'])).map(row => row.model)).toEqual(['first','new']);
  expect(roleRevision(role)).toBe(revision);
});

it('keeps queued frozen roles through model additions, while preserving the other selectors and description', () => {
  const [role] = workRoleCatalog.parse([{ agent:'art', id:'review', description:'Review', models:['a','b'] }]);
  for (const revision of [roleRevision(role), frozenRoleRevision(role)]) {
    expect(matchesFrozenRole({...role, models:['a','extra','b']}, revision)).toBe(true);
    expect(matchesFrozenRole({...role, models:['a','x','b','y']}, revision)).toBe(true);
    expect(matchesFrozenRole({...role, models:['a']}, revision)).toBe(false);
    expect(matchesFrozenRole({...role, providers:['different']}, revision)).toBe(false);
    expect(matchesFrozenRole({...role, description:'Different'}, revision)).toBe(false);
  }
  expect(matchesFrozenRole({...role,models:['b','extra','a','another']}, frozenRoleRevision(role))).toBe(true);
});
