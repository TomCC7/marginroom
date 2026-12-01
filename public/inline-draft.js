import {differences} from './revision-diff.js';
import {logicalRange} from './logical-text.js';

// Only native editing mutates the draft contents between start and stop.
export function inlineDraftController({doc,onChange,onKey,translate=(...args)=>doc.defaultView.__marginroomLocale.t(...args)}){
 const win=doc.defaultView;
 let current=null;
 const inside=e=>current?.editor.contains(e.target);
 function restoreSelection(el,start,end){
  const range=el&&logicalRange(el,start,end,'[data-review-ins],[data-review-point]');
  if(range){const selection=win.getSelection();selection.removeAllRanges();selection.addRange(range)}
 }
 function publish(){onChange({body:current.editor.textContent,composing:current.composing})}
 function lock(){
  if(!current||current.composing||current.locked)return null;
  const {editor}=current,selection=win.getSelection();
  current.locked=true;
  current.selection=doc.activeElement===editor&&selectionInside()?selection.getRangeAt(0).cloneRange():null;
  editor.contentEditable='false';editor.setAttribute('aria-readonly','true');
  return editor.textContent;
 }
 function unlock(){
  if(!current?.locked)return;
  const {editor,selection}=current;current.locked=false;current.selection=null;
  editor.contentEditable='true';editor.removeAttribute('aria-readonly');
  if(selection&&(doc.activeElement===doc.body||doc.activeElement===editor)){
   editor.focus({preventScroll:true});win.getSelection().removeAllRanges();win.getSelection().addRange(selection);
  }
 }
 function stop(){
  if(!current)return;
  const {el,original,thread}=current;current=null;
  el.replaceChildren(...original);
  if(thread!==undefined)el.dataset.reviewBlockThread=thread;
 }
 function start(el,html,proposedText){
  if(current||!el)return false;
  const source=doc.createRange();source.selectNodeContents(el);
  const editor=doc.createElement('span');editor.dataset.inlineEditor='';
  editor.contentEditable='true';editor.setAttribute('role','textbox');
  editor.setAttribute('aria-label',translate('frame.inlineDraft'));
  // Parse only the existing clean source snapshot, off the live document.
  if(typeof html==='string'){const template=doc.createElement('template');template.innerHTML=html;editor.append(template.content)}
  else editor.append(source.cloneContents());
  const base=editor.textContent;
  // Seed the saved proposal once while detached, retaining rich source markup
  // outside changed ranges. Never patch the user's working DOM with a diff.
  if(typeof proposedText==='string'&&proposedText!==base){
   try{
    for(const h of differences(base,proposedText).reverse()){
     const edit=logicalRange(editor,h.start,h.end);
     edit.deleteContents();if(h.next)edit.insertNode(doc.createTextNode(h.next));
    }
   }catch{return false}
  }
  current={el,original:[...el.childNodes],thread:el.dataset.reviewBlockThread,editor,composing:false};
  delete el.dataset.reviewBlockThread;
  el.replaceChildren(editor);
  editor.focus({preventScroll:true});
  const range=doc.createRange();range.selectNodeContents(editor);range.collapse(false);
  const selection=win.getSelection();selection.removeAllRanges();selection.addRange(range);
  publish();return true;
 }
 function selectionInside(){
  const s=win.getSelection(),el=current.editor;
  return s.rangeCount&&el.contains(s.anchorNode)&&el.contains(s.focusNode);
 }
 doc.addEventListener('beforeinput',e=>{
  if(!inside(e))return;
  if(current.locked){e.preventDefault();return}
  if(current.composing||e.isComposing)return;
  if(!selectionInside()||e.inputType==='insertFromDrop'){e.preventDefault();return}
  if(['insertParagraph','insertLineBreak'].includes(e.inputType)){e.preventDefault();onKey('submit')}
 });
 doc.addEventListener('input',e=>{if(inside(e))publish()});
 doc.addEventListener('compositionstart',e=>{if(inside(e)&&!current.locked){current.composing=true;publish()}});
 doc.addEventListener('compositionend',e=>{if(inside(e)&&!current.locked){current.composing=false;publish()}});
 doc.addEventListener('paste',e=>{
  if(!inside(e))return;
  e.preventDefault();if(current.locked||current.composing)return;
  const text=e.clipboardData.getData('text/plain');
  // Preserve the native undo transaction for plain-text paste.
  if(!/[\r\n]/.test(text)&&selectionInside())doc.execCommand('insertText',false,text);
 });
 doc.addEventListener('keydown',e=>{
  if(!inside(e)||!['Enter','Escape'].includes(e.key))return;
  e.stopImmediatePropagation();
  if(current.composing||e.isComposing)return;
  // Some WebKit versions report compositionend before the confirming keydown.
  if(e.keyCode===229){e.preventDefault();return}
  e.preventDefault();if(!current.locked)onKey(e.key==='Escape'?'cancel':'submit');
 },true);
 return {
  start,stop,lock,unlock,restoreSelection,
  locale(){current?.editor.setAttribute('aria-label',translate('frame.inlineDraft'))},
  get active(){return !!current},get anchor(){return current?.el.dataset.hsAnchor},
 };
}
export const inlineDraftCSS='[data-inline-editor]{color:inherit;background:transparent;text-decoration:none;outline:none;min-width:2px;white-space:pre-wrap}';
