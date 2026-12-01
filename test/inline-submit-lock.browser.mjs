// Native Chromium against the real revision route and disposable on-disk SQLite.
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes} from 'node:crypto';
import {launchBrowser} from './helpers/browser.mjs';

const dir=await mkdtemp(join(tmpdir(),'inline-submit-lock-'));
const flag=join(dir,'maintenance.flag');
process.env.MMW_MAINTENANCE_FILE=flag;
process.env.HS_DOCS_DIR=join(dir,'docs');await mkdir(process.env.HS_DOCS_DIR);
process.env.OWNER_KEY=randomBytes(32).toString('hex');
process.env.SESSION_SECRET=randomBytes(32).toString('hex');
const runtime=resolve(process.env.REVISION_RUNTIME||'.');
const {openDb}=await import(join(runtime,'db.js'));
const {createApp}=await import(join(runtime,'server.js'));
const db=openDb(join(dir,'test.db'));
const server=await new Promise(done=>{const s=createApp(db).listen(0,'127.0.0.1',()=>done(s))});
const base=`http://127.0.0.1:${server.address().port}`;
let browser;
try{
 browser=await launchBrowser();
 for(const frame of [true,false])for(const width of [1440,390]){
  const ctx=await browser.newContext({locale:'en-US',viewport:{width,height:1000},hasTouch:width===390});
  const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await ctx.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
  await page.goto(base+'/?key='+process.env.OWNER_KEY);
  await page.waitForFunction(()=>!location.search.includes('key='));
  const text='Alpha preserved prose with 😀 and a rich inline span.';
  const html=`<style>body{font:20px/1.8 system-ui;padding:28px}p{max-width:760px}</style><h1>Fixture ${frame} ${width}</h1>`+
   '<p>Before target</p>'.repeat(24)+`<p id="target">${text.replace('rich','<em>rich</em>')}</p>`+'<p>After target</p>'.repeat(40);
  await page.locator('#import').click();
  await page.locator('#htmlFile').setInputFiles({name:'draft-lock.html',mimeType:'text/html',buffer:Buffer.from(html)});
  await page.locator('#doImport').click();await page.waitForURL('**/viewer.html?doc=*');
  const id=new URL(page.url()).searchParams.get('doc');
  const iframe=page.locator('iframe.hs-static-preview');await page.waitForFunction(()=>document.querySelector('iframe')?.dataset.previewScale);
  if(!frame){
   // Exercise the existing article renderer (not exposed in the preview picker).
   await page.locator('#preview-mode').evaluate(n=>{n.add(new Option('Article test','article'));n.value='article';n.dispatchEvent(new Event('change'))});
   await iframe.waitFor({state:'hidden'});
  }else assert.equal(await iframe.getAttribute('sandbox'),'allow-scripts');
  const src=frame?page.frames()[1]:page.mainFrame();
  const target=src.locator('#target'),editor=src.locator('[data-inline-editor]');
  const anchor=await target.getAttribute('data-hs-anchor'),url=base+'/api/revision/'+id;
  const snapshot=()=>ctx.request.get(url+'?anchor='+encodeURIComponent(anchor)).then(r=>r.json());
  await page.locator(width===390?'.dock [data-mode=suggest]':'.topbar [data-mode=suggest]').click();
  await target.evaluate(el=>{const r=el.getBoundingClientRect();scrollBy(0,r.top-420)});
  await target.dispatchEvent('keydown',{key:'Enter'});
  await page.locator('#selection-suggest').click();await editor.waitFor();
  const submit=page.locator('#submit-draft'),cancel=page.locator('#cancel-draft');
  const liveBody=()=>editor.textContent();
  const head=async()=>editor.evaluate(el=>{el.focus({preventScroll:true});getSelection().setBaseAndExtent(el.firstChild,0,el.firstChild,0)});
  await head();await page.keyboard.insertText('First '.repeat(400));
  const toggle=page.locator('#draft-diff');
  await (await toggle.evaluate(el=>el.localName)==='details'?toggle.locator('summary'):toggle).click();
  const panel=page.locator('#draft-diff-content');await panel.waitFor();
  // Scroll the actual document while the Diff is open; exercise the original
  // occlusion band as well as a middle position, with real hit routing and input.
  for(const y of [480,650]){
   const box=frame?await iframe.boundingBox():{x:0,y:0,width};
   const scale=box.width/await src.evaluate(()=>innerWidth);
   const beforeScroll=await src.evaluate(()=>scrollY);
   const point=await editor.evaluate((el,y)=>{
    scrollBy(0,el.getBoundingClientRect().top-y);
    const r=document.createRange(),walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
    let n,offset=1;while(n=walker.nextNode()){if(offset<n.length)break;offset-=n.length}
    r.setStart(n,offset);r.setEnd(n,offset+1);
    const c=r.getBoundingClientRect();return {x:c.left+c.width/2,y:c.top+c.height/2+scrollY};
   },(y-box.y)/scale);
   const sy=await src.evaluate(()=>scrollY);assert.notEqual(sy,beforeScroll);
   const x=box.x+point.x*scale,cy=box.y+(point.y-sy)*scale;
   assert(await page.evaluate(({x,cy,frame})=>{
    const hit=document.elementFromPoint(x,cy);
    return !!hit?.closest(frame?'iframe.hs-static-preview':'[data-inline-editor]');
   },{x,cy,frame}),`Diff blocks editor pointer at ${width} / frame=${frame} / y=${cy}`);
   if(width===390)await page.touchscreen.tap(x,cy);else await page.mouse.click(x,cy);
   const at=await editor.evaluate(el=>{
    const s=getSelection(),r=document.createRange();
    if(document.activeElement!==el||!s.isCollapsed||!el.contains(s.focusNode))return null;
    r.selectNodeContents(el);r.setEnd(s.focusNode,s.focusOffset);return r.toString().length;
   });
   assert(at===1||at===2,`native caret offset ${at}`);
   const prior=await liveBody();await page.keyboard.insertText('Z');
   assert.equal(await liveBody(),prior.slice(0,at)+'Z'+prior.slice(at));
   assert(await panel.isVisible());
  }
  // Undo only the fixture edits, then submit a small approved diff.
  await page.keyboard.press('Control+a');
  await page.keyboard.insertText('START '+text);
  const initial=await liveBody();assert.equal(initial,'START '+text);
  const cdp=await ctx.newCDPSession(page);
  await cdp.send('Input.imeSetComposition',{text:'zhong',selectionStart:5,selectionEnd:5});
  await page.waitForFunction(()=>document.querySelector('#submit-draft').disabled);
  await editor.evaluate(el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true})));
  assert.equal((await snapshot()).proposedText,text);
  await cdp.send('Input.insertText',{text:'中'});
  const submitted=initial+'中';assert.equal(await liveBody(),submitted);
  await page.waitForFunction(()=>!document.querySelector('#submit-draft').disabled);

  async function pending(status,trigger,expected){
   let allow,seen,done;const gate=new Promise(r=>allow=r),started=new Promise(r=>seen=r),delivered=new Promise(r=>done=r);
   let count=0;
   const handler=async route=>{
    if(route.request().method()!=='POST')return route.continue();
    count++;
    const response=await route.fetch();seen({status:response.status(),body:route.request().postDataJSON().proposedText});
    await gate;try{await route.fulfill({response})}finally{done()}
   };
   await page.route(url,handler);
   try{
    await trigger();
    assert.deepEqual(await Promise.race([started,page.waitForTimeout(5000).then(()=>null)]),{status,body:expected});
    assert(await cancel.isDisabled());assert(await submit.isDisabled());
    assert.match(await submit.textContent(),/Submitting/);
    assert.equal(await editor.getAttribute('contenteditable'),'false');
    assert.equal(await editor.getAttribute('aria-readonly'),'true');
    await page.keyboard.insertText(' LATE');await page.keyboard.press('Backspace');
    await cdp.send('Input.imeSetComposition',{text:'晚',selectionStart:1,selectionEnd:1});
    await cdp.send('Input.insertText',{text:'晚'});
    assert.equal(await liveBody(),expected);
    assert.equal((await snapshot()).proposedText,status===200?expected:text);
   }finally{allow();if(count)await delivered;await page.unroute(url,handler);}
   assert.equal(count,1);
  }
  await writeFile(flag,'test');
  await pending(503,()=>page.keyboard.press('Enter'),submitted);
  await rm(flag);
  await src.waitForFunction(()=>document.querySelector('[data-inline-editor]')?.contentEditable==='true');
  await page.waitForFunction(()=>!document.querySelector('#submit-draft').disabled);
  assert.equal(await liveBody(),submitted);
  assert(await editor.evaluate(el=>document.activeElement===el&&el.contains(getSelection().focusNode)));
  await page.keyboard.insertText(' Retry');
  const retried=await liveBody();assert.equal(retried,submitted+' Retry');
  await pending(200,()=>submit.click(),retried);
  await editor.waitFor({state:'detached'});assert.equal((await snapshot()).proposedText,retried);
  assert.deepEqual(errors,[]);
  console.log(`PASS ${frame?'sandboxed iframe':'article'} ${width}: scroll/hit/type with Diff open; IME; delayed 503 unlock/type; delayed 200 with exact independent snapshot`);
  await ctx.close();
 }
}finally{await browser?.close();await new Promise(r=>server.close(r));db.close();await rm(dir,{recursive:true,force:true})}
