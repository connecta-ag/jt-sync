// Offline only. Every Http instance receives a fetch stub; real fetch is forbidden.
// Adapted from the independent FT4 review fixture, with assertions for the six fixes.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture, json, cardId, issueId} from '../test/fixture.ts';
import {JiraClient} from '../clients/jira.ts';
import {TrelloClient} from '../clients/trello.ts';
import {commentsHandler, commentCopy, eligibleComment, noMentions, recoveryLimitMs, lateCopyWindowMs, sourceCopy} from '../comments.ts';
import {attachmentsHandler, attachmentLinks, attachmentUrl} from '../attachments.ts';
import {appendAdf, appendMarkdown, markdownAttachments, adfAttachments, markdownBody, adfBody} from '../footer.ts';
import {bodyAdf, bodyMarkdown, cardBody, issueBody, descriptionHold} from '../fields/description.ts';
import type {CycleContext} from '../engine.ts';
// Every Http instance below uses the reviewer's explicit fetch stub.
const paragraph = (text:string) => ({type:'paragraph',content:[{type:'text',text}]});
const doc = (text:string):any => ({type:'doc',version:1,content:[paragraph(text)]});
const jiraLink:any = {provider:'jira',id:issueId,url:'https://example.atlassian.net/browse/DEMO-1'};
const trelloLink:any = {provider:'trello',id:cardId,url:'https://trello.com/c/test1'};
function harness(t: import('node:test').TestContext) {
  let f: ReturnType<typeof fixture>;
  const state:any = {jc:[], tc:[], actions:[], calls:[], rejectComment:0, rejectDescription:0, lostAnswer:false, delayJira:false, delayedJira:[]};
  f = fixture(t, async(input,init) => {
    const u = new URL(String(input)), p=u.pathname, method=init?.method ?? 'GET';
    const body=init?.body ? JSON.parse(String(init.body)) : undefined;
    state.calls.push({p,method,query:u.searchParams.toString().replace(/(key|token)=[^&]*/g,'$1=STUB'),body});
    if (p==='/rest/api/3/myself') return json({accountId:'engine-jira',displayName:'Engine'});
    if (p==='/1/members/me') return json({id:'engine-trello',fullName:'Engine'});
    if (p===`/rest/api/3/issue/${issueId}/comment`) {
      if(method==='GET') {const start=Number(u.searchParams.get('startAt')??0); return json({comments:state.jc.slice(start,start+100),total:state.jc.length});}
      if(state.rejectComment) return json({},state.rejectComment,{'retry-after':'0'});
      const copy={id:String(9000+state.jc.length),body:body.body,author:{accountId:'engine-jira',displayName:'Engine'},created:new Date(Date.now()+1000).toISOString()};
      (state.delayJira ? state.delayedJira : state.jc).push(copy); state.issue.fields.updated=copy.created;
      if(state.lostAnswer) throw new Error('lost response');
      return json(copy,201);
    }
    if(p.startsWith(`/rest/api/3/issue/${issueId}/comment/`)) {
      if(state.sourceReadError) return json({},state.sourceReadError);
      const source=state.jc.find((c:any)=>c.id===p.split('/').at(-1));
      return source ? json(source) : json({},404);
    }
    if(p===`/1/cards/${cardId}/actions/comments` && method==='POST') {
      if(state.rejectComment) return json({},state.rejectComment,{'retry-after':'0'});
      const copy={id:String(8000+state.tc.length),date:new Date(Date.now()+1000).toISOString(),memberCreator:{id:'engine-trello',fullName:'Engine'},data:{text:body.text,card:{id:cardId}}};
      state.tc.push(copy); state.card.dateLastActivity=copy.date;
      if(state.lostAnswer) throw new Error('lost response');
      return json(copy);
    }
    if(p.startsWith('/1/actions/')&&method==='GET') { // One comment action, fresh: the board feed and the card history are the same store.
      if(state.sourceReadError) return json({},state.sourceReadError);
      const source=[...state.actions,...state.tc].find((x:any)=>x.id===p.split('/').at(-1));
      return source ? json({type:'commentCard',...source}) : json({},404);
    }
    if(p===`/1/cards/${cardId}/actions`) return json(state.tc.filter((a:any)=>!u.searchParams.get('since')||a.date>u.searchParams.get('since')!));
    if(p===`/1/boards/${f.config.trello.boardId}/actions`) {
      let actions=state.actions.filter((a:any)=>a.date>u.searchParams.get('since')!);
      const before=u.searchParams.get('before'); if(before) actions=actions.slice(actions.findIndex((a:any)=>a.id===before)+1);
      return json(actions.slice(0,1000));
    }
    if(p===`/1/cards/${cardId}`) {
      if(method==='PUT') {if(state.rejectDescription) return json({},state.rejectDescription); state.card.desc=body.desc;}
      return json(state.card);
    }
    if(p===`/rest/api/3/issue/${issueId}`) {
      if(method==='PUT') {if(state.rejectDescription) return json({},state.rejectDescription); state.issue.fields.description=body.fields.description;}
      return json(state.issue);
    }
    throw new Error(`Unexpected STUB route ${method} ${p}`);
  });
  state.card={id:cardId,idBoard:f.config.trello.boardId,idList:f.config.trello.defaultListId,name:'Card',desc:appendMarkdown('Human',jiraLink),closed:false,dateLastActivity:new Date(10000).toISOString(),url:trelloLink.url,shortLink:'test1',attachments:[]};
  state.issue={id:issueId,key:'DEMO-1',fields:{project:{id:f.config.jira.projectId},security:null,summary:'Card',description:appendAdf(doc('Human'),trelloLink),updated:new Date(10000).toISOString(),attachment:[]}};
  const pair=f.store.addPair(f.config.flow,cardId,issueId,1000);
  f.store.enable(f.config.flow,new Date(1000).toISOString());
  const runtime:any={gate:f.gate,jira:new JiraClient(f.config,f.jira,f.gate),trello:new TrelloClient(f.config,f.trello,f.gate)};
  const context=():CycleContext=>({config:f.config,store:f.store,runtime,pairs:[pair],cards:[structuredClone(state.card)],issues:[structuredClone(state.issue)],cardMap:new Map([[cardId,structuredClone(state.card)]]),issueMap:new Map([[issueId,structuredClone(state.issue)]])});
  const jc=(id:string,text:string,extra={})=>({id,body:doc(text),author:{accountId:'human',displayName:'Alice'},created:new Date(2000).toISOString(),...extra});
  const action=(id:string,text:string,date=new Date(2000).toISOString())=>({id,date,memberCreator:{id:'human',fullName:'Alice'},data:{text,card:{id:cardId}}});
  return {...f,state,pair,context,jc,action};
}


