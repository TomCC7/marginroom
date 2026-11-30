// Real Bun HTTP server, Chromium and disposable SQLite/filesystem; no route mocks.
import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {openDb, getSuggestion, setDocAccess, saveOverlay} from '../db.js';
import {machineAuth, digest} from '../machine-auth.js';
import {launchBrowser} from './helpers/browser.mjs';
import {srcsetReferences} from '../public/srcset.js';

const dir = await mkdtemp(path.join(tmpdir(), 'import-render-mode-'));
process.env.HS_DOCS_DIR = dir;
process.env.OWNER_KEY = randomUUID();
process.env.SESSION_SECRET = randomUUID();
const db = openDb(path.join(dir, 'test.db'));
const machine = machineAuth(db).issue();
let server, browser;
const entry = 'chapter/article.html';
const editable = 'Review this exact 😀 wording.';
const saved = 'Pre-existing accepted overlay.';
const html = `<!doctype html><html><head><link rel="stylesheet" href="../assets/style.css"></head><body><h1>Static article</h1><p id="revise">${editable}</p><p><strong>Important</strong> <span>context stays visible.</span></p><p id="overlay">Original overlay target.</p><img src="../assets/pixel.svg" srcset="../assets/pixel.svg 1x, ../assets/pixel.svg?hi=1 2x" alt="Fixture figure"><button id="control">Run fixture</button><output id="counter">0</output></body></html>`;
const script = `document.querySelector('#control').onclick=()=>document.querySelector('#counter').textContent='1'`;
const imagePath = 'assets/pixel.svg';
const image = color => `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="${color}"/></svg>`;
const assets = {'assets/style.css':'body{margin:32px}p{color:rgb(12,34,56)}',[imagePath]:image('blue'),'assets/counter.js':script,'assets/unused.js':'throw Error("unreferenced")'};
const childAssets = {...assets,[imagePath]:image('green')};
const legacyImage = image('red');
const pack = (name, source) => ({path:name,data:Buffer.from(source).toString('base64'),sha256:digest(source)});
try {
  const {createApp} = await import('../server.js');
  server = await new Promise(resolve=>{const s=createApp(db).listen(0,'127.0.0.1',()=>resolve(s));});
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (url, body, token) => {
    const r = await fetch(base+url,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
    const j=await r.json(); assert.equal(r.status,200,JSON.stringify(j)); return j;
  };
  const imageBytes = async url => {
    const r = await fetch(url); assert.equal(r.status,200,url);
    return Buffer.from(await r.arrayBuffer());
  };
  await mkdir(path.join(dir,'assets'));
  await writeFile(path.join(dir,imagePath),legacyImage);
  assert.deepEqual(await imageBytes(base+'/docs/'+imagePath),Buffer.from(legacyImage));
  const importDoc = (source, markup, previous, members = assets) => api('/api/imports',{entry,source,previous,files:[pack(entry,markup),...Object.entries(members).map(([n,v])=>pack(n,v))]},machine.token);
  const interactive = await importDoc('interactive-fixture',html.replace('</body>','<script src="../assets/counter.js"></script></body>'));
  const parent = await importDoc('static-fixture',html);
  const childHtml = html.replace('Static article','Static article, second version');
  const child = await importDoc('static-fixture',childHtml,parent.document,childAssets);
  const id = child.document;
  assert.equal(child.previous,parent.document); assert.equal(child.series,parent.series);
  const overlayAnchor = digest('Original overlay target.');
  saveOverlay(db,id,{[overlayAnchor]:{text:saved}},new Date().toISOString());
  const rows = table => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
  const importsBefore = rows('imported_documents');
  const originalFiles = new Map([[`${id}.html`,childHtml],[`${id}.raw.html`,childHtml],[`bundles/${id}/${entry}`,childHtml],...Object.entries(childAssets).map(([n,v])=>[`bundles/${id}/${n}`,v])]);
  // Existing no-raw seed continues to work. Nested author content is conservative.
  await writeFile(path.join(dir,'plain.html'),'<p>Seed</p>');
  const seed=await api('/api/doc/plain'); assert.equal(seed.hasRaw,false); assert.equal(seed.renderMode,'static');
  const nested=await importDoc('nested-fixture','<p>Embedded</p><iframe srcdoc="&lt;script>document.body.dataset.ready=1&lt;/script>"></iframe>');
  const embeddedCases = [nested,
    await importDoc('handler-fixture','<button onclick="this.textContent=1">Click</button>'),
    await importDoc('url-fixture','<a href="java&#9;script:void(0)">Click</a>')];
  for(const item of embeddedCases) assert.equal((await api('/api/doc/'+item.document)).renderMode,'interactive');
  const commented = await importDoc('commented-fixture','<!-- <script>example</script> --><p>No author script</p>');
  assert.equal((await api('/api/doc/'+commented.document)).renderMode,'static');
  const newFixtureIds=new Set([...embeddedCases,commented].map(item=>item.document));
  assert.deepEqual(rows('imported_documents').filter(r=>!newFixtureIds.has(r.doc)),importsBefore);

  browser=await launchBrowser();
  const guest=await browser.newContext({locale:'en-US',viewport:{width:1440,height:980}});
  const page=await guest.newPage(), errors=[], requests=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>requests.push(new URL(r.url()).pathname));
  const go=async (p,doc)=>{
    await p.goto(base+'/viewer.html?doc='+doc);
    await p.waitForFunction(()=>document.querySelector('iframe.preview-content')?.dataset.previewScale);
    assert.equal(await p.locator('iframe.preview-content').getAttribute('sandbox'),'allow-scripts');
    const f=p.frames().find(f=>f.parentFrame()===p.mainFrame());
    await f.waitForSelector('#revise');
    assert.equal(await f.evaluate(()=>self.origin),'null');
    return f;
  };
  const annotate=p=>p.locator('.topbar [data-mode="suggest"]').click();
  const postComment=async (p,body)=>{
    await p.locator('#selection-action').click(); await p.locator('#comment-body').fill(body);
    await p.locator('#send-comment').click(); await p.locator('#composer').waitFor({state:'hidden'});
  };
  const records=async (ctx,doc)=>{
    const r=await ctx.request.get(base+'/api/suggestions/'+doc+'?status=all');
    assert.equal(r.status(),200); return (await r.json()).suggestions;
  };

  const interactiveMeta=await api('/api/doc/'+interactive.document);
  assert.equal(interactiveMeta.hasRaw,true); assert.equal(interactiveMeta.renderMode,'interactive');
  let frame=await go(page,interactive.document);
  assert.equal(await page.locator('iframe.hs-static-preview').count(),0);
  await frame.locator('#control').click(); assert.equal(await frame.locator('#counter').textContent(),'1');
  // The old iframe issued a real c3 anchor for an anonymous target with a relative URL.
  // Use the unchanged shared article body (all script/visual fixture changes are excluded).
  await page.reload(); frame=await go(page,interactive.document);
  await annotate(page); await frame.locator('img').click();
  await page.locator('#selection-action').waitFor({state:'visible'});
  assert.equal(await page.locator('#selection-suggest').isHidden(),true);
  await page.locator('#rewrite-reason').waitFor({state:'visible'});
  assert.equal(await page.locator('#rewrite-reason').textContent(),'Interactive pages support comments, not inline revisions');
  await postComment(page,'Interactive comments still work');
  const [oldLocator]=await records(guest,interactive.document);
  assert.match(oldLocator.anchor,/^c3:[a-f0-9]{64}:[a-z0-9.]+$/);
  console.log('PASS interactive: loaded bundle script executes in Browse, Revise inline hidden with explanation, real comment persisted');

  // Synthetic pre-upgrade records use the same HTML and locator generated by the old path.
  const hist=await api('/api/suggest/'+parent.document,{anchor:oldLocator.anchor,quote:oldLocator.quote,body:'Historical figure comment',kind:'comment'});
  await api(`/api/suggest/${parent.document}/${hist.suggestion.id}/replies`,{body:'Historical reply'});
  const historicalBefore=getSuggestion(db,hist.suggestion.id);
  // Anonymous c3 covers the complete document; make no promise that a changed
  // successor resolves it. Verify Locate on the exact original version instead.
  frame=await go(page,parent.document);
  await page.locator(`[data-locate="${hist.suggestion.id}"]`).click();
  await frame.locator('[data-review-overlay][data-review-picked]').waitFor({state:'visible'});
  const outline=await frame.locator('[data-review-overlay][data-review-picked]').boundingBox();
  const figure=await frame.locator('img').boundingBox();
  assert(outline&&figure&&Math.abs(outline.x-figure.x)<2&&Math.abs(outline.y-figure.y)<2);

  const meta=await api('/api/doc/'+id);
  assert.equal(meta.hasRaw,true); assert.equal(meta.renderMode,'static');
  assert.equal(meta.canSuggest,true); assert.equal(meta.canEdit,false);
  assert.equal((await api('/api/raw/'+id)).rawHtml,childHtml);
  requests.length=0;
  frame=await go(page,id);
  assert.equal(await page.locator('iframe.hs-static-preview').count(),1);
  await frame.waitForFunction(()=>document.querySelector('img')?.naturalWidth===20);
  assert.equal(await frame.locator('#revise').evaluate(n=>getComputedStyle(n).color),'rgb(12, 34, 56)');
  assert.equal(await frame.locator('#overlay').textContent(),saved);
  assert.equal(await frame.locator('strong').textContent(),'Important');
  assert.deepEqual(requests.filter(p=>p==='/api/raw/'+id||p.startsWith('/assets/')||p.endsWith('unused.js')),[]);
  const inherited=(await records(guest,id)).find(r=>r.id===hist.suggestion.id);
  assert.equal(inherited.sourceDocId,parent.document); assert.equal(inherited.replies[0].body,'Historical reply');
  console.log('PASS static: hasRaw and exact bytes retained, opaque static preview, nested CSS/image/srcset and existing overlay render; historical c3 Locate and version/reply continuity');

  setDocAccess(db,id,'view'); frame=await go(page,id);
  assert.equal(await page.locator('.topbar [data-mode="suggest"]').isDisabled(),true);
  setDocAccess(db,id,'suggest'); frame=await go(page,id);
  await annotate(page);
  // Range selections remain comment-only; whole eligible elements open inline editing.
  await frame.locator('#revise').evaluate(el=>{const r=document.createRange();r.setStart(el.firstChild,0);r.setEnd(el.firstChild,6);getSelection().removeAllRanges();getSelection().addRange(r);});
  await page.locator('#selection-action').waitFor({state:'visible'});
  assert.equal(await page.locator('#selection-suggest').isHidden(),true);
  await frame.evaluate(()=>getSelection().removeAllRanges());
  const revise=async()=>{await frame.locator('#revise').click();await page.locator('#selection-suggest').click();await frame.locator('[data-inline-editor]').waitFor();};
  await revise(); await page.keyboard.press('End'); await page.keyboard.insertText(' cancelled');
  await page.locator('#cancel-draft').click(); await frame.locator('[data-inline-editor]').waitFor({state:'detached'});
  assert.equal(await frame.locator('#revise').textContent(),editable);
  assert(!(await records(guest,id)).some(r=>r.kind==='rewrite'));
  await revise(); await page.keyboard.press('End'); await page.keyboard.insertText(' Approved.');
  await page.locator('#submit-draft').click(); await page.locator('#draft-actions').waitFor({state:'hidden'});
  const rewrite=(await records(guest,id)).find(r=>r.kind==='rewrite');
  assert(rewrite); assert.equal(rewrite.status,'open'); assert.equal(rewrite.base_text,editable);
  assert.equal(rewrite.range_start,editable.length); assert.equal(rewrite.range_end,editable.length);
  const owner=await browser.newContext({locale:'en-US',viewport:{width:1440,height:980}}), ownerPage=await owner.newPage();
  const handoff=await api('/api/management/handoff',{doc:id},machine.token);
  await ownerPage.goto(base+'/claim.html#'+handoff.token); await ownerPage.waitForURL('**/viewer.html?doc='+id);
  await ownerPage.locator(`[data-accept="${rewrite.id}"]`).click();
  await ownerPage.frameLocator('iframe.hs-static-preview').locator('#revise').filter({hasText:editable+' Approved.'}).waitFor();
  frame=await go(page,id); await frame.waitForFunction(t=>document.querySelector('#revise').textContent===t,editable+' Approved.');
  assert.equal((await records(guest,id)).find(r=>r.id===rewrite.id).status,'accepted');
  assert.equal(await frame.locator('#overlay').textContent(),saved);
  await page.locator('#more-btn').click(); const originalDownload=page.waitForEvent('download');
  await page.locator('#export-original-menu').click(); assert.deepEqual(await readFile(await (await originalDownload).path()),Buffer.from(childHtml));
  const reviewedDownload = async () => {
    await page.locator('#more-btn').click(); const download=page.waitForEvent('download');
    const start=requests.length;
    await page.locator('#export-menu').click();
    const markup=await readFile(await (await download).path(),'utf8');
    assert.deepEqual(requests.slice(start).filter(p=>p==='/api/assets'||p.startsWith('/docs/assets/')),[]);
    return markup;
  };
  const assertBundleImage = async (reviewed, resourceBase, expected) => {
    const attrs=await page.evaluate(markup=>{
      const img=new DOMParser().parseFromString(markup,'text/html').querySelector('img');
      return {src:img.getAttribute('src'),srcset:img.getAttribute('srcset')};
    },reviewed);
    assert.equal(attrs.src,'../assets/pixel.svg','reviewed export must keep the bundle-relative src');
    assert.equal(attrs.srcset,'../assets/pixel.svg 1x, ../assets/pixel.svg?hi=1 2x');
    for (const ref of [attrs.src,...srcsetReferences(attrs.srcset).map(r=>r.url)]) {
      assert.deepEqual(await imageBytes(new URL(ref,base+resourceBase)),Buffer.from(expected));
    }
  };
  const reviewed=await reviewedDownload();
  assert(reviewed.includes(editable+' Approved.')); assert(reviewed.includes(saved));
  await assertBundleImage(reviewed,meta.resourceBase,childAssets[imagePath]);
  await go(page,parent.document);
  await assertBundleImage(await reviewedDownload(),(await api('/api/doc/'+parent.document)).resourceBase,assets[imagePath]);
  console.log('PASS reviewed downloads retain src/srcset and resolve to distinct owning-bundle image bytes despite a legacy collision');
  for(const [name,expected] of originalFiles) assert.deepEqual(await readFile(path.join(dir,name)),Buffer.from(expected));
  assert.deepEqual(getSuggestion(db,hist.suggestion.id),historicalBefore);
  assert.deepEqual(rows('imported_documents').filter(r=>!newFixtureIds.has(r.doc)),importsBefore);
  assert.deepEqual(errors,[]);
  console.log('PASS static review: view/suggest/owner permissions, range remains comment-only, real cancel/submit/accept/reload, reviewed and byte-exact original downloads; original files and historical records unchanged');
} finally {
  await browser?.close();
  if(server) await new Promise(resolve=>server.close(resolve));
  db.close(); await rm(dir,{recursive:true,force:true});
}
