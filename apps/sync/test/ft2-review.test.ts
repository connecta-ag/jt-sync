import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture, json, issueId} from './fixture.ts';
import {JiraClient} from '../clients/jira.ts';
import {TrelloClient} from '../clients/trello.ts';
import {Engine} from '../engine.ts';
import {titleHandler} from '../fields/title.ts';
import {descriptionHandler, bodyAdf, cardBody, issueBody, bodyMarkdown} from '../fields/description.ts';
import {statusHandler, archiveHandler} from '../fields/status.ts';
import {pairingHandler} from '../pairing.ts';
import {appendAdf, appendMarkdown} from '../footer.ts';
import type {TestContext} from 'node:test';

const cardId=Math.floor(Date.parse('2026-11-13T12:00:10Z')/1000).toString(16)+'0000000000000001';

// Adapted from the independent FT2 review (review-sol-repro.mts). No real fetch fallback exists. Unknown routes throw. All state files use /tmp.
function setup(t: TestContext, paired = true) {
  const enabled = '2026-11-13T12:00:00Z', created = '2026-11-13T12:00:10Z';
  let f: any;
  let card: any, issue: any;
  let now = '2026-11-13T12:03:00Z';
  let failReadback = false;
  let loseTransitionResponse = false;
  let stripNextStrongMark = false;
  const records = {cards: [] as any[], issues: [] as any[]};
  const rawRequests: any[] = [];
  f = fixture(t, async (input, init) => {
    const u = new URL(String(input)), method = init?.method ?? 'GET', p = u.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    rawRequests.push({method, route: p + u.search, body});
    if (method === 'GET') {
      if (p.endsWith('/search/jql')) return json({issues: records.issues, isLast: true});
      if (/\/boards\/[^/]+\/cards$/.test(p)) return json(records.cards);
      if (/\/lists\/[^/]+$/.test(p)) return json({idBoard:f.config.trello.boardId, closed:false});
      if (p.endsWith('/actions')) return json([{date:created,data:{board:{id:f.config.trello.boardId}}}]);
      if (p.endsWith('/transitions')) return json({transitions:f.config.status.lists.map((x:any)=>({id:'t'+x.defaultStatusId,to:{id:x.defaultStatusId}}))});
      if (/\/cards\/[^/]+$/.test(p)) return json(card);
      if (/\/issue\/[^/]+$/.test(p)) {
        if (failReadback && u.searchParams.get('fields')?.includes('updated')) {failReadback=false; return json({},503);}
        return json(issue);
      }
    }
    if (method === 'PUT' && /\/cards\/[^/]+$/.test(p)) {Object.assign(card,body);card.dateLastActivity=now; return json(card);}
    if (method === 'PUT' && /\/issue\/[^/]+$/.test(p)) {Object.assign(issue.fields,body.fields);if(stripNextStrongMark&&body.fields.description){stripNextStrongMark=false;const walk=(n:any)=>{if(n.marks)n.marks=n.marks.filter((m:any)=>m.type!=='strong');for(const child of n.content??[])walk(child);};walk(issue.fields.description);}issue.fields.updated=now;return new Response(null,{status:204});}
    if (method === 'POST' && p.endsWith('/transitions')) {issue.fields.status.id=body.transition.id.slice(1);issue.fields.updated=now;if(loseTransitionResponse){loseTransitionResponse=false;throw new Error('simulated lost response after server commit');}return new Response(null,{status:204});}
    if (method === 'POST' && p.endsWith('/issue')) {Object.assign(issue.fields,body.fields);if(!records.issues.some(x=>x.id===issue.id))records.issues.push(issue);return json({id:issueId,key:'DEMO-1'},201);}
    if (method === 'POST' && p.endsWith('/cards')) {Object.assign(card,{name:body.name,desc:body.desc,idList:body.idList});records.cards=[card];return json(card,201);}
    throw new Error('Unexpected stub route '+method+' '+p);
  });
  const backlog = f.config.status.lists.find((x:any)=>x.name==='Backlog').listId;
  const tLink = {provider:'trello' as const,id:cardId,url:'https://trello.com/c/short1'};
  const jLink = {provider:'jira' as const,id:issueId,url:'https://example.atlassian.net/browse/DEMO-1'};
  const adf = (s:string) => appendAdf(bodyAdf(cardBody(s).blocks),tLink);
  card = {id:cardId,idBoard:f.config.trello.boardId,idList:backlog,name:'DEMO-1 ⁃ old title',desc:appendMarkdown('base',jLink),closed:false,shortLink:'short1',url:tLink.url,dateLastActivity:created};
  issue = {id:issueId,key:'DEMO-1',fields:{project:{id:f.config.jira.projectId},security:null,summary:'old title',description:adf('base'),created,updated:created,status:{id:'10100',name:'Backlog'}}};
  records.cards=[card];records.issues=[issue];
  f.store.enable(f.config.flow,enabled);
  const runtime:any={gate:f.gate,jira:new JiraClient(f.config,f.jira,f.gate),trello:new TrelloClient(f.config,f.trello,f.gate),missing:{}};
  let pair:any;
  if (paired) {
    const intent=f.store.prepareIntent(f.config.flow,'trello',cardId,'jira',{title:'old title',origin:tLink});
    pair=f.store.completeIntent(intent,cardId,issueId,'DEMO-1',tLink.url,'old title');
    f.store.setBaseline(pair.id,'description',cardBody('base').blocks);
    f.store.setBaseline(pair.id,'status',backlog);
  }
  const engine=(handlers:any[]=[pairingHandler,archiveHandler,titleHandler,descriptionHandler,statusHandler])=>{const e=new Engine(f.config,f.store,runtime,{sync:false});for(const h of handlers)e.register(h);return e;};
  return {f,card,issue,records,runtime,pair,engine,tLink,jLink,adf,rawRequests,setNow:(s:string)=>now=s,failNextReadback:()=>failReadback=true,loseNextTransitionResponse:()=>loseTransitionResponse=true,stripNextStrongMark:()=>stripNextStrongMark=true};
}
const textOf=(s:any)=>JSON.stringify(issueBody(s.fields.description).blocks);

