import {differences,project} from './revision-diff.js';
// The native editable node and rich children survive input/composition. Only
// non-editable inline deletion decorations are reconciled around native text.
export function inlineDraftController({doc,onChange,onKey,translate=(...args)=>doc.defaultView.__marginroomLocale.t(...args)}){
 const win=doc.defaultView;
 let current=null;
 const body=el=>{const c=el.cloneNode(true);c.querySelectorAll('[data-inline-old],[data-inline-foreign]').forEach(n=>n.remove());return c.textContent};
 function offsets(el,start,end){const w=doc.createTreeWalker(el,4);let n,p=0,a,b,ao,bo;while(n=w.nextNode()){if(n.parentElement.closest('[data-inline-old],[data-inline-foreign],[data-review-ins],[data-review-point]'))continue;if(!a&&p+n.length>=start){a=n;ao=start-p}if(p+n.length>=end){b=n;bo=end-p;break}p+=n.length}const r=doc.createRange();if(!a||!b){if(start===0&&end===0){r.selectNodeContents(el);r.collapse(true);return r}return null}r.setStart(a,ao);r.setEnd(b,bo);return r}
 function restoreSelection(el,start,end){const r=offsets(el,start,end);if(r){const s=doc.defaultView.getSelection();s.removeAllRanges();s.addRange(r)}}
 function clearPaint(){if(!current)return;const c=current,s=doc.defaultView.getSelection();const marks=c.ins.querySelectorAll('[data-inline-old],[data-inline-foreign]');let selection=null;if(marks.length&&s?.rangeCount&&c.ins.contains(s.anchorNode)&&c.ins.contains(s.focusNode)){const offset=(node,n)=>{const r=doc.createRange();r.selectNodeContents(c.ins);r.setEnd(node,n);return body(r.cloneContents()).length};selection=[offset(s.anchorNode,s.anchorOffset),offset(s.focusNode,s.focusOffset)]}
  marks.forEach(n=>n.remove());for(const [left,right] of (c.splits||[]).reverse()){if(left.isConnected&&right.isConnected&&left.nextSibling===right){left.appendData(right.data);right.remove()}}c.splits=[];
  if(selection){const a=offsets(c.ins,selection[0],selection[0]),b=offsets(c.ins,selection[1],selection[1]);if(a&&b)s.setBaseAndExtent(a.startContainer,a.startOffset,b.startContainer,b.startOffset)}doc.defaultView.CSS?.highlights?.delete('inline-draft-insert');doc.defaultView.CSS?.highlights?.delete('inline-draft-foreign-old')
 }
 function paint(){if(!current||current.composing)return;const c=current,win=doc.defaultView,text=body(c.ins);let hunks;try{hunks=differences(c.old,text);c.error=null}catch(e){c.error=e.message;return}
  clearPaint();const ranges=[];let delta=0;
  // Ranges are live, so later inline deletion insertions keep their endpoints.
  for(const h of hunks){const start=h.start+delta,r=offsets(c.ins,start,start+h.next.length);if(r&&h.next)ranges.push(r);delta+=h.next.length-(h.end-h.start)}
  delta=0;for(const h of hunks){const start=h.start+delta;if(h.old){const r=offsets(c.ins,start,start);if(r){const del=doc.createElement('del');del.dataset.inlineOld='';del.contentEditable='false';del.setAttribute('aria-hidden','true');del.textContent=h.old;if(r.startContainer.nodeType===3){const left=r.startContainer,right=left.splitText(r.startOffset);c.splits.push([left,right]);right.before(del)}else r.insertNode(del)}}delta+=h.next.length-(h.end-h.start)}
  // Resolve highlights after inline deletions, using a right-biased start so
  // the noneditable old run is not included in the insertion highlight.
  ranges.length=0;delta=0;for(const h of hunks){const start=h.start+delta;if(h.next){const r=offsets(c.ins,start,start+h.next.length);if(r){const w=doc.createTreeWalker(c.ins,4);let n,p=0;while(n=w.nextNode()){if(n.parentElement.closest('[data-inline-old],[data-inline-foreign]'))continue;if(start<p+n.length){r.setStart(n,start-p);break}p+=n.length}ranges.push(r)}}delta+=h.next.length-(h.end-h.start)}
  if(c.foreign.length){const map=project(c.old,hunks),oldRanges=[];for(const h of c.foreign){const a=map.forward(h.start,'left'),b=map.forward(h.end,'right');const oldRange=offsets(c.ins,a,b);if(oldRange&&b>a)oldRanges.push(oldRange);if(h.next){const r=offsets(c.ins,b,b);if(r){const mark=doc.createElement('ins');mark.dataset.inlineForeign=h.id;mark.contentEditable='false';mark.setAttribute('aria-label',translate('frame.foreignDraft'));mark.textContent=h.next;if(r.startContainer.nodeType===3){const left=r.startContainer,right=left.splitText(r.startOffset);c.splits.push([left,right]);right.before(mark)}else r.insertNode(mark)}}}if(win.CSS?.highlights&&oldRanges.length)win.CSS.highlights.set('inline-draft-foreign-old',new win.Highlight(...oldRanges))}
  if(win.CSS?.highlights&&ranges.length)win.CSS.highlights.set('inline-draft-insert',new win.Highlight(...ranges));
 }
 // Removing an in-flow deletion mark can temporarily shorten the page by
 // many lines. Save the scroll owners before the native edit, not after the
 // browser has clamped them to that temporary layout.
 function captureScroll(el){const positions=[];for(let p=el.parentElement;p;p=p.parentElement){if(p===doc.scrollingElement||p.scrollLeft||p.scrollTop)positions.push([p,p.scrollLeft,p.scrollTop])}return positions}
 function restoreScroll(positions){for(const [el,x,y] of positions){if(el.isConnected&&(el.scrollLeft!==x||el.scrollTop!==y))el.scrollTo({left:x,top:y,behavior:'instant'})}}
 function measure(){if(!current)return;const r=current.ins.getBoundingClientRect();onChange({body:current.body,composing:current.composing,error:current.error,rect:{left:r.left,top:r.top,width:r.width,height:r.height}})}
 function render(){if(!current)return;const c=current,positions=c.editScroll||captureScroll(c.ins);c.editScroll=null;paint();restoreScroll(positions);c.body=body(c.ins);measure()}
 function prepareEdit(){const c=current;if(c.composing)return;const positions=c.editScroll??=captureScroll(c.ins);clearPaint();
  // Native boundary deletes can produce beforeinput without input. Restore
  // the decorations and geometry even when the browser makes no edit.
  win.requestAnimationFrame(()=>{if(current===c&&c.editScroll===positions)render()})
 }
 function stop(restore=true){if(!current)return;const c=current,positions=c.editScroll||captureScroll(c.ins);clearPaint();current=null;if(restore){c.el.innerHTML=c.html;restoreSelection(c.el,c.start,c.end)}restoreScroll(positions)}
 function start(el,start,end,proposedText,foreign=[]){stop();const r=offsets(el,start,end);if(!r)return false;const html=el.innerHTML,old=r.toString(),ins=doc.createElement('ins');ins.dataset.inlineEditor='';ins.contentEditable='true';ins.setAttribute('role','textbox');ins.setAttribute('aria-label',translate('frame.inlineDraft'));ins.append(r.cloneContents());r.deleteContents();r.insertNode(ins);current={el,html,old,start,end,ins,foreign,composing:false};
  if(typeof proposedText==='string'&&proposedText!==old){for(const h of differences(old,proposedText).reverse()){const edit=offsets(ins,h.start,h.end);edit.deleteContents();edit.insertNode(doc.createTextNode(h.next))}}
  ins.focus({preventScroll:true});const selected=doc.createRange();selected.selectNodeContents(ins);selected.collapse(false);const s=doc.defaultView.getSelection();s.removeAllRanges();s.addRange(selected);render();return true}
 doc.addEventListener('beforeinput',e=>{if(!current||!current.ins.contains(e.target))return;if(['insertParagraph','insertLineBreak'].includes(e.inputType)){e.preventDefault();onKey('submit');return}const s=doc.defaultView.getSelection();if(!s.rangeCount||!current.ins.contains(s.getRangeAt(0).startContainer)||!current.ins.contains(s.getRangeAt(0).endContainer)){e.preventDefault();return}prepareEdit()});
 doc.addEventListener('input',e=>{if(current&&current.ins.contains(e.target))render()});
 doc.addEventListener('compositionstart',e=>{if(current&&current.ins.contains(e.target)){prepareEdit();current.composing=true}});
 doc.addEventListener('compositionend',e=>{if(current&&current.ins.contains(e.target)){current.composing=false;render()}});
 doc.addEventListener('paste',e=>{if(!current||!current.ins.contains(e.target))return;e.preventDefault();const t=e.clipboardData.getData('text/plain');if(/[\r\n]/.test(t))return;doc.execCommand('insertText',false,t)});
 doc.addEventListener('keydown',e=>{if(!current||!current.ins.contains(e.target))return;if(e.key==='Escape'||(e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();e.stopImmediatePropagation();onKey(e.key==='Escape'?'cancel':'submit')}} ,true);
 doc.defaultView.addEventListener('scroll',measure,true);doc.defaultView.addEventListener('resize',measure);
 return {locale(){if(current)current.ins.setAttribute('aria-label',translate('frame.inlineDraft'));for(const n of doc.querySelectorAll('[data-inline-foreign]'))n.setAttribute('aria-label',translate('frame.foreignDraft'))},start,stop,measure,restoreSelection,get active(){return !!current},get anchor(){return current?.el.dataset.hsAnchor}};
}
export const inlineDraftCSS='[data-inline-editor]{color:inherit;background:transparent;text-decoration:none;outline:none;min-width:2px;white-space:pre-wrap}::highlight(inline-draft-foreign-old){color:#944b45;background:#f9e0dd;text-decoration:line-through}::highlight(inline-draft-insert){color:#205b40;background:#dcf0e2;text-decoration:underline}[data-inline-old],[data-inline-foreign]{display:inline;color:#944b45;background:#f9e0dd;text-decoration:line-through;user-select:none;white-space:pre-wrap;pointer-events:none}[data-inline-old][hidden]{display:none!important}[data-inline-foreign]{color:#205b40;background:#dcf0e2;text-decoration:underline}';
