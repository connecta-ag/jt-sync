// The fake provider of the FT7 recheck (fast-track/FT7/recheck-sol-copies-repros/harness.mts), ported with static
// imports and a provider clock: the real Http, clients and write gate over in-memory records, no network.
/* eslint-disable @typescript-eslint/no-explicit-any */
import { fixture, json } from './fixture.ts';
import { JiraClient } from '../clients/jira.ts';
import { TrelloClient } from '../clients/trello.ts';
import { Engine } from '../engine.ts';
import { pairingHandler } from '../pairing.ts';
import { appendAdf, appendMarkdown } from '../footer.ts';

const now = Date.now(), enabled = now - 7200000;
const idAt = (ms: number, n: number) => Math.floor(ms / 1000).toString(16) + n.toString(16).padStart(16, '0');
const p = (text: string) => ({type:'paragraph',content:[{type:'text',text}]});
const doc = (...content: any[]): any => ({type:'doc',version:1,content});

export function setup(t: any) {
  let f: any;
  const cards = new Map<string, any>(), issues = new Map<string, any>();
  const hiddenIssues = new Set<string>(), hiddenCards = new Set<string>(), hiddenDiscoveryIssues = new Set<string>();
  const errors = new Map<string, number | 'timeout'>();
  const writeErrors = new Map<string, number>(); // 'METHOD /path' answered with this status instead of applied.
  let next = 100;
  const boardLabels=[{id:'aaaaaaaaaaaaaaaaaaaaaaab',idBoard:'000000000000000000000001',name:'Label A',color:null}];
  const rejectCreates=new Set<string>();
  const quietWrites: string[] = []; // Paths of writes sent with notifyUsers=false.
  let beforeGet: ((u: URL) => void) | undefined, transformDescription: ((v: any) => any) | undefined;
  let dropCreateResponse = false, dropCleanupResponse = false;
  const clock = {skewMs: 0};
  f = fixture(t, async (input: any, init: any) => {
    const response = await answer(input, init);
    // The provider's own clock, for the creator time window: a Date header shifted by the skew.
    if (clock.skewMs) { const headers = new Headers(response.headers); headers.set('date', new Date(Date.now() + clock.skewMs).toUTCString()); return new Response(response.body, {status: response.status, headers}); }
    return response;
  });
  async function answer(input: any, init: any): Promise<Response> {
    const u = new URL(String(input)), route = u.pathname, method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (method !== 'GET' && u.searchParams.get('notifyUsers') === 'false') quietWrites.push(route);
    if (method === 'GET') {
      beforeGet?.(u);
      if (route === '/rest/api/3/myself') return json({accountId:'engine'});
      if (route === '/1/members/me') return json({id:'engine'});
      if (/\/boards\/[^/]+\/actions$/.test(route)) return json([]);
      if (/\/boards\/[^/]+\/members$/.test(route)) return json((f.config.users ?? []).map((u:any)=>({id:u.trelloMemberId,fullName:u.displayName})));
      if (/\/boards\/[^/]+\/labels$/.test(route)) return json(boardLabels);
      if (/\/labels\/[^/]+$/.test(route)) return json({idBoard:f.config.trello.boardId});
      if (/\/boards\/[^/]+\/customFields$/.test(route)) return json([...(f.config.customFields ?? []).map((m:any)=>({id:m.trelloFieldId,idModel:f.config.trello.boardId,name:'Priority',type:m.trelloType,options:Object.keys(m.optionMap ?? {}).map(id=>({id,value:{text:id}}))})),...(f.config.footerFields ?? []).map((m:any)=>({id:m.trelloFieldId,idModel:f.config.trello.boardId,name:'Field '+m.trelloFieldId,type:'text'}))]);
      const meta={priority:{id:'priority',name:'Priority',schema:{type:'priority',system:'priority'},operations:['set'],required:false,allowedValues:[{id:'2',name:'High'},{id:'3',name:'Medium'},{id:'4',name:'Low'}],defaultValue:{id:'3'}}};
      if (route.includes('/createmeta/')) return json({fields:Object.values(meta).map((m:any)=>({...m,fieldId:m.id})),total:1});
      if (route.endsWith('/editmeta')) return json({fields:meta});
      if (route.endsWith('/transitions')) return json({transitions:f.config.status.lists.map((l:any)=>({id:l.defaultStatusId,to:{id:l.defaultStatusId}}))});
      if (route.endsWith('/comment')) return json({comments:[],total:0});
      const err = errors.get(route);
      if (err === 'timeout') throw new DOMException('fake timeout', 'TimeoutError');
      if (err) return json({}, err, err === 429 ? {'retry-after':'0'} : undefined);
      if (route.endsWith('/search/jql')) {
        const jql = u.searchParams.get('jql') ?? '';
        const idList = jql.match(/id in \(([^)]+)\)/)?.[1]?.split(',');
        return json({issues:[...issues.values()].filter(i => !hiddenIssues.has(i.id) && (idList || !hiddenDiscoveryIssues.has(i.id)) && (!idList || idList.includes(i.id))),isLast:true});
      }
      if (/\/boards\/[^/]+\/cards$/.test(route)) return json([...cards.values()].filter(c=>!hiddenCards.has(c.id)));
      if (/\/lists\/[^/]+$/.test(route)) return json({idBoard:f.config.trello.boardId,closed:false});
      const ca = route.match(/\/cards\/([^/]+)\/actions$/);
      if (ca && u.searchParams.get('filter')==='commentCard') return json([]);
      if (ca) {const c = cards.get(ca[1]); return json(c ? [{type:c.creationType ?? 'createCard',idMemberCreator:Object.hasOwn(c,'creator') ? c.creator : 'engine',date:c.createdAt,data:{board:{id:c.idBoard},...(c.sourceId ? {cardSource:{id:c.sourceId}} : {})}}] : [], c ? 200 : 404);}
      const cm = route.match(/\/cards\/([^/]+)$/);
      if (cm) return json(cards.get(cm[1]) ?? {},cards.has(cm[1]) ? 200 : 404);
      const im = route.match(/\/issue\/([^/]+)$/);
      if (im) { const i = issues.get(im[1]) ?? [...issues.values()].find(i=>i.key===im[1]); return json(i ?? {},i ? 200 : 404); }
    }
    const writeError = method === 'GET' ? undefined : writeErrors.get(method + ' ' + route);
    if (writeError) return json({errorMessages:['rejected by the fake provider']}, writeError, writeError === 429 ? {'retry-after':'0'} : undefined);
    if (method === 'PUT' && /\/cards\/[^/]+$/.test(route)) {
      const c = cards.get(route.split('/').at(-1)!); Object.assign(c, body);
      if (body.desc !== undefined && transformDescription) c.desc = transformDescription(c.desc);
      if (body.desc !== undefined && dropCleanupResponse) {dropCleanupResponse=false; throw new Error('lost cleanup response');}
      return json(c);
    }
    if (method === 'POST' && route.endsWith('/transitions')) {const i=issues.get(route.split('/').at(-2)!);i.fields.status.id=body.transition.id; return new Response(null,{status:204});}
    if (method === 'PUT' && /\/cards\/[^/]+\/customField\/[^/]+\/item$/.test(route)) {const c=cards.get(route.split('/')[3]);const field=route.split('/')[5];c.customFieldItems=c.customFieldItems.filter((x:any)=>x.idCustomField!==field);c.customFieldItems.push({idCustomField:field,...body});return json({});}
    if (method === 'PUT' && /\/issue\/[^/]+$/.test(route)) {
      const i = issues.get(route.split('/').at(-1)!); Object.assign(i.fields, body.fields);
      if (body.update?.labels) for(const entry of body.update.labels) {if(entry.add)i.fields.labels.push(entry.add);if(entry.remove)i.fields.labels=i.fields.labels.filter((v:string)=>v!==entry.remove);}
      if (body.fields?.description && transformDescription) i.fields.description = transformDescription(i.fields.description);
      return new Response(null,{status:204});
    }
    if (method === 'PUT' && route.endsWith('/assignee')) {const i=issues.get(route.split('/').at(-2)!);i.fields.assignee=body.accountId?{accountId:body.accountId}:null;return new Response(null,{status:204});}
    if (method === 'POST' && /\/cards\/[^/]+\/idMembers$/.test(route)) {const c=cards.get(route.split('/')[3]);c.idMembers.push(body.value);return json(c);}
    if (method === 'POST' && /\/cards\/[^/]+\/idLabels$/.test(route)) {const c=cards.get(route.split('/')[3]);c.idLabels.push(body.value);c.labels.push(boardLabels.find(l=>l.id===body.value));return json(c);}
    if (method === 'POST' && route === '/rest/api/3/issue') {
      if(rejectCreates.has(body.fields.summary))return json({},429,{'retry-after':'0'});
      const i = issue(next++, body.fields.summary, body.fields.description); issues.set(i.id,i);
      if (dropCreateResponse) {dropCreateResponse=false; throw new Error('lost create response');}
      return json({id:i.id,key:i.key},201);
    }
    if (method === 'POST' && route === '/1/cards') {
      const c = card(next++,body.name,body.desc ?? ''); c.idList=body.idList; cards.set(c.id,c); return json(c,201);
    }
    throw new Error('Unexpected fake route ' + method + ' ' + route);
  }
  f.store.enable(f.config.flow, new Date(enabled).toISOString());
  f.store.advanceJiraIssueNumber(f.config.flow,999999);
  f.store.setCursor(f.config.flow,'jiraKeySweepAt',new Date().toISOString());
  const runtime: any = {gate:f.gate,jira:new JiraClient(f.config,f.jira,f.gate),trello:new TrelloClient(f.config,f.trello,f.gate),missing:{}};
  function card(n: number, name='own title', desc='', time=now) {return {id:idAt(time,n),idBoard:f.config.trello.boardId,idList:f.config.trello.defaultListId,name,desc,closed:false,idMembers:[],labels:[],idLabels:[],due:null,customFieldItems:[],attachments:[],shortLink:'card'+n,url:'https://trello.com/c/card'+n,dateLastActivity:new Date(time).toISOString(),createdAt:new Date(time).toISOString()};}
  function issue(n: number, summary='own summary', description: any=null,time=now) {return {id:String(1000+n),key:'DEMO-'+n,fields:{project:{id:f.config.jira.projectId},security:null,summary,description,updated:new Date(time).toISOString(),created:new Date(time).toISOString(),creator:{accountId:'engine'},labels:[],assignee:null,duedate:null,attachment:[],priority:{id:'3'},status:{id:'10100',name:'Backlog',statusCategory:{key:'new'}}}};}
  function seed(c: any) {if (c.fields) issues.set(c.id,c);else cards.set(c.id,c);return c;}
  const cl = (c:any): any=>({provider:'trello',id:c.id,url:c.url});
  const jl = (i:any): any=>({provider:'jira',id:i.id,url:runtime.jira.url(i.key)});
  function original() {
    const c = seed(card(1,'DEMO-7 ⁃ original','',now-3600000)), i = seed(issue(7,'original',null,now-3600000));
    c.desc=appendMarkdown('Human body',jl(i)); i.fields.description=appendAdf(doc(p('Human body')),cl(c));
    const pair = f.store.addPair(f.config.flow,c.id,i.id); f.store.setPairDetails(pair.id,i.key,c.url);
    return {c,i,pair};
  }
  const context = () => ({config:f.config,store:f.store,runtime,pairs:f.store.pairs(f.config.flow),cards:[...cards.values()].filter(c=>!hiddenCards.has(c.id)).map(x=>structuredClone(x)),issues:[...issues.values()].filter(i=>!hiddenIssues.has(i.id)).map(x=>structuredClone(x)),cardMap:new Map(),issueMap:new Map()});
  async function cycle(handlers=[pairingHandler]) {const e=new Engine(f.config,f.store,runtime,{sync:false}); for(const h of handlers)e.register(h);await e.cycle();}
  const writes = () => f.writes();
  return {clock,f,cards,issues,boardLabels,rejectCreates,hiddenIssues,hiddenCards,hiddenDiscoveryIssues,errors,writeErrors,quietWrites,runtime,card,issue,seed,cl,jl,original,context,cycle,writes,
    beforeGet:(fn:any)=>beforeGet=fn,transform:(fn:any)=>transformDescription=fn,loseCreate:()=>dropCreateResponse=true,loseCleanup:()=>dropCleanupResponse=true};
}



export { now, enabled, idAt, p, doc };