test('D1: identical comments have distinct copies and a failing pair cannot abort other pairs', async t=>{
  const h=harness(t); h.state.jc=[h.jc('101','Same reply'),h.jc('102','Same reply')];
  await commentsHandler.run(h.context());
  assert.equal(h.state.tc.length,2); assert.equal(h.store.commentLinks(h.pair.id).length,2);
  assert.notEqual(h.store.commentLinks(h.pair.id)[0].destination_id,h.store.commentLinks(h.pair.id)[1].destination_id);
  await commentsHandler.run(h.context()); assert.equal(h.state.tc.length,2);
  const broken=h.store.addPair(h.config.flow,'b'.repeat(24),'654321',1000);
  const pairs=h.store.pairs.bind(h.store); h.store.pairs=flow=>[broken,...pairs(flow).filter(pair=>pair.id!==broken.id)];
  const load=h.context; h.context=()=>{const c=load();c.cardMap.set(broken.card_id,{...h.state.card,id:broken.card_id});c.issueMap.set(broken.issue_id,{...h.state.issue,id:broken.issue_id,fields:{...h.state.issue.fields,project:undefined}});return c;};
  h.state.jc.push(h.jc('103','Other pair still works'));h.state.issue.fields.updated=new Date(3000).toISOString();
  await commentsHandler.run(h.context()); assert.equal(h.state.tc.length,3);
});

