/** The list of layouts has one home (./layouts.ts): the column's CHECK, the page's table and the words an agent is told
 * are held to it here (docs/specs/boards.md, "Layouts"). */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { boardLayouts as pageLayouts } from '../../../web/src/boards/layout';
import { boardsMail } from './brief.js';
import { boardLayouts, layoutCatalogue, layoutRules } from './layouts.js';

describe('board layouts', () => {
  it('are the same list, with the same small place, on the server, in the page and in both CHECKs', () => {
    expect(Object.keys(pageLayouts)).toEqual([...boardLayouts]);
    for (const name of boardLayouts) expect(pageLayouts[name].small).toBe(layoutRules[name].small);
    const sql = readFileSync(new URL('../../../assets/data/schema.sql', import.meta.url), 'utf8');
    const list = boardLayouts.map((l) => `'${l}'`).join(', ');
    for (const table of ['boards', 'blueprints'])
      expect(sql).toContain(`CONSTRAINT "${table}_layout_choice" CHECK("${table}"."layout" in (${list}))`);
    expect(sql).toMatch(/`layout` text DEFAULT 'focus' NOT NULL/);
  });

  it('say what compare is for, in the catalogue and in what an agent is told', () => {
    const compare = layoutCatalogue().find((l) => l.name === 'compare')!;
    expect(compare).toMatchObject({ holds: 3, small: false });
    expect(compare.shows).toMatch(/comparing two or three things side by side/);
    expect(compare.shows).toMatch(/not a list or a gallery/);
    const mail = boardsMail('BRIEF');
    expect(mail).toMatch(/compare is for comparing two or three things side by side/);
    expect(mail).toMatch(/It is not a list or a gallery/);
    expect(mail).toMatch(/chosen in boards\.open and never changed/);
  });

  it('a layout with no small place holds only a few bricks', () => {
    for (const name of boardLayouts) if (!layoutRules[name].small) expect(layoutRules[name].holds).toBeLessThanOrEqual(3);
  });
});
