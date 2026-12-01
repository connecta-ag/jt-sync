import assert from 'node:assert/strict';
import test from 'node:test';
import { validateConfig } from '../config.ts';
import type { TrelloCustomField } from '../clients/trello.ts';
import { adfAttachments, adfFieldLines, appendAdf, appendMarkdown, canonicalUrl, markdownAttachments, parseAdf, parseMarkdown } from '../footer.ts';
import { footerFieldLines } from '../footer-fields.ts';
import { bodyAdf, cardBody, issueBody, sameBlocks } from '../fields/description.ts';
import { createRuntime } from '../runtime.ts';
import { hash, type Pair } from '../store.ts';
import { LiveHarness, sent, waitFor } from './harness.ts';

test('Footer fields display Task owner Type and Story Points on Jira without card writes', {timeout:600_000},async t=>{
  const lab=new LiveHarness([],{sync:true,pollIntervalMs:3000});t.after(()=>lab.finish());
  for(const reason of Object.values(lab.runtime.missing))assert.fail(reason);
  lab.config.users=[]; // The test isolates footer metadata from the separate people handler.
  const jira=lab.driver.jira!,trello=lab.driver.trello!,board=await trello.customFields();
  const owner=board.find(field=>field.name==='Task owner')!,type=board.find(field=>field.name==='Type')!,points=board.find(field=>field.name==='Story Points')!;
  assert.ok([owner,type,points].every(field=>field&&lab.config.footerFields!.some(entry=>entry.trelloFieldId===field.id)));
  const read=async(pair:Pair)=>({pair,card:await trello.card(pair.card_id),issue:await jira.issue(pair.issue_id)});
  // Driver-only mappings permit guarded fixture edits. The engine has these ids only in footerFields.
  async function set(cardId:string,field:TrelloCustomField,option?:string){
    const config={...lab.config,stateFile:lab.driverStore.filename,footerFields:[],customFields:[{...lab.config.customFields![0],trelloFieldId:field.id,direction:'jiraToTrello' as const,optionMap:undefined}]};
    validateConfig(config);
    sent(await createRuntime(config,lab.driverStore).trello!.setCustomField(cardId,field.id,{idValue:option??''}));
  }
  await lab.start();
  const record=await lab.createCard('footer fields example','Human **description** stays.');
  const pair=await waitFor(async()=>lab.store.pairs(lab.config.flow).find(pair=>pair.card_id===record.id),Boolean);
  assert.ok(pair);
  const settled=async()=>waitFor(async()=>{lab.assertHealthy();return read(pair);},v=>{
    const expected=footerFieldLines(lab.config,board,v.card).map(row=>row.name);
    return !!v.card.customFieldItems?.find(item=>item.idCustomField===owner.id)?.idValue&&JSON.stringify(adfFieldLines(v.issue.fields.description))===JSON.stringify(expected)
      &&parseAdf(v.issue.fields.description).some(link=>link.owned&&link.id===v.card.id)&&parseMarkdown(v.card.desc).some(link=>link.owned&&link.id===v.issue.id);
  });
  let v=await settled();await lab.assertNoWritesForTwoCycles(pair);
  assert.equal(adfFieldLines(v.issue.fields.description).length,1);
  assert.equal(lab.store.writesAfter(0,pair.id).filter(row=>row.field==='footer'&&JSON.parse(row.old_value)?.type==='doc').length,1);
  const before=lab.store.latestWriteId(),cardDescription=v.card.desc;
  const check=async()=>{
    v=await settled();await lab.assertNoWritesForTwoCycles(pair);v=await read(pair);
    assert.ok(sameBlocks(cardBody(v.card.desc).blocks,cardBody('Human **description** stays.').blocks));
    assert.ok(sameBlocks(issueBody(v.issue.fields.description).blocks,cardBody('Human **description** stays.').blocks));
    assert.equal(v.card.desc,cardDescription);assert.ok(!lab.store.writesAfter(0,pair.id).some(row=>row.field==='assignee'),'Footer metadata never assigns a Jira user');
    for(const row of lab.store.writesAfter(before,pair.id)){assert.equal(row.field,'footer');assert.equal(JSON.parse(row.old_value)?.type,'doc','Every field update targets Jira');}
  };
  await set(record.id,type,type.options![0].id);await set(record.id,points,points.options![0].id);
  await check();assert.deepEqual(adfFieldLines(v.issue.fields.description).map(line=>line.split(': ')[0]),['Task owner','Type','Story Points']);
  await set(record.id,type,type.options![1].id);await check();assert.ok(adfFieldLines(v.issue.fields.description).includes('Type: '+type.options![1].value.text));
  await set(record.id,type);await set(record.id,points);await check();assert.equal(adfFieldLines(v.issue.fields.description).length,1);
  await set(record.id,type,type.options![1].id);await set(record.id,points,points.options![1].id);await check();
  const todo=lab.config.status.lists.find(list=>list.name==='To Do')!;sent(await trello.move(record.id,todo.listId));
  await waitFor(()=>jira.issue(pair.issue_id),issue=>issue.fields.status.id===todo.defaultStatusId);await lab.assertNoWritesForTwoCycles(pair);
  if(process.env.JT_SYNC_KEEP_FOOTER_FIELDS_EXAMPLE==='1')lab.keep(v.card.id,v.issue.id,{card:canonicalUrl(v.card.url),issue:jira.url(v.issue.key)});
});

