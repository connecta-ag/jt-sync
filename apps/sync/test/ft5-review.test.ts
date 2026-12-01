import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, json, cardId, issueId, demoConfig } from './fixture.ts';
import { JiraClient } from '../clients/jira.ts';
import { TrelloClient } from '../clients/trello.ts';
import { appendAdf, appendMarkdown } from '../footer.ts';
import { customFieldsHandler, customKey, customValues } from '../fields/custom-fields.ts';
import { loadConfig } from '../config.ts';

// The review's offline fixture, with real clients over explicit HTTP stubs only.
const doc = (text: string): any => ({type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'text', text}]}]});
const jiraLink = {provider: 'jira' as const, id: issueId, url: 'https://example.atlassian.net/browse/DEMO-1'};
const trelloLink = {provider: 'trello' as const, id: cardId, url: 'https://trello.com/c/test1'};
const fid = 'f'.repeat(24), opt1 = '1'.repeat(24), opt2 = '2'.repeat(24);
const selectSchema = {type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select'};
function customHarness(t:any, type='text', schema:any={type:'string',custom:'com.atlassian.jira.plugin.system.customfieldtypes:textfield'}) {
  let f:any;
  const m:any={trelloFieldId:fid,trelloType:type,jiraFieldId:'customfield_12345',jiraSchema:schema,direction:'both'};
  const s:any={createMissing:false,editCode:200,writeCode:204,fieldsReads:0,boardReads:0,editReads:0,
    board:{id:fid,idModel:demoConfig().trello.boardId,name:'Field',type,options:[{id:opt1,value:{text:'High'}},{id:opt2,value:{text:'Low'}}]},
    field:{id:m.jiraFieldId,name:'Field',schema,operations:['set'],allowedValues:[{id:'2',value:'High'},{id:'4',value:'Low'}]}};
  f=fixture(t,async(input,init)=>{
    const u=new URL(String(input)),p=u.pathname,method=init?.method??'GET';
    const body=init?.body?JSON.parse(String(init.body)):undefined;
    if(p.endsWith('/createmeta/20001/issuetypes/10000')) {s.fieldsReads++;return json({fields:s.createMissing?[]:[{...s.field,fieldId:m.jiraFieldId}],total:s.createMissing?0:1});}
    if(p.endsWith('/editmeta')) {s.editReads++;return json(s.editCode===200?{fields:s.editMissing?{}:{[m.jiraFieldId]:s.field}}:{},s.editCode);}
    if(p===`/1/boards/${f.config.trello.boardId}/customFields`){s.boardReads++;return json([s.board]);}
    if(p===`/rest/api/3/issue/${issueId}`){
      if(method==='PUT'){if(s.writeCode!==204)return json({},s.writeCode);Object.assign(s.issue.fields,body.fields);return new Response(null,{status:204});}
      return json(s.issue);
    }
    if(p===`/1/cards/${cardId}/customField/${fid}/item`&&method==='PUT'){
      s.card.customFieldItems=body.value===''||body.idValue===''?[]:[{idCustomField:fid,...body}];return json({});
    }
    if(p===`/1/cards/${cardId}`)return json(s.card);
    throw new Error(`Unexpected offline route ${method} ${p}`);
  });
  f.config.customFields=[m];
  s.card={id:cardId,idBoard:f.config.trello.boardId,idList:f.config.trello.defaultListId,name:'Card',desc:appendMarkdown('Human',jiraLink),closed:false,dateLastActivity:'2026-11-13T10:00:00Z',url:trelloLink.url,shortLink:'test1',customFieldItems:[],labels:[],idMembers:[]};
  s.issue={id:issueId,key:'DEMO-1',fields:{project:{id:f.config.jira.projectId},security:null,summary:'Card',description:appendAdf(doc('Human'),trelloLink),updated:'2026-11-13T10:00:00Z',status:{id:'10000'},[m.jiraFieldId]:null}};
  const pair=f.store.addPair(f.config.flow,cardId,issueId,1000);
  const runtime:any={gate:f.gate,jira:new JiraClient(f.config,f.jira,f.gate),trello:new TrelloClient(f.config,f.trello,f.gate)};
  const context=():any=>({config:f.config,store:f.store,runtime,pairs:[pair],cards:[structuredClone(s.card)],issues:[structuredClone(s.issue)],cardMap:new Map([[cardId,structuredClone(s.card)]]),issueMap:new Map([[issueId,structuredClone(s.issue)]])});
  const base=(tv:any,jv=tv)=>f.store.setBaseline(pair.id,customKey(m),tv,null,jv);
  const set=(tv:any,jv:any)=>{s.card.customFieldItems=tv===null?[]:[{idCustomField:fid,...(type==='list'?{idValue:tv}:{value:{[{text:'text',number:'number',checkbox:'checked',date:'date'}[type]!]:String(tv)}})}];s.issue.fields[m.jiraFieldId]=jv;};
  return {...f,s,m,pair,runtime,context,base,set};
}

test('B3 missing Jira field holds without changing the baseline and recovers on a value or explicit null', async t => {
  const h = customHarness(t), field = customKey(h.m);
  h.base('old'); h.set('pending card edit', 'old');
  delete h.s.issue.fields[h.m.jiraFieldId];
  const baseline = h.store.baseline(h.pair.id, field);
  for (let n = 0; n < 3; n++) await customFieldsHandler.run(h.context());
  assert.equal(h.writes().length, 0);
  assert.deepEqual(h.store.baseline(h.pair.id, field), baseline);
  assert.equal(h.store.holdReason('jira', issueId, field), 'Jira did not return the field');
  assert.ok((h.store.status(h.config.flow) as any).heldFields.some((row: any) => row.field === field && row.reason === 'Jira did not return the field'));
  assert.equal(customValues(h.m, h.s.board, h.s.field, h.s.card, h.s.issue).jira, undefined);
  h.s.issue.fields[h.m.jiraFieldId] = 'old';
  await customFieldsHandler.run(h.context());
  assert.equal(h.s.issue.fields[h.m.jiraFieldId], 'pending card edit');
  assert.equal(h.store.holdReason('jira', issueId, field), undefined);
  delete h.s.issue.fields[h.m.jiraFieldId];
  await customFieldsHandler.run(h.context());
  assert.equal(h.writes().length, 1, 'A second omitted answer writes neither side');
  h.s.issue.fields[h.m.jiraFieldId] = null;
  await customFieldsHandler.run(h.context());
  assert.deepEqual(h.s.card.customFieldItems, [], 'Explicit null is a real clear');
  assert.equal(h.store.baseline(h.pair.id, field).value, null);
  assert.equal(h.store.holdReason('jira', issueId, field), undefined);
  h.set('new target', null);
  const planned = h.context(), writes = h.writes().length;
  delete h.s.issue.fields[h.m.jiraFieldId];
  await customFieldsHandler.run(planned);
  assert.equal(h.writes().length, writes, 'A field omitted by the fresh target read cannot be written either');
  assert.equal(h.store.baseline(h.pair.id, field).value, null);
  assert.equal(h.store.holdReason('jira', issueId, field), 'Jira did not return the field');
});

test('M3 edit metadata 4xx holds the mapping across cycles and restart, then retries once per hour', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const createMissing of [true, false]) {
    const h = customHarness(t), field = customKey(h.m);
    h.base('old'); h.set('new', 'old'); h.s.createMissing = createMissing; h.s.editCode = createMissing ? 403 : 400;
    for (let n = 0; n < 3; n++) await customFieldsHandler.run(h.context());
    assert.equal(h.s.editReads, 1);
    assert.equal(h.writes().length, 0);
    assert.match(h.store.holdReason('jira', issueId, field), /Jira edit metadata rejected/);
    assert.equal(h.store.baseline(h.pair.id, field).heldReason, null, 'Metadata failures do not require reactivate');
    const restarted = h.context(); restarted.runtime = {...h.runtime};
    await customFieldsHandler.run(restarted);
    assert.equal(h.s.editReads, 1, 'The retry deadline is durable rather than runtime-local');
    now += 3_599_999;
    await customFieldsHandler.run(h.context());
    assert.equal(h.s.editReads, 1);
    now++;
    await customFieldsHandler.run(h.context());
    assert.equal(h.s.editReads, 2, 'Still rejected: one retry at the hour boundary');
    h.s.editCode = 200;
    now += 3_599_999;
    await customFieldsHandler.run(h.context());
    assert.equal(h.s.editReads, 2, 'The retry failure starts another hourly deadline');
    now++;
    await customFieldsHandler.run(h.context());
    assert.equal(h.s.editReads, 3);
    assert.equal(h.s.issue.fields[h.m.jiraFieldId], 'new');
    assert.equal(h.store.holdReason('jira', issueId, field), undefined);
    assert.equal(h.store.baseline(h.pair.id, field).value, 'new');
  }
});