test('D2: rejected and expired or deleted-source copies close without blocking either direction', async t=>{
  const h=harness(t);h.state.actions=[h.action('201','Too long')];h.state.rejectComment=400;
  await commentsHandler.run(h.context());
  assert.equal(h.store.commentIntents(h.pair.id)[0].status,'rejected');
  h.state.rejectComment=0;h.state.jc.push(h.jc('101','Other direction'));h.state.issue.fields.updated=new Date(3000).toISOString();
  h.state.actions.push(h.action('202','Same direction',new Date(4000).toISOString()));
  await commentsHandler.run(h.context());assert.equal(h.state.tc.length,1);assert.equal(h.state.jc.length,2);
  const payload=commentCopy('trello','Alice','Unknown');
  h.store.prepareComment(h.pair.id,'trello','gone',payload);const gone=h.store.commentIntents(h.pair.id).find(i=>i.origin_id==='gone')!;h.store.setCommentStatus(gone.id,'unknown');
  h.state.tc.push(h.action('expired','Unknown',new Date().toISOString()));
  h.store.prepareComment(h.pair.id,'trello','expired',payload,Date.now()-recoveryLimitMs-1);const expired=h.store.commentIntents(h.pair.id).find(i=>i.origin_id==='expired')!;h.store.setCommentStatus(expired.id,'unknown');
  await commentsHandler.run(h.context());
  assert.equal(h.store.commentIntent(gone.id)!.status,'not-copied');assert.equal(h.store.commentIntent(expired.id)!.status,'not-copied');
  const row=(h.store.status(h.config.flow) as any).pairs[0];assert.equal(row.commentHold,null);assert.equal(row.commentOutcomes.length,3);
  assert.match(row.commentOutcomes.find((i:any)=>i.origin_id==='gone').reason,/gone/);
  assert.match(row.commentOutcomes.find((i:any)=>i.origin_id==='expired').reason,/ten minutes/);
  assert.equal(h.state.calls.filter((x:any)=>x.method==='POST'&&x.p.endsWith('/comment')&&x.body?.body?.content?.some((p:any)=>p.content?.some((n:any)=>n.text==='Too long'))).length,1);
});

test('D3: provider cursors overlap and provider pair times handle host clock differences', async t=>{
  const h=harness(t), now=Date.now();h.trello.clockOffsetMs=5000;
  h.store.setCursor(h.config.flow,'trelloComments',{since:new Date(now+3600000).toISOString()}); // Upgrade an old host-clock cursor.
  h.state.actions=[h.action('201','First',new Date(now-20000).toISOString())];
  await commentsHandler.run(h.context());assert.equal(h.store.cursor(h.config.flow,'commentPairTime:1:trello'),6000);assert.equal(h.store.cursor<any>(h.config.flow,'trelloComments').since,h.state.actions[0].date);
  h.state.actions.push(h.action('202','Later delivery, earlier provider stamp',new Date(now-25000).toISOString()));
  await commentsHandler.run(h.context());assert.equal(h.store.commentLinks(h.pair.id).length,2);
  await commentsHandler.run(h.context());assert.equal(h.store.commentLinks(h.pair.id).length,2);
  const reads=h.state.calls.filter((x:any)=>x.p.includes('/boards/')&&x.p.endsWith('/actions'));
  assert.equal(new URLSearchParams(reads[1].query).get('since'),new Date(now-20000-120000).toISOString());
  const pair={...h.pair,created_at:10000};
  assert.equal(eligibleComment(pair,'trello','prepair',new Date(11000).toISOString(),[],false,15000),false);
  assert.equal(eligibleComment(pair,'trello','postpair',new Date(9000).toISOString(),[],false,5000),true);
  assert.equal(eligibleComment(pair,'trello','fallback',new Date(9000).toISOString(),[]),true);
  h.store.pause(h.config.flow,'Paused');h.state.actions.push(h.action('203','Queued while paused',new Date(now-10000).toISOString()));
  await commentsHandler.run(h.context());assert.ok(h.store.commentIntents(h.pair.id).some(intent=>intent.origin_id==='203'&&intent.status==='pending'));assert.equal(h.state.jc.length,2);
  h.store.resume(h.config.flow);await commentsHandler.run(h.context());assert.equal(h.state.jc.length,3);
  h.trello.clockOffsetMs=-5000;
  assert.equal(h.context().runtime.trello!.clockOffsetMs,-5000);
});