test('Footer dividers migrate once stay out of the body and preserve human rules and invisible link titles', {timeout:600_000}, async t=>{
  const lab=new LiveHarness([],{sync:true,pollIntervalMs:3000});t.after(()=>lab.finish());lab.config.users=[];
  for(const reason of Object.values(lab.runtime.missing))assert.fail(reason);
  const jira=lab.driver.jira!,trello=lab.driver.trello!;
  await lab.start();
  const record=await lab.createCard('footer divider','');
  const pair=await waitFor(async()=>lab.store.pairs(lab.config.flow).find(pair=>pair.card_id===record.id),Boolean);assert.ok(pair);
  const read=async()=>({card:await trello.card(pair.card_id),issue:await jira.issue(pair.issue_id)});
  const settled=async(body:string)=>waitFor(async()=>{lab.assertHealthy();return read();},v=>
    /(?:^|\n)---\n\n┆Card/.test(v.card.desc)&&v.issue.fields.description?.content.at(-2)?.type==='rule'
    &&parseMarkdown(v.card.desc).some(link=>link.owned&&link.id===v.issue.id)&&parseAdf(v.issue.fields.description).some(link=>link.owned&&link.id===v.card.id)
    &&sameBlocks(cardBody(v.card.desc).blocks,cardBody(body).blocks)&&sameBlocks(issueBody(v.issue.fields.description).blocks,cardBody(body).blocks));
  let v=await settled('');await lab.assertNoWritesForTwoCycles(pair);v=await read();
  const fields=adfFieldLines(v.issue.fields.description);
  const check=async(body:string,rules:number)=>{
    v=await settled(body);await lab.assertNoWritesForTwoCycles(pair);v=await read();
    assert.equal(v.card.desc.match(/^---$/gm)?.length,rules);
    assert.equal(v.issue.fields.description!.content.filter(node=>node.type==='rule').length,rules);
    assert.deepEqual(adfFieldLines(v.issue.fields.description),fields);
    assert.ok(!(lab.store.heldFields() as {field:string}[]).some(row=>row.field==='description'||row.field==='footer'));
  };
  assert.ok(v.card.desc.startsWith('---\n\n'));await check('',1);
  await lab.stop();v=await read();const before=lab.store.latestWriteId();
  const oldCard=v.card.desc.replace(/^---\n\n/,''),oldIssue=structuredClone(v.issue.fields.description!);oldIssue.content.splice(-2,1);
  sent(await trello.setDescription(v.card.id,oldCard,{oldValue:v.card.desc}));
  sent(await jira.setDescription(v.issue.id,oldIssue,{oldValue:v.issue.fields.description}));
  await lab.restart();await check('',1);
  const migration=lab.store.writesAfter(before,pair.id);
  assert.equal(migration.length,2);assert.ok(migration.every(row=>row.field==='footer'));
  assert.equal(migration.filter(row=>typeof JSON.parse(row.old_value)==='string').length,1);
  assert.deepEqual(migration.map(row=>row.old_hash),[hash(oldCard),hash(oldIssue)],'Each footer write names the legacy value read');
  const cardEdit='Card **body** with [stays](http://stays.xxx "\u200c").';
  sent(await trello.setDescription(v.card.id,appendMarkdown(cardEdit,{provider:'jira',id:v.issue.id,url:jira.url(v.issue.key)},markdownAttachments(v.card.desc)),{oldValue:v.card.desc}));
  await check(cardEdit,1);assert.doesNotMatch(JSON.stringify(v.issue.fields.description),/"title"/);
  const jiraEdit='Jira before.\n\n---\n\nJira after.';
  sent(await jira.setDescription(v.issue.id,appendAdf(bodyAdf(cardBody(jiraEdit).blocks),{provider:'trello',id:v.card.id,url:v.card.url},adfAttachments(v.issue.fields.description)),{oldValue:v.issue.fields.description}));
  await check(jiraEdit,2);
  const cardRule='Card before.\n\n---\n\nCard after.';
  sent(await trello.setDescription(v.card.id,appendMarkdown(cardRule,{provider:'jira',id:v.issue.id,url:jira.url(v.issue.key)},markdownAttachments(v.card.desc)),{oldValue:v.card.desc}));
  await check(cardRule,2);
  sent(await jira.setDescription(v.issue.id,appendAdf(null,{provider:'trello',id:v.card.id,url:v.card.url},adfAttachments(v.issue.fields.description)),{oldValue:v.issue.fields.description}));
  await check('',1);assert.ok(v.card.desc.startsWith('---\n\n'));
});
