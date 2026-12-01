import {differences} from './revision-diff.js';

// This projection belongs to the viewer shell, never to the editable document.
export function paintDraftDiff(target,baseText,body,foreign,tr){
 const doc=target.ownerDocument,rows=[];
 const note=key=>{const el=doc.createElement('p');el.textContent=tr(key);rows.push(el)};
 function row(old,next,id){
  const el=doc.createElement('div');
  if(old){const del=doc.createElement('del');del.dataset.inlineOld='';del.textContent=old;el.append(del)}
  if(old&&next)el.append(' ');
  if(next){const ins=doc.createElement('ins');ins.textContent=next;if(id)ins.dataset.inlineForeign=id;el.append(ins)}
  rows.push(el);
 }
 try{
  const hunks=differences(baseText,body);
  if(!hunks.length)note('review.draftDiffEmpty');
  for(const h of hunks)row(h.old,h.next);
 }catch{note('review.draftDiffUnavailable')}
 if(foreign.length){note('frame.foreignDraft');for(const h of foreign)row(baseText.slice(h.start,h.end),h.next,h.id)}
 target.replaceChildren(...rows);
}
