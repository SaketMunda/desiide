import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DecisionRecord } from '@desiide/protocol';
import { describe, expect, it } from 'vitest';
import { groupDecisions, headline, outcomeOf, workflowOf } from '../../shared/decisions/logic.ts';
import { buildGoldens } from './goldens.ts';

const FILE = join(
  import.meta.dirname,
  '..',
  '..',
  'shared',
  'decisions',
  'fixtures',
  'goldens.json',
);

describe('golden decisions (AC1)', () => {
  it('the fixture file matches what the engines decide today (UPDATE_GOLDENS=1 rewrites it)', async () => {
    const fresh = `${JSON.stringify(await buildGoldens(), null, 2)}\n`;
    if (process.env['UPDATE_GOLDENS'] === '1') writeFileSync(FILE, fresh);
    // Compared as data: Prettier may reflow the file.
    expect(JSON.parse(readFileSync(FILE, 'utf8'))).toEqual(JSON.parse(fresh));
  });

  it('every record is a valid DecisionRecord, and the groups read as expected', async () => {
    const { records, reasons } = await buildGoldens();
    for (const r of records) DecisionRecord.parse(r);
    const groups = groupDecisions(records);
    // Newest first: Jev's migration check, deny, migration (rules), git status, routing.
    expect(
      groups.map((g) => [g.kind, g.records[0]?.engine, outcomeOf(g) ?? workflowOf(g)]),
    ).toEqual([
      ['gate', 'jev', 'confirm'],
      ['gate', 'rules', 'block'],
      ['gate', 'rules', 'confirm'],
      ['gate', 'rules', 'auto'],
      ['route', 'rules', 'local-cloud-cascade'],
    ]);
    expect(groups[4]?.records.map((r) => r.question)).toEqual([
      'workflow',
      'complexity',
      'cheap_success',
    ]);
    expect(groups.map((g) => headline(g, reasons))).toMatchSnapshot();
  });
});