test('M4 definitions refresh at ten minutes and immediately on a renamed Jira choice before exact-name mapping', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const h = customHarness(t, 'list', selectSchema), field = customKey(h.m);
  h.base(opt2); h.set(opt2, {id: '4', value: 'Low'});
  await customFieldsHandler.run(h.context());
  now += 599_999;
  await customFieldsHandler.run(h.context());
  assert.deepEqual([h.s.boardReads, h.s.fieldsReads], [1, 1]);
  now++;
  await customFieldsHandler.run(h.context());
  assert.deepEqual([h.s.boardReads, h.s.fieldsReads], [2, 2]);
  h.s.issue.fields[h.m.jiraFieldId] = {id: '2', value: 'Blocked'};
  h.s.issue.fields.updated = '2026-11-13T11:00:00Z';
  await customFieldsHandler.run(h.context());
  assert.deepEqual([h.s.boardReads, h.s.fieldsReads], [3, 3], 'The live choice invalidates the just-refreshed cache');
  assert.equal(h.writes().length, 0, 'An old name even in the refreshed metadata cannot override the live Blocked name');
  h.s.field.allowedValues[0].value = 'Blocked';
  await customFieldsHandler.run(h.context());
  assert.deepEqual([h.s.boardReads, h.s.fieldsReads], [4, 4]);
  assert.match(h.store.holdReason('jira', issueId, field), /no mapped counterpart/);
  assert.equal(h.store.baseline(h.pair.id, field).value, opt2);
  await customFieldsHandler.run(h.context());
  assert.deepEqual([h.s.boardReads, h.s.fieldsReads], [4, 4]);
  h.s.board.options[1].value.text = 'Waiting';
  now += 600_000;
  await customFieldsHandler.run(h.context());
  assert.deepEqual([h.s.boardReads, h.s.fieldsReads], [5, 5]);
  assert.match(h.store.holdReason('trello', cardId, field), /no mapped counterpart/);
  assert.equal(h.writes().length, 0, 'The refreshed Trello name also has no counterpart');
  h.s.board.options[1].value.text = 'Low'; h.s.field.allowedValues[0].value = 'High';
  h.s.issue.fields[h.m.jiraFieldId] = {id: '2', value: 'High'};
  await customFieldsHandler.run(h.context());
  assert.deepEqual([h.s.boardReads, h.s.fieldsReads], [6, 6]);
  assert.equal(h.s.card.customFieldItems[0].idValue, opt1);
  assert.equal(h.store.baseline(h.pair.id, field).value, opt1);
  assert.equal(h.store.holdReason('jira', issueId, field), undefined);
});
