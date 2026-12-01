import { assertRawFieldValue, immutableJson, type RawFieldValue, type RawObject } from './field-values.ts';
import { document,inline,readable,safeUrl,canonicalContent,type Block,type Inline,type Conversion,type Document,type Loss } from './canonical.ts';
import { parseMarkdown,toMarkdown } from './markdown.ts';
export function parseAdf(raw:RawFieldValue):Conversion {
 assertRawFieldValue(raw);const loss:Loss[]=[];
 const report=(value:RawFieldValue,location:string,reason:string)=>loss.push({location,node:typeof (value as any)?.type==='string'?(value as any).type:'property',reason,raw:immutableJson(value)});
 function keys(v:RawObject,allowed:string[],path:string){for(const key of Object.keys(v))if(!allowed.includes(key))report(v[key],`${path}.${key}`,'Unsupported property would be omitted');}
 function spans(values:RawFieldValue,path:string):Inline[]{if(!Array.isArray(values)){if(values!==undefined)report(values,path,'Expected inline content');return [];}return inline(values.flatMap((v,i)=>{
  const p=`${path}[${i}]`;if(!v||typeof v!=='object'||Array.isArray(v)){report(v,p,'Invalid inline node');return [];}
  if(v.type==='hardBreak'){keys(v,['type'],p);return [{text:'\n',marks:[]}];}
  if(v.type!=='text'||typeof v.text!=='string'){report(v,p,'Unsupported inline node rendered as literal readable text');return [{text:readable(v),marks:[]}];}
  keys(v,['type','text','marks'],p);const result:Inline={text:v.text,marks:[]};
  if(v.marks!==undefined){if(!Array.isArray(v.marks))report(v.marks,`${p}.marks`,'Invalid marks');else for(const [j,m] of v.marks.entries()){
   if(!m||typeof m!=='object'||Array.isArray(m)){report(m,`${p}.marks[${j}]`,'Invalid mark');continue;}
   if(['strong','em','code'].includes(String(m.type))){keys(m,['type'],`${p}.marks[${j}]`);result.marks.push(m.type as 'strong'|'em'|'code');}
   else if(m.type==='link'&&m.attrs&&typeof m.attrs==='object'&&!Array.isArray(m.attrs)&&safeUrl(m.attrs.href)){keys(m,['type','attrs'],`${p}.marks[${j}]`);keys(m.attrs,['href'],`${p}.marks[${j}].attrs`);result.href=safeUrl(m.attrs.href)!;}
   else report(m,`${p}.marks[${j}]`,'Unsupported or unsafe mark omitted');
  }}return [result];
 }));}
 function blocks(values:RawFieldValue,path:string):Block[]{if(!Array.isArray(values)){report(values??null,path,'Expected block content');return [];}return values.flatMap((v,i):Block[]=>{
  const p=`${path}[${i}]`;if(!v||typeof v!=='object'||Array.isArray(v)){report(v,p,'Invalid block');return [];}
  if(v.type==='paragraph'||v.type==='heading'){keys(v,v.type==='heading'?['type','attrs','content']:['type','content'],p);let level=1;if(v.type==='heading'){const a=v.attrs as RawObject;if(!a||!Number.isInteger(a.level)||Number(a.level)<1||Number(a.level)>6)report(v,p,'Invalid heading level');else{level=Number(a.level);keys(a,['level'],`${p}.attrs`);}}let content=spans(v.content??[],`${p}.content`);while(content.length&&content.at(-1)!.text.endsWith('\n')){content.at(-1)!.text=content.at(-1)!.text.replace(/\n+$/u,'');if(!content.at(-1)!.text)content.pop();}if(v.type==='heading'&&content.some(s=>s.text.includes('\n'))){report(v,`${p}.content`,'Heading line breaks cannot be represented in Markdown; readable projection replaces them with spaces');content=inline(content.map(s=>({...s,text:s.text.replace(/\n/g,' ')})));}return [{type:v.type,...(v.type==='heading'?{level}:{}),content}];}
  if(v.type==='codeBlock'){keys(v,['type','attrs','content'],p);const attrs=v.attrs as RawObject|undefined;if(attrs)keys(attrs,['language'],`${p}.attrs`);const language=typeof attrs?.language==='string'&&/^[A-Za-z0-9_+-]+$/.test(attrs.language)?attrs.language:null;if(attrs?.language!==undefined&&attrs.language!==null&&language===null)report(attrs.language,`${p}.attrs.language`,'Unsupported code language omitted');const text=spans(v.content??[],`${p}.content`);if(text.some(x=>x.marks.length||x.href))report(v,p,'Code block inline formatting omitted');return [{type:'code',text:text.map(x=>x.text).join(''),language}];}
  if(v.type==='bulletList'||v.type==='orderedList'){keys(v,v.type==='orderedList'?['type','attrs','content']:['type','content'],p);const attrs=v.attrs as RawObject|undefined;if(attrs)keys(attrs,['order'],`${p}.attrs`);let start=typeof attrs?.order==='number'?attrs.order:1;if(!Number.isSafeInteger(start)||start<1){report(v,p,'Invalid ordered-list start');start=1;}const items=Array.isArray(v.content)?v.content.map((item,j)=>{if(!item||typeof item!=='object'||Array.isArray(item)||item.type!=='listItem'){report(item,`${p}.content[${j}]`,'Invalid list item');return [];}keys(item,['type','content'],`${p}.content[${j}]`);return blocks(item.content,`${p}.content[${j}].content`);}):[];return [{type:'list',ordered:v.type==='orderedList',start,items}];}
  report(v,p,'Unsupported block rendered as readable text');return [{type:'paragraph',content:[{text:readable(v),marks:[]}]}];
 });}
 if(raw===null)return {raw,document:document([],true),loss};
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||raw.type!=='doc'||raw.version!==1||!Array.isArray(raw.content))throw new Error('Jira description must be explicit null or an ADF document');
 keys(raw,['type','version','content'],'$');
 const stable=(value:Document)=>{const back=parseMarkdown(toMarkdown(value));return !back.loss.length&&canonicalContent(back.document)===canonicalContent(value);};
 const converted:Block[]=[];
 for(const [i,rawBlock] of raw.content.entries()){
  const firstLoss=loss.length,parsed=blocks([rawBlock],'$.content');
  // Parsing uses a singleton to retain a direct raw-to-block correspondence for local projections.
  for(const item of loss.slice(firstLoss))item.location=item.location.replace('$.content[0]',`$.content[${i}]`);
  let candidate=document(parsed).blocks;
  const projection=()=>document([{type:'paragraph',content:inline([{text:readable(rawBlock),marks:[]}])}]).blocks;
  if(!stable(document(candidate))){report(rawBlock,`$.content[${i}]`,'This block cannot preserve its inline formatting or structure in Markdown; only this block is projected as readable text');candidate=projection();}
  if(!stable(document([...converted,...candidate]))){report(rawBlock,`$.content[${i}]`,'This block interacts with the preceding block in Markdown (for example adjacent ordered lists); only this block is projected as readable text');candidate=projection();}
  if(!stable(document([...converted,...candidate])))throw new Error(`Readable block projection is not stable at $.content[${i}]`);
  converted.push(...candidate);
 }

 return {raw:immutableJson(raw),document:document(converted),loss};
}
export function toAdf(value:Document):RawObject|null {
 if(value.kind==='null')return null;
 const spans=(content:Inline[]):RawFieldValue[]=>content.flatMap(s=>s.text.split('\n').flatMap((part,i)=>[...(i?[{type:'hardBreak'}]:[]),...(part?[{type:'text',text:part,...(s.marks.length||s.href?{marks:[...s.marks.map(type=>({type})),...(s.href?[{type:'link',attrs:{href:s.href}}]:[])]}:{})}]:[])]));
 const blocks=(content:Block[]):RawFieldValue[]=>content.map((b):RawObject=>b.type==='code'?{type:'codeBlock',...(b.language?{attrs:{language:b.language}}:{}),content:b.text?[{type:'text',text:b.text}]:[]}:b.type==='list'?{type:b.ordered?'orderedList':'bulletList',...(b.ordered?{attrs:{order:b.start}}:{}),content:b.items.map(item=>({type:'listItem',content:item.length?blocks(item):[{type:'paragraph',content:[]}]}))}:{type:b.type,...(b.type==='heading'?{attrs:{level:b.level??1}}:{}),content:spans(b.content)});
 return {type:'doc',version:1,content:blocks(value.blocks)};
}