test('D5: comments preserve readable tables status emoji and link titles and skip empty content', async t=>{
  const h=harness(t), source:any={type:'doc',version:1,content:[{type:'paragraph',content:[{type:'status',attrs:{text:'DO NOT SHIP'}},{type:'emoji',attrs:{text:':smile:'}},{type:'text',text:'contract',marks:[{type:'link',attrs:{href:'https://example.invalid/contract',title:'Use signed contract only'}}]}]},{type:'table',content:[{type:'tableRow',content:['1','23'].map(x=>({type:'tableCell',content:[paragraph(x)]}))},{type:'tableRow',content:['12','3'].map(x=>({type:'tableCell',content:[paragraph(x)]}))}]}]};
  const copy=commentCopy('jira','Alice',source);
  assert.match(copy.markdown,/DO NOT SHIP/);assert.match(copy.markdown,/:smile:/);assert.match(copy.markdown,/\(Use signed contract only\)/);assert.match(copy.markdown,/1 \| 23\n12 \| 3/);
  assert.doesNotMatch(copy.markdown,/omitted/);
  h.state.jc=[h.jc('101','',{body:{type:'doc',version:1,content:[{type:'mediaSingle',content:[{type:'media',attrs:{id:'file'}}]}]}})];
  await commentsHandler.run(h.context());assert.equal(h.state.tc.length,0);
  const result=(h.store.status(h.config.flow) as any).pairs[0].commentOutcomes[0];assert.equal(result.status,'not-copied');assert.match(result.reason,/No readable content/);
});

test('D6: attachment footers cap at twenty lines and a definite rejection holds without retry', async t=>{
  const h=harness(t);h.state.issue.fields.attachment=Array.from({length:100},(_,i)=>({id:String(i+1),filename:'A'.repeat(200)+'.txt'}));h.state.rejectDescription=400;
  for(let i=0;i<3;i++)await attachmentsHandler.run(h.context());
  const attempts=h.state.calls.filter((x:any)=>x.method==='PUT');assert.equal(attempts.length,1);assert.ok(attempts[0].body.desc.length<16384);assert.match(attempts[0].body.desc,/and 80 more on Jira/);
  const rows=markdownAttachments(attempts[0].body.desc);assert.equal(rows.filter(row=>!row.more).length,20);assert.equal(rows.at(-1)!.name,'and 80 more on Jira');
  assert.equal(appendMarkdown(attempts[0].body.desc,jiraLink),attempts[0].body.desc);
  const files=attachmentLinks(Array.from({length:25},(_,i)=>({name:'File '+i,url:'https://trello.com/file/'+i})),jiraLink.url);
  const adf=appendAdf(doc('Human'),trelloLink,files);assert.deepEqual(adfAttachments(adf),files);assert.equal(files.at(-1)!.name,'and 5 more on Trello');assert.deepEqual(appendAdf(adf,trelloLink),adf);
  assert.match(h.store.holdReason('jira',issueId,'footer')!,/HTTP 400/);assert.equal(h.store.pauseReason(h.config.flow),undefined);
});

test('D8: a backlog reads Jira comments once and copies ten with fresh target snapshots', async t=>{
  const h=harness(t);h.state.actions=Array.from({length:25},(_,i)=>h.action(String(300+i),'Distinct '+i));
  await commentsHandler.run(h.context());
  assert.equal(h.state.calls.filter((x:any)=>x.p.includes('/boards/')&&x.p.endsWith('/actions')).length,1);
  assert.equal(h.state.calls.filter((x:any)=>x.p.endsWith('/comment')&&x.method==='GET').length,1);
  assert.equal(h.state.jc.length,10);assert.equal(h.store.commentLinks(h.pair.id).length,10);assert.equal(h.store.commentIntents(h.pair.id).filter(i=>i.status==='pending').length,15);
  assert.equal(h.store.pauseReason(h.config.flow),undefined);
});


