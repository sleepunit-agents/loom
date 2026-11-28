/** The `file` brick's definition (./file.ts), held to what it commits loom to. */
import { describe, expect, it } from 'vitest';
import { catalogue } from '../bricks.js';
import { Refused } from '../model.js';
import { agent, empty, pins } from './bench.test.helper.js';
import definition from './file.js';

it('file: whether it can be big, what it flags itself for, how it is named, and that it has no action', () => {
  expect(pins(definition)).toEqual({ big: true, flags: [], linkKey: null, references: {}, actions: {} });
});

describe('a file', () => {
  const place = (params: Record<string, unknown>) => () => agent(empty(), [{ change: 'place', brick: 'file', params }]);
  const sha = 'c'.repeat(40);
  it('places a note\'s file and a pull request\'s file, each whole', () => {
    for (const params of [
      { agent: 'art', note: 'shots/2026-11-28-file-brick', name: 'file-image dark.png' },
      { change: 'github:acme/app#7', path: 'docs/README.md' },
      {},
    ]) expect(place(params), JSON.stringify(params)).not.toThrow();
  });
  it('refuses a source in part, two sources at once, a repository at a commit, and any shape looser than the store\'s', () => {
    for (const params of [
      // No repository source: a repository is read only through a pull request the member sees, at its head.
      { repository: 'acme/app', commit: sha, path: 'src/pump.ts' },
      { change: 'github:acme/app#7', commit: sha, path: 'src/pump.ts' },
      { agent: 'art', note: 'shots/one' },
      { change: 'github:acme/app#7' },
      { repository: 'acme/app', path: 'a.ts' },
      { agent: 'art', note: 'shots/one', name: 'a.png', change: 'github:acme/app#7', path: 'a.ts' },
      { agent: 'art', note: '../etc', name: 'a.png' },
      { agent: 'art', note: 'shots/.hidden', name: 'a.png' },
      { agent: 'art', note: 'shots/one', name: '.env' },
      { agent: 'art', note: 'shots/one', name: 'a/b.png' },
      { agent: 'Art Fish', note: 'shots/one', name: 'a.png' },
      { change: 'github:acme/app#7', path: '../secrets' },
      { change: 'github:acme/app#7', path: 'src//pump.ts' },
      { change: 'github:acme/app#7', path: 'src/pump.ts\n' },
      { change: 'github:acme/app#7', path: '' },
      { repository: 'acme/app', commit: 'main', path: 'a.ts' },
      { repository: 'acme/app', commit: sha.slice(1), path: 'a.ts' },
      { repository: '../app', commit: sha, path: 'a.ts' },
      { repository: 'acme/..', commit: sha, path: 'a.ts' },
      { repository: 'Acme/App', commit: sha, path: 'a.ts' },
      { text: 'what is in it' },
      { url: 'https://example.com/x.png' },
    ]) expect(place(params), JSON.stringify(params)).toThrow(Refused);
  });
  it('tells the agent its parameters, with no record left open', () => {
    const entry = catalogue().find((b) => b.name === 'file')!;
    expect(entry).toMatchObject({ canBeBig: true, linkKey: null, references: {}, flagsItselfFor: [], actions: {} });
    expect(Object.keys((entry.params as { properties: object }).properties).sort()).toEqual(['agent', 'change', 'name', 'note', 'path']);
  });
});
