import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig, validateConfig } from '../config.ts';
import type { TrelloCustomField, TrelloCustomItem } from '../clients/trello.ts';
import { footerFieldLines } from '../footer-fields.ts';
import { adfAttachments, adfBody, adfFieldLines, appendAdf, appendMarkdown, type Link } from '../footer.ts';
import { bodyAdf, cardBody } from '../fields/description.ts';
import { attachmentLinks } from '../attachments.ts';
import { demoConfig } from './fixture.ts';

const definitions: TrelloCustomField[] = ['text','number','date','checkbox','list'].map((type,index) => ({id:String(index+1).repeat(24),idModel:'board',name:['Note','Estimate','Day','Checked','Choice'][index],type:type as TrelloCustomField['type'],...(type==='list'?{options:[{id:'a'.repeat(24),value:{text:'Current option'}}]}:{})}));
const entries=definitions.map(field=>({trelloFieldId:field.id}));
const items: TrelloCustomItem[] = [{idCustomField:definitions[0].id,value:{text:'Keep  spaces\nnext\tpart'}},{idCustomField:definitions[1].id,value:{number:'001.2300'}},{idCustomField:definitions[2].id,value:{date:'2027-03-28T22:30:00.000Z'}},{idCustomField:definitions[3].id,value:{checked:'false'}},{idCustomField:definitions[4].id,idValue:'a'.repeat(24)}];
const config={footerFields:entries,due:{timeZone:'Europe/Berlin'}};
const card: Link={provider:'trello',id:'a'.repeat(24),url:'https://trello.com/c/test1'};
const issue: Link={provider:'jira',id:'1',url:'https://example.atlassian.net/browse/DEMO-1'};

test('Footer fields render every type in configuration order with current option names and date zone',()=>{
  assert.deepEqual(footerFieldLines(config,definitions,{customFieldItems:items}).map(row=>row.name),['Note: Keep  spaces next part','Estimate: 001.2300','Day: 2027-03-29','Checked: no','Choice: Current option']);
  assert.deepEqual(footerFieldLines({footerFields:[{trelloFieldId:definitions[4].id,label:'Kind'},entries[1]]},definitions,{customFieldItems:items}).map(row=>row.name),['Kind: Current option','Estimate: 001.2300']);
  assert.deepEqual(footerFieldLines({footerFields:[entries[2]],due:{timeZone:'UTC'}},definitions,{customFieldItems:items}).map(row=>row.name),['Day: 2027-03-28']);
});
test('Empty footer fields are absent while zero and a checkbox false remain values',()=>{
  assert.deepEqual(footerFieldLines(config,definitions,{customFieldItems:[]}),[]);
  assert.deepEqual(footerFieldLines(config,definitions,{customFieldItems:[{idCustomField:definitions[0].id,value:{text:'  padded  '}}]}).map(row=>row.name),['Note:   padded  ']);
  assert.deepEqual(footerFieldLines(config,definitions,{customFieldItems:[{idCustomField:definitions[0].id,value:{text:' \n '}},{idCustomField:definitions[2].id,value:{date:''}}]}),[]);
  assert.deepEqual(footerFieldLines(config,definitions,{customFieldItems:[{idCustomField:definitions[1].id,value:{number:'0'}},{idCustomField:definitions[3].id,value:{checked:'true'}}]}).map(row=>row.name),['Estimate: 0','Checked: yes']);
});
test('Unreadable footer definitions options and values hold rather than silently clearing a line',()=>{
  assert.throws(()=>footerFieldLines(config,[],{customFieldItems:items}),/definition is missing/);
  assert.throws(()=>footerFieldLines(config,definitions,{}),/unreadable/);
  assert.throws(()=>footerFieldLines(config,definitions,{customFieldItems:[{idCustomField:definitions[4].id,idValue:'missing'}]}),/option is missing/);
  assert.throws(()=>footerFieldLines(config,definitions,{customFieldItems:[{idCustomField:definitions[2].id,value:{date:'bad'}}]}),/date is unreadable/);
});
test('Footer configuration refuses mapped or duplicate fields and accepts optional labels',()=>{
  const c=demoConfig();validateConfig(c);
  c.footerFields=[{trelloFieldId:c.customFields![0].trelloFieldId}];assert.throws(()=>validateConfig(c),/also be mapped/);
  c.footerFields=[entries[0],entries[0]];assert.throws(()=>validateConfig(c),/duplicate/);
  c.footerFields=[{...entries[0],label:'Line\nbreak'}];assert.throws(()=>validateConfig(c),/Invalid/);
  c.footerFields=[{...entries[0],label:'Notes'}];validateConfig(c);
});
test('Owned Jira field lines precede attachment rows preserve the body and survive body writes',()=>{
  const body=bodyAdf(cardBody('Human **text** stays.').blocks),fields=footerFieldLines(config,definitions,{customFieldItems:items});
  const files=attachmentLinks(Array.from({length:25},(_,i)=>({name:'File '+i,url:'https://trello.com/file/'+i})),issue.url);
  const raw=appendAdf(body,card,[...fields,...files]);
  assert.deepEqual(adfBody(raw),body);assert.deepEqual(adfFieldLines(raw),fields.map(row=>row.name));
  assert.deepEqual(adfAttachments(raw).slice(0,fields.length),fields);
  assert.equal(adfAttachments(raw).filter(row=>!row.field&&!row.more).length,20);
  assert.deepEqual(appendAdf(raw,card),raw);
  const changed=appendAdf(bodyAdf(cardBody('Changed human body.').blocks),card,adfAttachments(raw));
  assert.deepEqual(adfAttachments(changed),adfAttachments(raw));
  assert.deepEqual(adfFieldLines(appendAdf(raw,card,files)),[]);
  assert.throws(()=>appendMarkdown('Human',issue,fields),/only on Jira/);
});
test('A person editing a custom field footer line is held and its text is preserved',()=>{
  const raw=appendAdf(null,card,footerFieldLines(config,definitions,{customFieldItems:items}));
  raw.content.at(-1)!.content!.find(node=>node.text?.startsWith('Note:'))!.text='Note: Changed by a person';
  assert.throws(()=>appendAdf(raw,card),/damaged/);
  assert.equal(raw.content.at(-1)!.content!.find(node=>node.text?.startsWith('Note:'))!.text,'Note: Changed by a person');
});