test('B1: late copies are adopted after expiry without echo and matching is limited to seven days',async t=>{
  const h=harness(t);let now=1800000000000;t.mock.method(Date,'now',()=>now);
  const original=h.action('201','Approved scope',new Date(now-1000).toISOString());
  h.state.actions=[original];h.state.tc=[original];h.state.delayJira=true;h.state.lostAnswer=true;
  await commentsHandler.run(h.context());
  const intent=h.store.commentIntents(h.pair.id).find(i=>i.origin_id==='201')!;
  assert.equal(h.store.commentIntent(intent.id)!.status,'unknown');assert.equal(h.state.delayedJira.length,1);
  now+=recoveryLimitMs+1;h.state.lostAnswer=false;h.state.delayJira=false;
  await commentsHandler.run(h.context());assert.equal(h.store.commentIntent(intent.id)!.status,'not-copied');
  const copy=commentCopy('trello','Alice','Approved scope');
  h.store.prepareComment(h.pair.id,'trello','old',copy,now-lateCopyWindowMs-1);
  const old=h.store.commentIntents(h.pair.id).find(i=>i.origin_id==='old')!;h.store.setCommentStatus(old.id,'not-copied');
  assert.deepEqual(h.store.lateCommentIntents(h.pair.id,now-lateCopyWindowMs).map(i=>i.id),[intent.id]);
  h.state.jc.push(...h.state.delayedJira); // Visibility can change without another updated timestamp.
  await commentsHandler.run(h.context());await commentsHandler.run(h.context());
  assert.equal(h.state.tc.length,1);assert.equal(h.store.commentLinks(h.pair.id).length,1);
  assert.equal(h.store.commentLinks(h.pair.id)[0].destination_id,h.state.delayedJira[0].id);
  assert.equal(h.store.commentIntent(intent.id)!.status,'complete');assert.equal(h.store.commentIntent(old.id)!.status,'not-copied');
  // A Trello action can arrive after the card-comment cache was read earlier in the cycle.
  const jiraSource=h.jc('301','Reverse late copy');h.state.jc.push(jiraSource);
  const reverse=commentCopy('jira','Alice',jiraSource.body);
  h.store.prepareComment(h.pair.id,'jira',jiraSource.id,reverse,now-1000);
  const reverseIntent=h.store.commentIntents(h.pair.id).find(i=>i.origin_id===jiraSource.id)!;h.store.setCommentStatus(reverseIntent.id,'not-copied');
  const late={...h.action('late-trello',reverse.markdown,new Date(now).toISOString()),memberCreator:{id:'engine-trello',fullName:'Engine'}};
  h.state.actions.push(late); // Deliberately absent from tc: the board feed sees it before the cached history.
  await commentsHandler.run(h.context());
  assert.equal(h.store.commentIntent(reverseIntent.id)!.status,'complete');
  assert.ok(h.store.commentLinks(h.pair.id).some(link=>link.origin_id===jiraSource.id&&link.destination_id===late.id));
  assert.ok(!h.store.commentIntents(h.pair.id).some(i=>i.origin_provider==='trello'&&i.origin_id===late.id));
});

test('M1: inline block and embed smart links survive comments alone and mixed with text',async t=>{
  const h=harness(t);
  for(const [index,type] of ['inlineCard','blockCard','embedCard'].entries()){
    const url='https://example.invalid/approved-design/'+type;
    const node={type,attrs:{url}};
    const body:any={type:'doc',version:1,content:[type==='inlineCard'?{type:'paragraph',content:[node]}:node]};
    const copy=commentCopy('jira','Alice',body);assert.equal(copy.readable,true);assert.ok(copy.markdown.includes(url));
    h.state.jc.push(h.jc(String(101+index),'',{body}));
  }
  const mixed:any={type:'doc',version:1,content:[{type:'paragraph',content:[{type:'text',text:'Read '},{type:'inlineCard',attrs:{url:'https://example.invalid/mixed'}},{type:'text',text:' now.'}]}]};
  h.state.jc.push(h.jc('104','',{body:mixed}));
  await commentsHandler.run(h.context());
  assert.equal(h.state.tc.length,4);assert.equal(h.store.commentLinks(h.pair.id).length,4);
  for(const type of ['inlineCard','blockCard','embedCard'])assert.ok(h.state.tc.some((comment:any)=>comment.data.text.includes('/approved-design/'+type)));
  assert.ok(h.state.tc.some((comment:any)=>comment.data.text.includes('Read https://example.invalid/mixed now.')));
  assert.ok(h.store.commentIntents(h.pair.id).every(i=>i.status==='complete'));
});

