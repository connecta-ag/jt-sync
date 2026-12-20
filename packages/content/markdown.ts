import type { RawFieldValue } from './field-values.ts';
import { document,inline,safeUrl,type Inline,type Block,type Document,type Conversion,type Loss } from './canonical.ts';

const whitespace=(char:string|undefined)=>char===undefined||/\s/u.test(char);
const punctuation=(char:string|undefined)=>char!==undefined&&(/\p{P}/u.test(char)||char>' '&&char<='~'&&!/[A-Za-z0-9]/.test(char));
function flank(text:string,start:number,length:number){
 const before=text.slice(0,start).match(/.$/u)?.[0],after=text.slice(start+length).match(/^./u)?.[0];
 const left=!whitespace(after)&&(!punctuation(after)||whitespace(before)||punctuation(before));
 const right=!whitespace(before)&&(!punctuation(before)||whitespace(after)||punctuation(after));
 return text[start]==='_'?{open:left&&(!right||punctuation(before)),close:right&&(!left||punctuation(after))}:{open:left,close:right};
}
const named:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:'\u00a0'};
function entityAt(text:string,start:number):{raw:string;text:string;unsupported:boolean}|null {
 const match=text.slice(start).match(/^&(#(?:x[\da-fA-F]+|\d+)|[A-Za-z][A-Za-z\d]+);/);if(!match)return null;
 const name=match[1];if(name[0]!=='#')return {raw:match[0],text:named[name]??match[0],unsupported:!Object.hasOwn(named,name)};
 const n=name[1]==='x'?Number.parseInt(name.slice(2),16):Number(name.slice(1));return {raw:match[0],text:n>0&&n<=0x10ffff&&!(n>=0xd800&&n<=0xdfff)?String.fromCodePoint(n):'\ufffd',unsupported:false};
}
function literal(text:string):string {let out='';for(let i=0;i<text.length;){const entity=entityAt(text,i);if(entity){out+=entity.text;i+=entity.raw.length;}else if(text[i]==='\\'&&i+1<text.length&&/[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~\n]/.test(text[i+1])){out+=text[i+1];i+=2;}else out+=text[i++];}return out;}
function codeAt(text:string,start:number):{raw:string;text:string}|null {
 const ticks=text.slice(start).match(/^`+/)?.[0];if(!ticks)return null;let end=start+ticks.length;
 while((end=text.indexOf(ticks,end))>=0){if(text[end-1]!=='`'&&text[end+ticks.length]!=='`'){let value=text.slice(start+ticks.length,end).replace(/\n/g,' ');if(value.startsWith(' ')&&value.endsWith(' ')&&/[^ ]/.test(value))value=value.slice(1,-1);return {raw:text.slice(start,end+ticks.length),text:value};}end+=ticks.length;}
 return null;
}
function containsDelimiter(text:string,char:string):boolean {for(let i=0;i<text.length;i++){if(text[i]==='\\'){i++;continue;}const code=codeAt(text,i);if(code){i+=code.raw.length-1;continue;}const link=linkAt(text,i);if(link){i+=link.raw.length-1;continue;}const bare=text.slice(i).match(/^https?:\/\/(?:\\[\s\S]|[^\s<>\\])+/);if(bare){i+=bare[0].length-1;continue;}if(text[i]===char)return true;}return false;}
function linkAt(text:string,start:number):{raw:string;label:string;href:string;nested:boolean}|null {
 if(text[start]!=='[')return null;let cursor=start+1,brackets=1,nested=false;for(;cursor<text.length;cursor++){if(text[cursor]==='\\'){cursor++;continue;}if(text[cursor]==='['){brackets++;nested=true;}if(text[cursor]===']'&&--brackets===0)break;}
 if(text[cursor+1]!=='(')return null;const label=text.slice(start+1,cursor);cursor+=2;
 if(text[cursor]==='<'){const end=text.indexOf('>)',cursor+1);if(end<0||/[\s<>]/.test(text.slice(cursor+1,end)))return null;return {label,nested,href:literal(text.slice(cursor+1,end)),raw:text.slice(start,end+2)};}
 let depth=1,href='';for(;cursor<text.length;cursor++){const char=text[cursor];if(/\s/.test(char))return null;if(char==='\\'&&cursor+1<text.length){href+=text[++cursor];continue;}if(char==='(')depth++;if(char===')'){depth--;if(depth===0)return {label,nested,href:literal(href),raw:text.slice(start,cursor+1)};}href+=char;}return null;
}
/** A marker's content column depends on its own width and one to four padding spaces. */
function listMarker(line:string){
 const match=line.match(/^( {0,3})([-+*]|\d{1,9}\.)(?:( +)(.*)|$)/);if(!match||match[4]&&match[3]?.length>4)return null;
 const ordered=/\d/.test(match[2]),padding=match[4]?match[3].length:1;
 return {indent:match[1].length,marker:match[2],ordered,start:ordered?Number.parseInt(match[2]):1,column:match[1].length+match[2].length+padding,body:match[4]??''};
}
const fenceStart=(line:string)=>line.match(/^( {0,3})(`{3,}|~{3,})([^\n]*)$/);
const headingStart=(line:string)=>line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*)|$)/);
/** Detect unsupported syntax on unescaped source, never on escaped literal punctuation. */
function unsupportedLine(text:string):string|null {
 const masked=text.replace(/\\[\s\S]/g,'xx').replace(/`+[^`]*`+/g,'x').replace(/\]\(<[^<>]*>\)/g,'](link)');
 if(/^ {4,}\S/.test(masked))return 'Indented code or continuation beyond three relative indentation spaces requires a readable projection';
 if(/^ {0,3}(?:[-+*]|\d+[.)]|#{1,6}) *\t/.test(masked))return 'Tab after a block marker requires an explicit readable projection';
 if(/^ {0,3}\d{10,}[.)](?:[ \t]|$)/.test(masked))return 'Ordered markers longer than nine digits are unsupported';
 if(/^ {0,3}(?:[-+*]|\d{1,9}\.) {5,}\S/.test(masked))return 'List padding beyond four spaces requires a readable projection';
 if(/^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(masked))return 'Unsupported thematic break requires a readable projection';
 if(/^ {0,3}\[[^\]]+\]:/.test(masked))return 'Unsupported reference link definition requires a readable projection';
 if(/^ *\d+\) /.test(masked))return 'Unsupported parenthesized ordered list requires a readable projection';
 if(/<https?:\/\//.test(masked))return 'Unsupported autolink requires a readable projection';
 if(/(?:^>|^\s*<|!\[|~~|^\t\S|\|.*\|)/.test(masked))return 'Unsupported Markdown syntax retained as literal readable text';
 return null;
}
export function parseMarkdown(raw:RawFieldValue):Conversion {
 if(raw!==null&&typeof raw!=='string')throw new Error('Trello description must be explicit null or Markdown text');const loss:Loss[]=[];
 if(raw===null)return {raw,document:document([],true),loss};
 function spans(text:string,path:string,depth=0):Inline[]{
  const loc=(pos:number)=>{const m=path.match(/^(.*:)(\d+)$/);if(!m||pos<=0)return path;let n=0;for(let k=0;k<pos;k++)if(text[k]==='\n')n++;return `${m[1]}${Number(m[2])+n}`;};
  if(depth>32){loss.push({location:path,node:'emphasis',reason:'Emphasis nesting exceeds supported depth; retained as literal text',raw:text});return [{text:literal(text),marks:[]}];}
  const out:Inline[]=[];let plain='';const flush=()=>{if(plain)out.push({text:plain,marks:[]});plain='';};
  for(let i=0;i<text.length;){
   if(text[i]==='\\'&&i+1<text.length&&/[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~\n]/.test(text[i+1])){plain+=text[i+1];i+=2;continue;}
   const entity=entityAt(text,i);if(entity){if(entity.unsupported)loss.push({location:loc(i),node:'entity',reason:'Unsupported named entity retained literally',raw:entity.raw});plain+=entity.text;i+=entity.raw.length;continue;}
   const code=codeAt(text,i);if(code){flush();out.push({text:code.text,marks:['code']});i+=code.raw.length;continue;}
   const link=linkAt(text,i);if(text[i]==='['&&!link&&/^\[[^\]\n]*\](?:\(|\[)/.test(text.slice(i)))loss.push({location:loc(i),node:'link',reason:'Unsupported titled or reference link requires a readable projection',raw:text.slice(i)});if(link){if(link.nested)loss.push({location:loc(i),node:'link',reason:'Nested brackets in link labels require a readable projection',raw:link.raw});flush();const href=safeUrl(link.href);if(!href)loss.push({location:loc(i),node:'link',reason:'Unsafe link rendered as text',raw:link.raw});out.push(...spans(link.label,loc(i),depth+1).map(s=>({...s,...(href?{href}:{})})));i+=link.raw.length;continue;}
   // Bare URLs stay literal; delimiter-like characters in paths cannot become emphasis.
   const bare=text.slice(i).match(/^https?:\/\/(?:\\[\s\S]|[^\s<>\\])+/);if(bare){plain+=literal(bare[0]);i+=bare[0].length;continue;}
   const run=text.slice(i).match(/^(\*+|_+)/)?.[0];
   if(run){
    if(run.length>3){loss.push({location:loc(i),node:'emphasis',reason:'Unsupported delimiter run retained literally',raw:run});plain+=run;i+=run.length;continue;}
    let end=i+run.length;
    if(flank(text,i,run.length).open){
     for(;end<text.length;end++){if(text[end]==='\\'){end++;continue;}const code=codeAt(text,end);if(code){end+=code.raw.length-1;continue;}if(text.startsWith(run,end)&&text[end-1]!==run[0]&&text[end+run.length]!==run[0]&&flank(text,end,run.length).close)break;}
     if(end<text.length){const inner=text.slice(i+run.length,end);if(containsDelimiter(inner,run[0]))loss.push({location:loc(i),node:'emphasis',reason:'Overlapping runs of the same emphasis delimiter require a readable projection',raw:text.slice(i,end+run.length)});flush();const marks:Inline['marks']=run.length===3?['em','strong']:run.length===2?['strong']:['em'];out.push(...spans(inner,loc(i+run.length),depth+1).map(s=>({...s,marks:[...s.marks,...marks]})));i=end+run.length;continue;}
     if(containsDelimiter(text.slice(i+run.length),run[0]))loss.push({location:loc(i),node:'emphasis',reason:'Unresolved overlapping emphasis delimiters retained literally',raw:text.slice(i)});
    }
    plain+=run;i+=run.length;continue;
   }
   plain+=text[i++];
  }flush();return inline(out);
 }
 // offset: the source line of lines[0], so every location names a source line, also inside list items.
 function blocks(lines:string[],path:string,offset=0):Block[]{
  const result:Block[]=[];
  const at=(index:number)=>`${path}:${offset+index+1}`;
  const report=(line:string,index:number,reason:string)=>loss.push({location:at(index),node:'markdown',reason,raw:line});
  const structural=(line:string)=>!!(headingStart(line)||fenceStart(line)||listMarker(line))||!!unsupportedLine(line);
  const interrupt=(line:string)=>{const marker=listMarker(line);return marker?!!marker.body.trim():structural(line);};
  for(let i=0;i<lines.length;){const line=lines[i];if(!line.trim()){i++;continue;}
   const fence=fenceStart(line);if(fence){const start=i++,body:string[]=[];let closed=false;
    const info=fence[3].trim();if(info&&!/^[A-Za-z0-9_+-]+$/.test(info))report(line,start,'Unsupported code-fence language or info requires a readable projection');
    for(;i<lines.length;i++){const closing=lines[i].match(/^ {0,3}(`+|~+) *$/);if(closing&&closing[1][0]===fence[2][0]&&closing[1].length>=fence[2].length){closed=true;i++;break;}const indent=lines[i].match(/^ */)![0].length;body.push(lines[i].slice(Math.min(fence[1].length,indent)));}
    if(!closed)report(line,start,'Unclosed code fence');result.push({type:'code',text:body.join('\n'),language:info&&/^[A-Za-z0-9_+-]+$/.test(info)?info:null});continue;
   }
   // Unsupported constructs are checked before a thematic break can become a list.
   const unsupported=unsupportedLine(line);if(unsupported){report(line,i,unsupported);result.push({type:'paragraph',content:spans(line,at(i++))});continue;}
   const list=listMarker(line);if(list){const items:Block[][]=[];
    while(i<lines.length){const marker=listMarker(lines[i]);if(!marker||marker.ordered!==list.ordered||(!marker.ordered&&marker.marker!==list.marker)||unsupportedLine(lines[i]))break;
     const first=i,sub=[marker.body];i++;let blank=false,emptyEnded=false;
     while(i<lines.length){const next=lines[i];if(!next.trim()){
       // An immediately blank line ends a blank-start item, but may separate sibling items.
       if(marker.body===''&&sub.length===1){i++;emptyEnded=true;break;}
       sub.push('');blank=true;i++;continue;
      }
      const indent=next.match(/^ */)![0].length;
      if(indent>=marker.column){sub.push(next.slice(marker.column));blank=false;i++;continue;}
      // A marker before the content column belongs outside this item. Plain lazy continuation is unsupported.
      if(!blank&&!structural(next))report(next,i,'Unsupported lazy list continuation or insufficient content-column indentation requires a readable projection');
      break;
     }
     items.push(blocks(sub,`${path}.item[${items.length}]`,offset+first));
     const next=listMarker(lines[i]??'');if(!next||!emptyEnded&&next.indent>=marker.column)break;
    }
    result.push({type:'list',ordered:list.ordered,start:list.start,items});continue;
   }
   const heading=headingStart(line);if(heading){const text=(heading[2]??'').replace(/(?:^|[ \t]+)#+[ \t]*$/,'').replace(/[ \t]+$/,'');result.push({type:'heading',level:heading[1].length,content:spans(text,at(i))});i++;continue;}
   const paragraph:string[]=[];const start=i;
   while(i<lines.length&&lines[i].trim()&&(i===start||!interrupt(lines[i]))){const text=lines[i];
    if(i>start&&/^ {0,3}(?:=+|-+)\s*$/.test(text))report(text,i,'Unsupported setext heading requires a readable projection');
    const reason=unsupportedLine(text);if(reason)report(text,i,reason);paragraph.push(text.replace(/^ {1,3}(?=\S)/,''));i++;
   }
   if(i<lines.length&&/^ {0,3}(?:=+|-+)\s*$/.test(lines[i])){report(lines[i],i,'Unsupported setext heading requires a readable projection');paragraph.push(lines[i++]);}
   const next=listMarker(lines[i]??'');if(next?.ordered&&next.start!==1)report(lines[i],i,'Non-1 ordered marker cannot interrupt a paragraph without changing semantics');
   result.push({type:'paragraph',content:spans(paragraph.join('\n'),at(start))});
  }return result;
 }
 return {raw,document:document(blocks(raw.replace(/\r\n?/g,'\n').split('\n'),'line')),loss};
}
const spaces=(text:string)=>text.replace(/ /g,'&#32;').replace(/\t/g,'&#9;');
const escape=(text:string)=>text.replace(/&/g,'&amp;').replace(/[\\`*_\[\]<>!#~|+@.()=-]/g,'\\$&').replace(/\n/g,'\\\n');
export function toMarkdown(value:Document):string|null {
 if(value.kind==='null')return null;
 const spans=(items:Inline[])=>items.map((s,index)=>{let source=s.text;const previous=items[index-1],next=items[index+1];let text=escape(source);
  if(!s.marks.length&&!s.href){if(previous?.marks.some(m=>m==='em'||m==='strong')&&punctuation(previous.text.at(-1))&&/^[\p{L}\p{N}]/u.test(source))text=`&#${source.codePointAt(0)};`+escape(source.slice([...source][0].length));if(next?.marks.some(m=>m==='em'||m==='strong')&&punctuation(next.text[0])&&/[\p{L}\p{N}]$/u.test(source)){const last=[...source].at(-1)!;text=text.slice(0,-escape(last).length)+`&#${last.codePointAt(0)};`;}}
  if(s.marks.includes('code')){const ticks='`'.repeat(Math.max(1,...[...s.text.matchAll(/`+/g)].map(m=>m[0].length+1)));const pad=s.text.startsWith('`')||s.text.endsWith('`')||s.text.startsWith(' ')&&s.text.endsWith(' ')?' ':'';text=ticks+pad+s.text+pad+ticks;}
  else if(s.href)text=text.replace(/^[ \t]+|[ \t]+$/g,spaces);
  if(s.marks.includes('em'))text=`${s.marks.includes('strong')?'_':'*'}${text}${s.marks.includes('strong')?'_':'*'}`;if(s.marks.includes('strong'))text=`**${text}**`;
  return s.href?`[${text}](<${s.href.replace(/&/g,'&amp;').replace(/</g,'%3C').replace(/>/g,'%3E')}>)`:text;
 }).join('').replace(/[ \t]+(?=\\\n|$)/g,spaces).replace(/(^|\n)([ \t]+)/g,(_whole,prefix:string,indent:string)=>prefix+spaces(indent));
 const blocks=(items:Block[]):string=>items.map((b,index)=>{
  if(b.type==='code'){const ticks='`'.repeat(Math.max(3,...[...b.text.matchAll(/`+/g)].map(m=>m[0].length+1)));return `${ticks}${b.language??''}\n${b.text}\n${ticks}`;}
  if(b.type==='list')return b.items.map((item,i)=>{const lines=blocks(item).split('\n'),marker=b.ordered?`${b.start+i}.`:index%2?'+':'-',indent=' '.repeat(marker.length+1);return `${marker} ${lines[0]??''}${lines.slice(1).map(l=>`\n${indent}${l}`).join('')}`;}).join('\n');
  return (b.type==='heading'?'#'.repeat(b.level??1)+' ':'')+spans(b.content);
 }).join('\n\n');return blocks(value.blocks);
}
