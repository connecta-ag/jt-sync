import { createHash } from 'node:crypto';
import { canonicalJson, immutableJson, type RawFieldValue } from './field-values.ts';
export type Inline = { text: string; marks: ('strong'|'em'|'code')[]; href?: string };
export type Block = { type:'paragraph'|'heading'; level?:number; content:Inline[] } | {type:'code';text:string;language:string|null} | {type:'list';ordered:boolean;start:number;items:Block[][]};
export interface Document { version:1; kind:'null'|'document'; blocks:Block[] }
export interface Loss { location:string; node:string; reason:string; raw:RawFieldValue }
export interface Conversion { raw:RawFieldValue; document:Document; loss:Loss[] }
export const contentVersion=1;
export const fingerprint=(value:unknown)=>createHash('sha256').update(canonicalJson(value)).digest('hex');
export const canonicalContent=(document:Document)=>canonicalJson(document);
export function safeUrl(value:unknown):string|null { if(typeof value!=='string'||/[\u0000-\u0020\u007f]/.test(value))return null;try{const u=new URL(value);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password?u.href:null;}catch{return null;} }
/** An e-mail link to exactly one conservative address: no query, no second recipient, no encoding. Only link marks and Markdown links use it. */
export function safeMailto(value:unknown):string|null { if(typeof value!=='string'||value.length>261||!value.startsWith('mailto:'))return null;const address=value.slice(7);return address.length<=254&&/^[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(address)&&address.split('@')[0].length<=64?value:null; }
export const linkUrl=(value:unknown):string|null=>safeUrl(value)??safeMailto(value);
export function inline(content:Inline[]):Inline[] {
 const result:Inline[]=[];
 const append=(item:Inline)=>{if(!item.text)return;const next={...item,marks:[...new Set(item.marks)].sort()},last=result.at(-1);if(last&&canonicalJson({...last,text:''})===canonicalJson({...next,text:''}))last.text+=next.text;else result.push(next);};
 // ADF hardBreak separates emphasis/link text. Keep code-only handling unchanged for the representability guard.
 const segments=content.flatMap(s=>s.href||s.marks.some(m=>m==='em'||m==='strong')?s.text.split(/(\n)/).map(text=>text==='\n'?{text,marks:s.marks.filter(m=>m!=='em'&&m!=='strong')}:{...s,text}):[s]);
 for(const item of segments){
  if(!item.marks.some(m=>m==='em'||m==='strong')){append(item);continue;}
  // Emphasis on edge whitespace has no readable formatting. Keep that whitespace outside the mark.
  const leading=item.text.match(/^\s+/u)?.[0]??'',rest=item.text.slice(leading.length),trailing=rest.match(/\s+$/u)?.[0]??'',plain=item.marks.filter(m=>m!=='em'&&m!=='strong');
  append({...item,text:leading,marks:plain});append({...item,text:rest.slice(0,rest.length-trailing.length)});append({...item,text:trailing,marks:plain});
 }return result;
}
export function document(blocks:Block[],isNull=false):Document {
 const normalize=(items:Block[]):Block[]=>items.flatMap((b):Block[]=>{
  if(b.type==='list')return [{...b,items:b.items.map(normalize)}];if(b.type==='code')return [b];
  const content=inline(b.content);while(content.length&&content.at(-1)!.text.endsWith('\n')){content.at(-1)!.text=content.at(-1)!.text.replace(/\n+$/u,'');if(!content.at(-1)!.text)content.pop();}
  return b.type==='paragraph'&&!content.length?[]:[{...b,content}];
 });return immutableJson({version:1,kind:isNull?'null':'document',blocks:normalize(blocks)});
}
/** Inline siblings concatenate. Only block boundaries introduce blank separation. */
export function readable(value:RawFieldValue):string {
 if(value===null)return '';if(typeof value==='string')return value;
 if(Array.isArray(value))return value.map(readable).join(value.some(v=>v&&typeof v==='object'&&!Array.isArray(v)&&['paragraph','heading','codeBlock','listItem','bulletList','orderedList'].includes(String(v.type)))?'\n\n':'');
 if(typeof value!=='object')return '';if(typeof value.text==='string')return value.text;
 if(value.type==='hardBreak')return '\n';if(value.type==='mention')return typeof (value.attrs as any)?.text==='string'?(value.attrs as any).text:'[mention omitted]';
 if(Array.isArray(value.content)){
  if(value.type==='bulletList'||value.type==='orderedList'){const start=typeof (value.attrs as any)?.order==='number'?(value.attrs as any).order:1;return value.content.map((item,i)=>`${value.type==='orderedList'?`${start+i}.`:'-'} ${readable(item)}`).join('\n');}
  const separator=['doc','listItem','bulletList','orderedList'].includes(String(value.type))?'\n\n':'';
  return value.content.map(readable).join(separator);
 }
 return `[${typeof value.type==='string'?value.type:'unsupported content'} omitted]`;
}