test('S1: the gate sends a pending first copy only while its fresh source is unchanged, unrestricted and on the pair',async t=>{
  const h=harness(t);
  const toTrello=(id:string)=>{const i=h.store.commentIntents(h.pair.id).find(x=>x.origin_id===id)!;const copy=JSON.parse(i.payload);
    return h.gate.execute({provider:'trello',action:'comment',cardId,text:copy.markdown},{pair:h.pair.id,commentIntent:i.id,expected:h.state.card.dateLastActivity});};
  const toJira=(id:string)=>{const i=h.store.commentIntents(h.pair.id).find(x=>x.origin_id===id)!;const copy=JSON.parse(i.payload);
    return h.gate.execute({provider:'jira',action:'comment',issueId,body:copy.adf},{pair:h.pair.id,commentIntent:i.id,expected:h.state.issue.fields.updated});};
  // The reported case: a payload from before the source was redacted.
  h.state.jc=[h.jc('99','[redacted]')];
  h.store.prepareComment(h.pair.id,'jira','99',commentCopy('jira','Alice',doc('secret text')));
  await assert.rejects(toTrello('99'),/not built from a checked source/);
  h.store.prepareComment(h.pair.id,'jira','98',sourceCopy('jira','Alice',doc('secret text')));h.state.jc.push(h.jc('98','[redacted]'));
  await assert.rejects(toTrello('98'),/Source comment changed/);
  h.store.prepareComment(h.pair.id,'jira','97',sourceCopy('jira','Alice',doc('Fine')));h.state.jc.push(h.jc('97','Fine',{visibility:{type:'role',value:'Developers'}}));
  await assert.rejects(toTrello('97'),/Restricted/);
  h.store.prepareComment(h.pair.id,'jira','95',sourceCopy('jira','Alice',doc('Internal JSM note')));h.state.jc.push(h.jc('95','Internal JSM note',{jsdPublic:false}));
  await assert.rejects(toTrello('95'),/Restricted/);
  // The other direction, including a comment action of another card.
  h.state.actions=[h.action('201','[redacted]'),{...h.action('202','Elsewhere'),data:{text:'Elsewhere',card:{id:'c'.repeat(24)}}}];
  h.store.prepareComment(h.pair.id,'trello','201',sourceCopy('trello','Alice','secret text'));
  await assert.rejects(toJira('201'),/Source comment changed/);
  h.store.prepareComment(h.pair.id,'trello','202',sourceCopy('trello','Alice','Elsewhere'));
  await assert.rejects(toJira('202'),/not a comment on the paired card/);
  assert.equal(h.writes().length,0);
  assert.ok(!JSON.stringify(h.state.calls).includes('secret text'));
  // Unchanged sources are still copied in both directions.
  h.store.prepareComment(h.pair.id,'jira','96',sourceCopy('jira','Alice',doc('Fine')));h.state.jc.push(h.jc('96','Fine'));
  h.store.prepareComment(h.pair.id,'trello','203',sourceCopy('trello','Alice','Fine'));h.state.actions.push(h.action('203','Fine'));
  assert.equal((await toTrello('96')).sent,true);assert.equal((await toJira('203')).sent,true);
});

