// Synthetic native editor regression; no network or production mutations.
import assert from 'node:assert/strict';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {launchBrowser} from './helpers/browser.mjs';
const out='review-artifacts/draft-diff';await mkdir(out,{recursive:true});
const browser=await launchBrowser();
try{
 const page=await browser.newPage({viewport:{width:1440,height:900}});
 await page.route('http://draft.test/**',async r=>{const name=new URL(r.request().url()).pathname.slice(1);try{await r.fulfill({body:await readFile('public/'+name),contentType:'text/javascript'})}catch{await r.abort()}});
 await page.goto('about:blank');
 await page.setContent('<style>body{font:22px/2 system-ui;padding:60px}p,li{max-width:980px}</style><p id="target">Alpha repeated aaaa 😀 &amp; spaces  <em>safe emphasis</em> and <a href="#">linked words</a><sup>[2]</sup>. '+('Long ordinary unchanged prose. '.repeat(8))+' omega.</p><ul><li id="item">List repeated aaaa 😀 <em>safe emphasis</em><sup>[3]</sup> '+('unchanged list prose '.repeat(12))+' end.</li></ul>');
 await page.addScriptTag({type:'module',content:`import {inlineDraftController,inlineDraftCSS} from 'http://draft.test/inline-draft.js';import {paintDraftDiff} from 'http://draft.test/inline-draft-diff.js';const style=document.createElement('style');style.textContent=inlineDraftCSS;document.head.append(style);window.changes=[];window.keys=[];const diff=document.createElement('section');document.body.append(diff);window.editor=inlineDraftController({doc:document,onChange:m=>{if(m.body===undefined)return;changes.push(m);if(!m.composing)paintDraftDiff(diff,original,m.body,[],x=>x)},onKey:k=>keys.push(k),translate:x=>x});window.ready=true;`});
 await page.waitForFunction(()=>window.ready);
 const begin=async(id='target')=>page.evaluate(id=>{const el=document.getElementById(id);window.original=el.textContent;window.originalHTML=el.innerHTML;editor.start(el)},id);
 const select=async(a,b)=>page.locator('[data-inline-editor]').evaluate((el,{a,b})=>{const w=document.createTreeWalker(el,4);let n,p=0,s,e,so,eo;while(n=w.nextNode()){if(!s&&p+n.length>=a){s=n;so=a-p}if(p+n.length>=b){e=n;eo=b-p;break}p+=n.length}const r=document.createRange();r.setStart(s,so);r.setEnd(e,eo);getSelection().removeAllRanges();getSelection().addRange(r)},{a,b});
 const evidence=[];
 for(const width of [1440,390]){await page.setViewportSize({width,height:900});for(const id of ['target','item']){const text=await page.locator('#'+id).textContent();for(const pos of [0,Math.floor(text.length/2),text.length-1]){await begin(id);await select(pos,pos+1);await page.keyboard.insertText('Z');const actual=await page.evaluate(()=>({old:[...document.querySelectorAll('[data-inline-old]:not([hidden])')].map(n=>n.textContent).join(''),next:window.changes.at(-1).body}));assert.equal(actual.old,text[pos]);assert.equal(actual.next,text.slice(0,pos)+'Z'+text.slice(pos+1));assert(await page.locator('[data-inline-editor] em').count());assert(await page.locator('[data-inline-editor] sup').count());evidence.push({width,id,pos,old:actual.old,next:'Z'});if(id==='target'&&pos===0){await page.screenshot({path:out+`/after-${width}.png`})}await page.evaluate(()=>editor.stop());assert.equal(await page.locator('#'+id).innerHTML(),await page.evaluate(()=>originalHTML))}}}
 // Native undo must restore original without replacing the active editable node.
 await begin();const handle=await page.locator('[data-inline-editor]').elementHandle();await select(3,4);await page.keyboard.insertText('Z');await page.keyboard.press('Control+z');assert.equal(await handle.textContent(),await page.evaluate(()=>original));assert.equal(await page.locator('[data-inline-old]:not([hidden])').count(),0);
 await page.keyboard.press('Control+Shift+z');assert.equal(await page.locator('[data-inline-old]:not([hidden])').textContent(),'h');await page.evaluate(()=>editor.stop());
 // Insert/delete, surrogate-boundary changes and composition don't rewrite nodes.
 for(const [a,b,next] of [[4,4,'Q'],[4,5,''],[20,22,'😃']]){await begin();const old=await page.evaluate(()=>original);await select(a,b);if(next)await page.keyboard.insertText(next);else await page.keyboard.press('Backspace');assert.equal(await page.evaluate(()=>changes.at(-1).body),old.slice(0,a)+next+old.slice(b));await page.evaluate(()=>editor.stop())}
 await begin();const emoji=await page.evaluate(()=>original.indexOf('😀'));await select(emoji,emoji+2);await page.keyboard.insertText('😃');assert.equal(await page.locator('[data-inline-old]').textContent(),'😀');assert.equal(await page.locator('section ins').textContent(),'😃');await page.evaluate(()=>editor.stop());
 await begin();const cdp=await page.context().newCDPSession(page);await select(0,1);
 const editorNode=page.locator('[data-inline-editor]');const imeHandle=await editorNode.elementHandle();
 await editorNode.evaluate(el=>{window.draftNode=el;window.richNode=el.querySelector('em');window.htmlWrites=0;for(const node of [el,el.parentElement])Object.defineProperty(node,'innerHTML',{set(){htmlWrites++;throw Error('unexpected editor rewrite')}})});
 await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
 assert.equal(await page.evaluate(()=>changes.at(-1).composing),true);
 await cdp.send('Input.imeSetComposition',{text:'中',selectionStart:1,selectionEnd:1});
 await editorNode.evaluate(el=>{for(const key of ['Enter','Escape']){const e=new KeyboardEvent('keydown',{key,isComposing:true,bubbles:true,cancelable:true});el.dispatchEvent(e);if(e.defaultPrevented)throw Error('IME key was intercepted')}});
 assert.deepEqual(await page.evaluate(()=>keys),[]);assert.equal(await page.locator('[data-inline-old]').count(),0);
 await cdp.send('Input.insertText',{text:'中文'});
 assert.equal(await page.evaluate(()=>changes.at(-1).composing),false);
 assert.equal(await imeHandle.textContent(),await page.evaluate(()=> '中文'+original.slice(1)));
 assert(await imeHandle.evaluate(el=>el===draftNode&&el.querySelector('em')===richNode&&htmlWrites===0&&!el.querySelector('ins,del,[data-inline-old],[data-inline-foreign]')));
 assert.equal(await page.locator('[data-inline-old]').textContent(),'A');assert.equal(await page.locator('section ins').textContent(),'中文');
 await editorNode.dispatchEvent('keydown',{key:'Enter',keyCode:229});assert.deepEqual(await page.evaluate(()=>keys),[]);
 await page.keyboard.press('Enter');assert.deepEqual(await page.evaluate(()=>keys),['submit']);
 await page.evaluate(()=>{delete draftNode.parentElement.innerHTML;editor.stop()});
 // Multiple native keystrokes, paste, long cross-line deletion and undo/redo.
 for(const width of [1440,390]){await page.setViewportSize({width,height:900});await begin();const old=await page.evaluate(()=>original);await select(6,14);await page.keyboard.type('TYPED');let wanted=old.slice(0,6)+'TYPED'+old.slice(14);assert.equal(await page.evaluate(()=>changes.at(-1).body),wanted);await select(60,160);await page.keyboard.press('Backspace');wanted=wanted.slice(0,60)+wanted.slice(160);assert.equal(await page.evaluate(()=>changes.at(-1).body),wanted);await page.keyboard.press('Control+z');assert.equal(await page.evaluate(()=>changes.at(-1).body),old.slice(0,6)+'TYPED'+old.slice(14));await page.keyboard.press('Control+Shift+z');assert.equal(await page.evaluate(()=>changes.at(-1).body),wanted);await select(wanted.length-7,wanted.length-6);await page.keyboard.insertText('Q');assert.equal(await page.locator('[data-inline-old]').count(),3);await page.screenshot({path:out+`/inline-crossline-${width}.png`});await page.evaluate(()=>editor.stop())}
 await writeFile(out+'/evidence.json',JSON.stringify(evidence,null,2));console.log('PASS native draft: p/li start/middle/end at 1440/390; exact one-letter deletion, preserved rich markup, cancel, native undo/redo, insertion/deletion/Unicode and composition.');
}finally{await browser.close()}
