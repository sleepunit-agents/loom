/** The `ticket` brick's definition (./ticket.ts), held to what it commits loom to. */
import { expect, it } from 'vitest';
import { pins } from './bench.test.helper.js';
import definition from './ticket.js';

it('ticket: whether it can be big, what it flags itself for, how it is named, and each action with its operation', () => {
  expect(pins(definition)).toEqual({
    big: true,
    flags: ['closed', 'reopened'],
    linkKey: 'ticket',
    references: { ticket: 'ticket' },
    actions: { claim: 'tasks.command', unclaim: 'tasks.command', close: 'tasks.command', reopen: 'tasks.command', edit: 'tasks.command', link: 'tasks.command', unlink: 'tasks.command', ask: 'tasks.command', promote: 'tasks.command', split: 'tasks.split', discuss: 'work.discuss' },
  });
});

it('tells an ask, a promotion and a split with nothing: not who was asked, not the question, not the drafts', () => {
  for (const action of ['ask', 'promote', 'split'] as const) {
    expect(definition.actions[action].detail.safeParse({}).success).toBe(true);
    for (const detail of [{ to: 'sam' }, { ask: 'Which hinge?' }, { type: 'epic' }, { title: 'First half' }, { children: ['t-1', 't-2'] }]) expect(definition.actions[action].detail.safeParse(detail).success, action + JSON.stringify(detail)).toBe(false);
  }
});