test('S2: a source edited, redacted, deleted or restricted before the first send is rebuilt or closed; sent and unknown copies keep their payload',async t=>{
  const h=harness(t);
  h.state.jc=[h.jc('101','secret one'),h.jc('102','secret two'),h.jc('103','secret three')];h.state.actions=[h.action('201','secret four')];
  h.state.rejectComment=429;await commentsHandler.run(h.context()); // Answered 429: nothing created, the copies stay pending.
  assert.equal(h.store.commentIntents(h.pair.id).filter(i=>i.status==='pending').length,4);
  h.state.jc[0].body=doc('[redacted]');h.state.jc.splice(1,1);h.state.jc[1].visibility={type:'role',value:'Developers'};h.state.actions[0].data.text='[redacted] by Trello';
  const before=h.state.calls.length;h.state.rejectComment=0;await commentsHandler.run(h.context());
  assert.ok(!JSON.stringify(h.state.calls.slice(before).filter((x:any)=>x.method==='POST')).includes('secret'),'No earlier text is sent after the edit');
  assert.ok(h.state.tc.some((x:any)=>x.data.text.includes('[redacted]')));assert.ok(h.state.jc.some((x:any)=>JSON.stringify(x.body).includes('[redacted] by Trello')));
  const outcome=(id:string)=>h.store.commentIntents(h.pair.id).find(i=>i.origin_id===id)!;
  assert.equal(outcome('101').status,'complete');assert.equal(outcome('201').status,'complete');
  assert.deepEqual([outcome('102').status,outcome('102').reason],['not-copied','Source comment is gone']);
  assert.deepEqual([outcome('103').status,outcome('103').reason],['not-copied','Source comment is restricted']);
  // A copy whose outcome is unknown is never rebuilt or resent, even after its source changes.
  h.state.jc.push(h.jc('104','before'));h.state.issue.fields.updated=new Date(5000).toISOString();h.state.lostAnswer=true;
  await commentsHandler.run(h.context());h.state.lostAnswer=false;
  const unknown=outcome('104');assert.equal(unknown.status,'unknown');
  h.state.tc.pop();h.state.jc.at(-1).body=doc('after');const posts=h.state.calls.filter((x:any)=>x.method==='POST').length;
  await commentsHandler.run(h.context());
  assert.equal(outcome('104').payload,unknown.payload);assert.equal(h.state.calls.filter((x:any)=>x.method==='POST').length,posts);
});

test('S3: a source read that fails at the write gate keeps an unsent copy pending with a visible hold, then recovers',async t=>{
  for(const origin of ['jira','trello'] as const) for(const status of [403,503]) await t.test(`${origin} source HTTP ${status}`,async t=>{
    const h=harness(t);
    if(origin==='jira') h.state.jc=[h.jc('101','Copy after access returns')];
    else h.state.actions=[h.action('201','Copy after access returns')];
    const runtime=h.context().runtime;
    let blocked=true;
    // Source preparation succeeds, then provider access fails before dispatch.
    if(origin==='jira') {
      const read=runtime.jira!.comment.bind(runtime.jira);
      runtime.jira!.comment=async(...args)=>{h.state.sourceReadError=0;const value=await read(...args);h.state.sourceReadError=blocked?status:0;return value;};
    } else {
      const read=runtime.trello!.commentAction.bind(runtime.trello);
      runtime.trello!.commentAction=async(...args)=>{h.state.sourceReadError=0;const value=await read(...args);h.state.sourceReadError=blocked?status:0;return value;};
    }
    for(let cycle=0;cycle<2;cycle++) {
      await commentsHandler.run(h.context());
      assert.equal(h.store.commentIntents(h.pair.id)[0].status,'pending');
      assert.equal(h.writes().length,0,'A failed source read cannot send a comment');
      const view=h.store.status(h.config.flow) as {pairs:{id:number;commentHold:string|null}[]};
      assert.match(view.pairs.find(p=>p.id===h.pair.id)!.commentHold!,/retrying next cycle/);
    }
    blocked=false;h.state.sourceReadError=0;
    await commentsHandler.run(h.context());
    assert.equal(h.store.commentIntents(h.pair.id)[0].status,'complete');
    assert.equal(h.store.commentLinks(h.pair.id).length,1);
    assert.equal(h.writes().length,1);
    await commentsHandler.run(h.context());
    assert.equal(h.writes().length,1,'Recovery does not repeat the copy');
    assert.equal(h.store.holdReason('jira',issueId,'comments'),undefined);
  });
});
