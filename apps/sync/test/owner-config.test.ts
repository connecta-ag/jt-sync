import assert from 'node:assert/strict';
import test from 'node:test';
import { validateConfig, type SyncConfig } from '../config.ts';
import { demoConfig } from './fixture.ts';

const field = 'f'.repeat(24), optA = 'a'.repeat(24), optB = 'b'.repeat(24), ann = '1'.repeat(24), bob = '2'.repeat(24);
const person = (trelloMemberId: string, confirmed = true) => ({trelloMemberId, jiraAccountId: `acc-${trelloMemberId.slice(0, 2)}`, displayName: trelloMemberId.slice(0, 2), confirmed});
const config = (owner: unknown, users = [person(ann), person(bob)]): SyncConfig => ({...demoConfig(), customFields: [], footerFields: [], users, owner} as SyncConfig);

test('owner field: a dropdown whose options name confirmed people is accepted', () => {
  assert.doesNotThrow(() => validateConfig(config({trelloFieldId: field, options: [{optionId: optA, trelloMemberId: ann}, {optionId: optB, trelloMemberId: bob}]})));
  assert.doesNotThrow(() => validateConfig(config(undefined)));
});

test('owner field: malformed, duplicate or unconfirmed entries are refused', () => {
  const bad: unknown[] = [
    {}, {trelloFieldId: field, options: []}, {trelloFieldId: 'x', options: [{optionId: optA, trelloMemberId: ann}]},
    {trelloFieldId: field, options: [{optionId: optA, trelloMemberId: ann}, {optionId: optA, trelloMemberId: bob}]},
    {trelloFieldId: field, options: [{optionId: optA, trelloMemberId: ann}, {optionId: optB, trelloMemberId: ann}]},
    {trelloFieldId: field, options: [{optionId: optA, trelloMemberId: '3'.repeat(24)}]},
    {trelloFieldId: field, options: [{optionId: optA, trelloMemberId: ann}], extra: true}
  ];
  for (const owner of bad) assert.throws(() => validateConfig(config(owner)), /owner/i, JSON.stringify(owner));
  assert.throws(() => validateConfig(config({trelloFieldId: field, options: [{optionId: optA, trelloMemberId: ann}]}, [person(ann, false)])), /confirmed person/);
});
