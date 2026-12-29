/* eslint-disable @typescript-eslint/no-explicit-any */
// Adoption with an owner field: the seeded people baseline makes the engine write exactly what the plan counts.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startingValues, type AdoptRule } from '../adopt-apply.ts';
import type { OwnerField, UserMapEntry } from '../config.ts';
import { cardBody, issueBody } from '../fields/description.ts';
import { peopleHandler } from '../fields/people.ts';
import { setup } from './provider-fake.ts';

const person = (id: string, letter: string): UserMapEntry => ({trelloMemberId: id, jiraAccountId: `acc-${letter}`, displayName: letter, confirmed: true});
const [A, B] = ['a', 'b'].map(letter => letter.repeat(24));
const users = [person(A, 'a'), person(B, 'b')];
const [optA, optB] = ['1', '2'].map(digit => digit.repeat(24));
const owner: OwnerField = {trelloFieldId: 'f'.repeat(24), options: [{optionId: optA, trelloMemberId: A}, {optionId: optB, trelloMemberId: B}]};
const bodies = {trello: cardBody(''), jira: issueBody(null)};
const defs = {board: [], jira: [], labels: []};

interface Case { name: string; rule: AdoptRule; newer: 'trello' | 'jira'; members: string[]; assignee: string | null; option: string | null; writes: ('jira' | 'trello')[]; equal?: boolean }
const cases: Case[] = [
  {name: 'Trello leads: an owner other than the assignee is one Jira write', rule: 'trelloLeads', newer: 'jira', members: [A, B], assignee: 'acc-a', option: optB, writes: ['jira']},
  {name: 'Trello leads: owner and assignee agree, no write', rule: 'trelloLeads', newer: 'trello', members: [B], assignee: 'acc-b', option: optB, writes: [], equal: true},
  {name: 'Trello leads: an unassigned issue gets the owner', rule: 'trelloLeads', newer: 'trello', members: [A, B], assignee: null, option: optB, writes: ['jira']},
  {name: 'Trello leads: the owner not on the card is added, then assigned', rule: 'trelloLeads', newer: 'trello', members: [A], assignee: 'acc-a', option: optB, writes: ['trello', 'jira']},
  {name: 'Trello leads: an owner who is the assignee but not a member is kept', rule: 'trelloLeads', newer: 'trello', members: [A], assignee: 'acc-b', option: optB, writes: []},
  {name: 'Trello leads: an empty owner is kept, never unassigns', rule: 'trelloLeads', newer: 'jira', members: [A], assignee: 'acc-a', option: null, writes: [], equal: true},
  {name: 'Last change wins, Trello newer: as Trello leads', rule: 'lastChanged', newer: 'trello', members: [A, B], assignee: 'acc-a', option: optB, writes: ['jira']},
  {name: 'Last change wins, Jira newer: the owner follows the assignee', rule: 'lastChanged', newer: 'jira', members: [A, B], assignee: 'acc-b', option: optA, writes: ['trello']},
  {name: 'Last change wins, Jira newer: an empty owner is filled', rule: 'lastChanged', newer: 'jira', members: [B], assignee: 'acc-b', option: null, writes: ['trello']},
  {name: 'Last change wins, Jira newer: an unassigned issue keeps the owner', rule: 'lastChanged', newer: 'jira', members: [A], assignee: null, option: optA, writes: []},
  {name: 'Last change wins, Jira newer: the assignee is added before the owner follows', rule: 'lastChanged', newer: 'jira', members: [A], assignee: 'acc-b', option: optA, writes: ['trello', 'trello']}
];

for (const k of cases) test(`Adoption with an owner field: ${k.name}`, async t => {
  const s = setup(t);
  s.f.config.users = users; s.f.config.owner = owner;
  const c = s.seed(s.card(1)), i = s.seed(s.issue(1));
  c.idMembers = [...k.members];
  if (k.option) c.customFieldItems = [{idCustomField: owner.trelloFieldId, idValue: k.option}];
  i.fields.assignee = k.assignee ? {accountId: k.assignee, displayName: k.assignee} : null;
  const start = startingValues(s.f.config, defs as any, structuredClone(c), structuredClone(i), bodies, k.rule, k.newer);
  const people = start.differences.filter(d => d.field === 'people' && d.writes);
  assert.deepEqual(people.map(d => d.target), k.writes, 'counted');
  if (k.equal !== undefined) assert.equal(start.equal.includes('people'), k.equal);
  assert.ok(Object.hasOwn(start.values.people.trello as object, 'owner'), 'seeded with the owner key: no backfill limit');
  // The engine from the seeded baseline: exactly the counted writes, then nothing.
  const pair = s.f.store.addPair(s.f.config.flow, c.id, i.id);
  s.f.store.setPairDetails(pair.id, i.key, c.url);
  s.f.store.setBaseline(pair.id, 'people', start.values.people.trello);
  const targets: string[] = [];
  for (let cycle = 0; cycle < 4; cycle++) {
    const before = s.writes().length;
    await s.cycle([peopleHandler]);
    targets.push(...s.writes().slice(before).map((w: any) => w.path.startsWith('/rest/') ? 'jira' : 'trello'));
  }
  assert.deepEqual(targets, k.writes, 'written by the engine');
  assert.equal(s.f.store.baseline(pair.id, 'people')?.heldReason, null);
});
