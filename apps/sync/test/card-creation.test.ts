import assert from 'node:assert/strict';
import test from 'node:test';
import { TrelloClient } from '../clients/trello.ts';
import type { Http } from '../http.ts';
import type { WriteGate } from '../gate.ts';
import { demoConfig } from './fixture.ts';

// A card's creation is read from its own actions. Trello returns only the action types the request names, so a
// creation type missing from the filter looks like a card with no creation at all (held: "could not be verified").
type Action = {type: string; idMemberCreator: string; date: string; data: {board: {id: string}; cardSource?: {id: string}}};
const board = 'b'.repeat(24), member = 'm'.repeat(24), date = '2026-12-21T15:40:35.546Z';

function client(history: Action[]) {
  const http = {read: async (path: string) => {
    const wanted = new URL(path, 'https://api.trello.com').searchParams.get('filter')!.split(',');
    return history.filter(action => wanted.includes(action.type));
  }} as unknown as Http;
  return new TrelloClient(demoConfig(), http, {} as WriteGate);
}

for (const type of ['createCard', 'copyCard', 'emailCard', 'convertToCardFromCheckItem'])
  test(`a card made by ${type} has a readable creation on its board`, async () => {
    const creation = await client([{type, idMemberCreator: member, date, data: {board: {id: board}}}]).creation('c'.repeat(24));
    assert.deepEqual(creation, {date, boardId: board, type, sourceId: null, memberId: member});
  });

test('an action that does not create a card is no creation', async () => {
  assert.equal(await client([{type: 'updateCard', idMemberCreator: member, date, data: {board: {id: board}}}]).creation('c'.repeat(24)), undefined);
});