test('FT2 review fix 1: a title write in the same cycle does not change the description conflict winner',async t=>{
  const s=setup(t);
  s.card.desc=appendMarkdown('older Trello human edit',s.jLink);
  s.card.dateLastActivity='2026-11-13T12:01:00Z';
  s.issue.fields.summary='new title';
  s.issue.fields.description=s.adf('newer Jira human edit');
  s.issue.fields.updated='2026-11-13T12:02:00Z';
  await s.engine().cycle();
  assert.match(textOf(s.issue),/newer Jira human edit/,'The later human description must win; title sync changed the card timestamp');
});

test('FT2 review fix 1: a description write in the same cycle does not change the status conflict winner',async t=>{
  const s=setup(t);
  const doing=s.f.config.status.lists.find((x:any)=>x.name==='Doing').listId;
  const review=s.f.config.status.lists.find((x:any)=>x.name==='In Review').listId;
  // Newer Trello list + body, older Jira status. No other human edits occur during the cycle.
  s.card.idList=doing;s.card.desc=appendMarkdown('new Trello body',s.jLink);s.card.dateLastActivity='2026-11-13T12:02:00Z';
  s.issue.fields.status.id='10102';s.issue.fields.updated='2026-11-13T12:01:00Z';
  await s.engine().cycle();
  assert.equal(s.card.idList,doing,'The later human move to Doing must win; the description sync changed Jira updated');
});

test('FT2 review fix 2: a footer look-alike in a code fence stays human text on both sides',async t=>{
  const s=setup(t);
  const example='┆Card is synchronized with this [Jira Task](https://example.atlassian.net/browse/DEMO-777#jt-sync-v1:jira:777)';
  // A person replaces their description with instructions quoting an existing footer.
  s.card.desc='Example to copy:\n\n```text\n'+example+'\n```';
  s.card.dateLastActivity='2026-11-13T12:01:00Z';
  await s.engine().cycle();
  assert.ok(s.card.desc.includes(example),'The title footer repair must not rewrite the contents of a fenced code block');
  assert.match(textOf(s.issue),/DEMO-777/,'The example reaches Jira as human text');
});

