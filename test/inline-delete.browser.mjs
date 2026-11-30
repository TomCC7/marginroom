// Real disposable HTTP/SQLite and native Chromium. No API mocks or live writes.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {launchBrowser} from './helpers/browser.mjs';
const dir=await mkdtemp(path.join(tmpdir(),'inline-delete-'));
process.env.HS_DOCS_DIR=path.join(dir,'docs');
await mkdir(process.env.HS_DOCS_DIR);
process.env.OWNER_KEY=randomBytes(32).toString('hex');
process.env.SESSION_SECRET=randomBytes(32).toString('hex');
const runtime=path.resolve(process.env.REVISION_RUNTIME||'.');
const {openDb}=await import(path.join(runtime,'db.js'));
const {createApp}=await import(path.join(runtime,'server.js'));
const db=openDb(path.join(dir,'app.db'));
const server=await new Promise(resolve=>{
 const s=createApp(db).listen(0,'127.0.0.1',()=>resolve(s));
});
const base=`http://127.0.0.1:${server.address().port}`;
let browser;
try {
 browser=await launchBrowser();
 for(const disableScrollAnchoring of [false,true]){
  const ctx=await browser.newContext({locale:'en-US',viewport:{width:1440,height:850}});
  await ctx.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
  const page=await ctx.newPage(),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto(base+'/?key='+process.env.OWNER_KEY);
  await page.waitForFunction(()=>!location.search.includes('key='));
  const bulk='删'.repeat(1200);
  const html='<style>'+(disableScrollAnchoring?'html{overflow-anchor:none}':'')
   +'body{font:20px/1.7 system-ui}p{max-width:620px}</style><h1>Top</h1>'
   +'<p id="image">Before <img alt="icon" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="> after image</p>'
   +Array.from({length:65},(_,i)=>`<p>Filler paragraph ${i}</p>`).join('')
   +'<p id="target">Prefix '+bulk+' retained <em>emphasis</em><sup>[2]</sup> TAIL.</p><p id="after">End marker</p>';
  await page.locator('#import').click();await page.locator('#htmlFile').setInputFiles({name:'inline-delete.html',mimeType:'text/html',buffer:Buffer.from(html)});await page.locator('#doImport').click();await page.waitForURL('**/viewer.html?doc=*');await page.waitForFunction(()=>document.querySelector('iframe')?.dataset.previewScale);const frame=page.frames()[1];await page.locator('.topbar [data-mode=suggest]').click();
  const pick=async(id)=>{await frame.locator(id).dispatchEvent('keydown',{key:'Enter'});await page.locator('#selection-suggest').waitFor({state:'visible'})};
  await pick('#image');
  assert(await page.locator('#selection-suggest').isDisabled());
  assert.match(await page.locator('#rewrite-reason').textContent(),/structural|仅支持批注/);
  assert(await page.locator('#selection-action').isEnabled());
  await frame.locator('#after').evaluate(el=>el.scrollIntoView({block:'end'}));
  await pick('#target');
  const id=new URL(page.url()).searchParams.get('doc');
  const original=await frame.locator('#target').textContent();
  await page.locator('#selection-suggest').click();
  const editor=frame.locator('[data-inline-editor]');await editor.waitFor();
  const select=async (a,b)=>editor.evaluate((el,[a,b])=>{el.focus({preventScroll:true});const w=document.createTreeWalker(el,4);let n,p=0,s,e,so,eo;while(n=w.nextNode()){if(n.parentElement.closest('[data-inline-old],[data-inline-foreign]'))continue;if(!s&&p+n.length>=a){s=n;so=a-p}if(p+n.length>=b){e=n;eo=b-p;break}p+=n.length}getSelection().setBaseAndExtent(s,so,e,eo)},[a,b]);
  const measure=()=>editor.evaluate(el=>{
   const s=getSelection(),range=document.createRange(),strip=n=>{
    n.querySelectorAll('[data-inline-old],[data-inline-foreign]').forEach(mark=>mark.remove());return n.textContent;
   };
   range.selectNodeContents(el);range.setEnd(s.focusNode,s.focusOffset);
   return {y:scrollY,maxY:document.scrollingElement.scrollHeight-innerHeight,caret:strip(range.cloneContents()).length,body:strip(el.cloneNode(true)),marks:[...el.querySelectorAll('[data-inline-old]')].map(n=>n.textContent)};
  });
  // A native selection deletion in the middle, then a native collapsed delete
  // at the end of the same paragraph after scrolling to the bottom.
  const start=original.indexOf(bulk),end=start+bulk.length+1;
  const settle=()=>frame.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  await select(start,end);
  await page.keyboard.press('Delete');await settle();
  const middle=original.slice(0,start)+original.slice(end);
  const first=await measure();assert.equal(first.body,middle);assert.equal(first.caret,start);
  const bottom=()=>frame.evaluate(()=>scrollTo(0,document.scrollingElement.scrollHeight));
  await bottom();await settle();await select(middle.length,middle.length);
  const before=await measure();assert(before.y>2000);
  const hostScroll=()=>page.locator('#article').evaluate(el=>[scrollY,el.scrollTop,el.scrollLeft]);
  const hostBefore=await hostScroll();
  await page.keyboard.press('Backspace');await settle();
  const after=await measure(),hostAfter=await hostScroll(),expected=middle.slice(0,-1);
  assert.equal(after.body,expected);assert.equal(after.caret,expected.length);
  const responsePromise=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/revision/'+id);
  await page.locator('#submit-draft').click();const response=await responsePromise,result=await response.json();
  console.log(JSON.stringify({disableScrollAnchoring,beforeY:before.y,maxY:before.maxY,afterY:after.y,caret:after.caret,marks:after.marks.map(t=>t.length),status:response.status(),error:result.error}));
  const failures=[];
  if(Math.abs(before.y-before.maxY)>2)failures.push(`iframe could not retain bottom scroll: ${before.y} of ${before.maxY}`);
  if(response.status()!==200)failures.push(`submit returned ${response.status()}: ${result.error}`);
  if(Math.abs(after.y-before.y)>2)failures.push(`iframe jumped from ${before.y} to ${after.y}`);
  assert.deepEqual(failures,[]);
  assert.deepEqual(hostBefore,hostAfter);
  assert.deepEqual(after.marks,[bulk+' ','.']);
  assert.equal(result.snapshot.proposedText,expected);
  const rows=result.snapshot.records.filter(r=>r.kind==='rewrite'&&r.status==='open');
  assert.deepEqual(rows.map(r=>[r.range_start,r.range_end,r.quote,r.body]),[[start,end,bulk+' ',''],[original.length-1,original.length,'.','']]);
  const request=ctx.request;
  const persisted=await request.get(`${base}/api/doc/${id}`).then(r=>r.json());
  assert.deepEqual(persisted.overlay,{});assert.equal(persisted.baseHtml,html);
  for(const row of rows)assert((await request.post(`${base}/api/suggest/${id}/${row.id}/accept`)).ok());
  await page.reload();await page.waitForFunction(()=>document.querySelector('iframe')?.dataset.previewScale);
  const reopened=page.frames()[1];await reopened.waitForSelector('#target');
  assert.equal(await reopened.locator('#target').textContent(),expected);
  assert.equal(await reopened.locator('#target em').textContent(),'emphasis');
  assert.equal(await reopened.locator('#target sup').textContent(),'[2]');
  assert.equal(await reopened.locator('#image img').getAttribute('alt'),'icon');
  assert.equal(await reopened.locator('#after').textContent(),'End marker');
  assert.deepEqual(errors,[]);
  await ctx.close();
 }
 console.log('PASS Chromium: native middle/tail deletes with/without scroll anchoring, caret and both scroll owners, SQLite submit/accept/reload, rich DOM, image guard.');
}finally{await browser?.close();await new Promise(r=>server.close(r));db.close();await rm(dir,{recursive:true,force:true})}