test('FT2 review fix 3: the title filter does not hide a stored create intent from recovery',async t=>{
  const s=setup(t,false);
  s.f.config.pairTitleFilter='isolated-run-123';
  s.card.name='human renamed the origin';
  const intent=s.f.store.prepareIntent(s.f.config.flow,'trello',cardId,'jira',{title:'isolated-run-123',origin:s.tLink});
  s.f.store.setIntentStatus(intent.id,'unknown');
  // The counterpart already exists, with the exact valid origin marker.
  s.issue.fields.created=new Date().toISOString();s.issue.fields.updated=s.issue.fields.created;
  s.records.issues=[s.issue];
  await s.engine([pairingHandler]).cycle();
  const hidden=s.f.store.pairs(s.f.config.flow).length;
  delete s.f.config.pairTitleFilter;
  await s.engine([pairingHandler]).cycle();
  assert.equal(s.f.store.pairs(s.f.config.flow).length,1,'Control: without the filter, the identical source and counterpart recover');
  assert.equal(hidden,1,'Recovery must use the stored intent, even after its source title no longer matches the filter');
});

test('FT2 review fix 4: a pending intent whose origin gained an existing link creates nothing',async t=>{
  const s=setup(t,false);
  s.records.issues=[{...s.issue,id:'777',key:'DEMO-777',fields:{...s.issue.fields,created:'2026-11-13T11:00:00Z',updated:'2026-11-13T11:00:00Z',summary:'Existing linked task',description:null}}];
  s.card.name='human source';
  const intent=s.f.store.prepareIntent(s.f.config.flow,'trello',cardId,'jira',{title:'human source',origin:s.tLink});
  // This is the state after a definite 429, or an earlier dry-run.
  s.card.desc='Human body\n\n┆Card is synchronized with this [Jira Task](https://example.atlassian.net/browse/DEMO-777)';
  await s.engine([pairingHandler]).cycle();
  assert.equal(s.f.writes().length,0,'A pending intent must not create a second counterpart after the source gains a link');
});

test('FT2 review fix 5: an uncertain archive Done transition is never sent twice',async t=>{
  const s=setup(t);
  s.card.closed=true;s.loseNextTransitionResponse();
  await s.engine().cycle();
  assert.equal(s.issue.fields.status.id,'10001');
  assert.equal(s.f.store.suspension(s.pair.id),undefined);
  // This edit occurs after the first complete cycle, before the next poll. It is not a read/write gap.
  s.issue.fields.status.id='10506';s.issue.fields.updated='2026-11-13T12:04:00Z';
  await s.engine().cycle();
  const transitions=s.f.writes().filter((x:any)=>x.path.endsWith('/transitions'));
  assert.equal(transitions.length,1,'One archive event must not dispatch a second Done transition');
  assert.ok(s.f.store.suspension(s.pair.id));
  assert.ok((s.f.store.heldFields() as any[]).some(row=>row.reason==='archive: Done not confirmed'));
});

test('FT2 review fix 2: on Jira only the trailing footer paragraph is the engine footer',async t=>{
  const s=setup(t);
  const footer=appendAdf(null,s.tLink).content[0];
  const quoted={type:'codeBlock',content:[{type:'text',text:'https://trello.com/c/x#jt-sync-v1:trello:'+cardId}]};
  const doc={type:'doc' as const,version:1 as const,content:[footer,{type:'paragraph',content:[{type:'text',text:'Human text below'}]},quoted]};
  assert.equal(JSON.stringify(issueBody(doc).blocks).includes('Human text below'),true);
  const appended=appendAdf(doc,s.tLink);
  assert.deepEqual(appended.content.slice(0,3),doc.content,'Look-alikes are kept and a footer is added at the end');
  assert.deepEqual(issueBody(appended).blocks,issueBody(doc).blocks);
});
