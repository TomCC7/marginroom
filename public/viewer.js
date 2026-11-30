import {srcsetReferences} from './srcset.js';
import {frameLocaleSource} from './frame-locale.js';
import {t as tr,locale,bind,onLocaleChange} from './i18n.js';
// markmyword viewer — edit-in-place + version history (MVP).
//
// Flow:
//   1. GET /api/doc/:id -> { baseHtml, overlay }
//   2. Render baseHtml faithfully into #hs-doc-root.
//   3. Assign CONTENT-HASH anchors to text-leaf blocks (see anchoring.js).
//   4. Apply overlay over matching anchors; overlay entries with no matching
//      anchor are STALE -> reported, never applied to the wrong element.
//   5. Editor: contenteditable, debounced save of textContent.
//   6. Version panel: list snapshots, preview, restore.
import { assignAnchors, assignCommentAnchors, normalizeText, GROUP_ATTR, groupShells, findUnreachableText, summarizeUnreachable } from './anchoring.js';
import { diffWords, renderDiffHtml } from './diff.js';
import { resolveAssets, forceRevealContent, summarizeMissing, healImageAssets } from './assets.js';
import {icon} from './icons.js';
import {logicalText,logicalSource} from './logical-text.js';
import { parseSuggestTarget, validRect, parseFrameReady } from './frame-messages.js';
import {annotationAffordances} from './annotation-affordances.js';
import {elementReview} from './element-review.js';
import {singleBlockRange} from './review-ranges.js';
import { resolveSpanSelection } from './span-select.js';
import { reviewerName, setReviewerName } from './identity.js';
import {applyDOMPatches} from './range-patches.js';
import { scopeCssText } from './scope-css.js';
import { modePolicy, canUseMode, defaultMode as pickDefaultMode } from './mode-policy.js';

const $ = (s) => document.querySelector(s);
const statusEl = $('#hs-status');
const statusTxt = statusEl.querySelector('.txt');
const warnEl = $('#hs-warn');
const root = $('#hs-doc-root');

let docId = null;
// Owner-facing mode, like Google Docs' Editing/Suggesting switch:
//   'edit'    -> changes apply directly to the live overlay (contenteditable)
//   'suggest' -> changes become tracked suggestions (accept/reject), live text untouched
let mode = 'edit';
const editMode = () => mode === 'edit';       // kept as a helper for existing call sites
let anchorMap = new Map();          // text anchor -> element (editable)
let commentMap = new Map();         // comment anchor -> element (non-text, commentable)
let baseText = new Map();            // anchor -> ORIGINAL template text (pre-overlay)
const pending = new Map();          // anchor -> latest text awaiting save
const saveTimers = new Map();
const saveRetries = new Map();      // anchor -> consecutive transient-failure count
const SAVE_MAX_RETRIES = 6;         // ~15s of 2.5s backoff before we stop and warn
let inflight = 0;
let suggestions = [];               // open suggestions for this doc
let pollTimer = null;
let isOwner = false;                 // are we the doc owner (vs. a reviewer)?
let myName = 'Owner';               // display name stamped on suggestions we make

// Link access control (Google-Docs "Anyone with the link can…"). `access` is the
// doc's level (view | suggest | edit); `canEdit`/`canSuggest` are what THIS caller
// may do given that level; `isDocOwner` gates showing the access picker. Defaults
// match the server's default so nothing is falsely locked before /api/doc returns.
let access = 'suggest';
let canEdit = true;
let canSuggest = true;
let isDocOwner = false;

// Interactive (JS) docs render inside a sandboxed iframe instead of inline. When
// set, `frame` is that iframe and `frameAnchors` is the set of editable anchors
// the in-frame controller reported (used to validate edit messages before we
// forward them to /api/edit — the frame runs untrusted JS, so we don't trust an
// anchor we didn't hand out).
let frame = null;
let frameAnchors = new Set();
let frameOrigText = {};   // anchor -> original rendered text (for source-patch)
let interactive = false;
let retainedOriginal = false;
let bundleAttributes = new WeakMap();
const previewCloneDocument = document.implementation.createHTMLDocument();

// Fall back for older servers, but a retained original is not a rendering mode.
function isInteractive(data) {
  if (data.renderMode === 'static') return false;
  if (data.renderMode === 'interactive') return true;
  return data.hasRaw === true;
}

function resolveBundleAttributes(root, resourceBase) {
  const originals = new WeakMap();
  if (!resourceBase) return originals;
  const base = new URL(resourceBase, location.origin);
  const scope = base.pathname.split('/').slice(0,3).join('/')+'/';
  const url = value => {
    const raw = value.trim();
    if (!raw || /^[#/?]|^[a-z][a-z\d+.-]*:/i.test(raw)) return value;
    const resolved = new URL(raw, base);
    return resolved.origin === base.origin && resolved.pathname.startsWith(scope)
      ? resolved.pathname + resolved.search + resolved.hash : '';
  };
  for (const el of root.querySelectorAll('[src],[srcset],[poster],image[href],use[href]')) {
    const before = {};
    for (const attr of ['src','srcset','poster', ...(['image','use'].includes(el.localName) ? ['href'] : [])]) {
      const value = el.getAttribute(attr);
      if (!value) continue;
      let projected = value;
      if (attr === 'srcset') {
        for (const ref of srcsetReferences(value).reverse()) projected = projected.slice(0,ref.s) + url(ref.url) + projected.slice(ref.e);
      } else projected = url(value);
      if (projected !== value) { before[attr] = value; el.setAttribute(attr,projected); }
    }
    if (Object.keys(before).length) originals.set(el,before);
  }
  return originals;
}

// The iframe owns the resource base, so restore literal source URLs there. In
// particular c3 element locators hash src/href, not their resolved URL.
function cloneForStaticPreview(node) {
  const clone = previewCloneDocument.importNode(node, true);
  if (node.nodeType === 1) {
    const clones = [clone,...clone.querySelectorAll('*')];
    [node,...node.querySelectorAll('*')].forEach((el,i) => {
      for (const [attr,value] of Object.entries(bundleAttributes.get(el)||{})) clones[i].setAttribute(attr,value);
    });
  }
  return clone;
}

// If an owner arrived here with ?key=… (the server has already set the owner
// cookie on this request), strip it from the visible URL so the secret can't
// linger in history / bookmarks / Referer. Auth carries on via the cookie.
(function stripOwnerKey() {
  const u = new URL(location.href);
  if (u.searchParams.has('key')) {
    u.searchParams.delete('key');
    history.replaceState(null, '', u.pathname + u.search + u.hash);
  }
})();

function getDocId() {
  const p = new URLSearchParams(location.search);
  if (p.get('doc')) return p.get('doc');
  const m = location.pathname.match(/\/d\/([^/]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}
function emptyDocument(key,params={}){const node=document.createElement('div');node.id='hs-empty';bind(node,key,params);root.replaceChildren(node);}
let bridgeStatus=null;
function setStatus(kind, text) {bridgeStatus=typeof text==='function'?text:()=>text;statusEl.className=kind;statusTxt.textContent=bridgeStatus();statusEl.dataset.bridgeStatus='true';document.dispatchEvent(new Event('bridge-status'));}
onLocaleChange(()=>{if(bridgeStatus&&statusEl.dataset.bridgeStatus==='true')statusTxt.textContent=bridgeStatus()});
onLocaleChange(()=>{if(warningCopy)warnEl.textContent=warningCopy()});
let warningCopy=null;
function warn(msg) {
  warningCopy=typeof msg==='function'?msg:()=>msg;msg=warningCopy();
  if (!msg) { warnEl.className = ''; warnEl.textContent = ''; return; }
  warnEl.textContent = msg; warnEl.className = 'show';
}

// Transient toast (bottom-center) for one-off notices that must NOT clobber the
// real document warnings — e.g. clicking a nav link to a companion file that
// wasn't uploaded. Auto-dismisses; a repeat message just resets the timer.
let flashTimer = null,flashCopy=null;
onLocaleChange(()=>{const node=document.getElementById('hs-flash-note');if(node&&flashCopy)node.textContent=flashCopy()});
function flashNote(msg) {
  flashCopy=typeof msg==='function'?msg:()=>msg;msg=flashCopy();
  let el = document.getElementById('hs-flash-note');
  if (!el) {
    el = document.createElement('div');
    el.id = 'hs-flash-note';
    el.style.cssText = 'position:fixed;left:50%;bottom:22px;transform:translateX(-50%);'
      + 'background:#282828;color:#faf9f5;font:13px/1.4 var(--hs-sans,sans-serif);'
      + 'padding:9px 15px;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.28);'
      + 'z-index:2000;max-width:80vw;opacity:0;transition:opacity .15s;pointer-events:none;';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.opacity = '1';
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.style.opacity = '0'; }, 3200);
}

// Overlay values are HTML-escaped text; decode to a plain string for textContent.
function decodeEntities(escaped) {
  const t = document.createElement('textarea');
  t.innerHTML = escaped;
  return t.value;
}

// Escape a plain string for safe interpolation into an innerHTML template.
// Server-stored reviewer text is escaped once at rest; anything we build into
// an HTML string here (rather than assigning via textContent) must be escaped
// so a decoded/plain value can never break out of its element.
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// --- grouped-block (data-hs-group) serialization ---
// A grouped container is edited as ONE section but keeps its inner paragraph
// shells. We serialize it as the shells' text joined by newlines, and re-render
// that text back into shells (cloning a template shell to preserve styling) so
// paragraph structure + styling survive and inline styles are never touched.
const GROUP_SEP = '\n';

function isGroup(el) { return el.hasAttribute(GROUP_ATTR); }

// Mark elements matching config.groups selectors as grouped blocks (data-hs-group)
// before anchoring. Invalid selectors are skipped, not fatal.
function applyGroupConfig(config) {
  const selectors = (config && Array.isArray(config.groups)) ? config.groups : [];
  for (const sel of selectors) {
    let matches;
    try { matches = root.querySelectorAll(sel); } catch { continue; }
    for (const el of matches) el.setAttribute(GROUP_ATTR, '');
  }
}

// Read a grouped container's current text (one line per paragraph shell).
// While the user edits a contenteditable region, the browser may insert its own
// <div>/<br> for new lines instead of cloning our shells. So we read the visible
// paragraph structure: prefer our shells, but if editing produced other block
// children or <br>-separated text, fall back to the container's line structure.
function readGroupText(container) {
  const shells = groupShells(container);
  // If every direct child is a shell we recognize, read them directly.
  const directBlocks = [...container.children].filter((c) => c.nodeType === 1);
  if (shells.length > 0 && shells.length === directBlocks.length) {
    return shells.map((s) => normalizeText(logicalText(s))).filter((t) => t !== '').join(GROUP_SEP);
  }
  // Fallback: reconstruct lines from mixed content (text nodes, <br>, blocks).
  const lines = [];
  let buf = '';
  const flush = () => { const t = normalizeText(buf); if (t) lines.push(t); buf = ''; };
  const walk = (node) => {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) buf += n.textContent;
      else if (n.nodeType === 1) {
        const tag = n.tagName.toLowerCase();
        if (tag === 'br') { flush(); }
        else if (['div', 'p'].includes(tag)) { flush(); walk(n); flush(); }
        else walk(n);
      }
    }
  };
  walk(container);
  flush();
  return lines.join(GROUP_SEP);
}

// Write `text` (newline-delimited paragraphs) back into `container`, reusing the
// existing shells as style templates. Grows/shrinks the shell count to match.
function writeGroupText(container, text) {
  const paras = String(text).split(/\r?\n/).map((s) => s.trim()).filter((s) => s.length > 0);
  let shells = groupShells(container);
  if (shells.length === 0) return; // nothing to template from; leave as-is
  const template = shells[0];
  // Ensure exactly paras.length shells, cloning the template for new ones.
  while (shells.length < paras.length) {
    const clone = template.cloneNode(false); // empty clone keeps tag+style/attrs
    template.parentNode.insertBefore(clone, shells[shells.length - 1].nextSibling);
    shells = groupShells(container);
  }
  while (shells.length > paras.length && shells.length > 1) {
    shells[shells.length - 1].remove();
    shells = groupShells(container);
  }
  for (let i = 0; i < shells.length; i++) shells[i].textContent = paras[i] ?? '';
}

function renderBaseHtml(baseHtml, resourceBase) {
  const parsed = new DOMParser().parseFromString(baseHtml, 'text/html');
  // DOMParser makes scripts inert only in the detached document. Imported
  // handlers, srcdoc frames and plugin documents would run at the viewer origin.
  // Parse first, then remove executable contexts and decoded script URLs before
  // importing any nodes (also protects legacy/seed files without a raw copy).
  parsed.querySelectorAll('script, iframe, frame, frameset, object, embed, base, meta, template, animate, animateMotion, animateTransform, set').forEach(n => n.remove());
  for (const el of parsed.querySelectorAll('*')) {
    // Author resource policies must not expose the review URL's query capability.
    if (['IMG','LINK','A','AREA','VIDEO','AUDIO','SOURCE'].includes(el.tagName)) el.setAttribute('referrerpolicy','no-referrer');
    for (const attr of [...el.attributes]) {
      const name = attr.localName.toLowerCase();
      const value = attr.value.replace(/[\u0000-\u0020\u007f]/g, '');
      if (name.startsWith('on') || name === 'srcdoc' ||
          (['href', 'src', 'action', 'formaction', 'data'].includes(name) &&
           /^(javascript|vbscript):/i.test(value))) el.removeAttributeNode(attr);
    }
  }
  // Preserve the deliverable's own styling (doc HTML is trusted) — but SCOPE it to
  // #hs-doc-root so it can't leak onto the viewer chrome (see DOC_SCOPE note above).
  const headBits = parsed.querySelectorAll('style, link[rel~="stylesheet" i]');
  headBits.forEach((n) => {
    if (n.tagName === 'STYLE') {
      const scoped = document.createElement('style');
      scoped.textContent = scopeCssText(n.textContent || '');
      document.head.appendChild(scoped);
    }
    // Unscopable external sheets remain in the opaque full preview only.
    // Remove body styles too, so their original global rules are never imported.
    n.remove();
  });
  root.innerHTML = '';
  const kids = parsed.body ? Array.from(parsed.body.childNodes) : [];
  // Resolve in the inert document before adopting resources into the viewer.
  bundleAttributes = resolveBundleAttributes(parsed.body, resourceBase);
  root.append(...kids.map(n => document.adoptNode(n)));
}

// Apply overlay text onto matching anchors. Returns count of stale (unmatched)
// overlay entries so the editor knows some saved edits couldn't be placed.
function applyOverlay(overlay) {
  let stale = 0;
  for (const [anchor, entry] of Object.entries(overlay || {})) {
    const el = anchorMap.get(anchor);
    if (!el || !entry) { stale++; continue; }
    const text = decodeEntities(entry.text);
    if (isGroup(el)) writeGroupText(el, text);
    else if(entry.patches){if(entry.patchBaseText!==undefined)el.textContent=entry.patchBaseText;if(!applyDOMPatches(el,entry.patches)){stale++;continue}}
    else el.textContent = text;
    el.setAttribute('data-hs-edited', '1');
  }
  return stale;
}

// Apply the current mode to the rendered doc:
//  - edit:    blocks are contenteditable (direct editing)
//  - suggest: blocks are NOT editable; clicking one opens a suggestion popup
function applyMode() {
  // A caller with neither edit nor suggest rights (view-only link) is read-only no
  // matter what mode string is set: never contenteditable, never a suggest popup.
  // The server enforces this too; this keeps the UI honest and clickless.
  const readOnly = !canEdit && !canSuggest;
  const editing = mode === 'edit' && !readOnly;
  const suggesting = mode === 'suggest' && !readOnly;
  document.body.classList.toggle('hs-edit', editing);
  document.body.classList.toggle('hs-suggest', suggesting);
  // Interactive docs live in the sandboxed frame; drive editability + suggest
  // behavior across the bridge. In suggest mode the frame captures clicks on ANY
  // element and posts back a `suggestTarget` (see onFrameMessage), which opens a
  // comment/rewrite popup positioned over the frame. Leaving suggest mode closes
  // any open popup so a stale popup can't float over a now-interactive doc.
  if (interactive) {
    if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: 'setMode', mode }, '*');
    if (!suggesting) closeSuggestPopup();
    return;
  }
  for (const el of anchorMap.values()) {
    if (editing) { el.setAttribute('contenteditable', 'true'); el.spellcheck = true; }
    else { el.removeAttribute('contenteditable'); el.spellcheck = false; }
  }
  if (!suggesting) { closeSuggestPopup(); closeSpanBar(); }
}

// Back-compat shim for the one remaining call in boot(); routes through applyMode.
function setEditable() { applyMode(); }

function scheduleSave(anchor, el) {
  pending.set(anchor, isGroup(el) ? readGroupText(el) : el.textContent);
  setStatus('dirty', ()=>tr('notice.editing'));
  if (saveTimers.has(anchor)) clearTimeout(saveTimers.get(anchor));
  saveTimers.set(anchor, setTimeout(() => saveBlock(anchor), 800));
}

async function maintenanceResponse(res) {
  return res.status === 503 && (await res.clone().json().catch(() => null))?.error === 'maintenance';
}

async function saveBlock(anchor) {
  if (!pending.has(anchor)) return;
  const text = pending.get(anchor);
  pending.delete(anchor);
  saveTimers.delete(anchor);
  inflight++;
  setStatus('dirty', ()=>tr('notice.saving'));
  try {
    const res = await fetch(`/api/edit/${encodeURIComponent(docId)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor, text }),
    });
    if (res.ok) {
      saveRetries.delete(anchor); // clean success resets the transient-failure count
      // This call still counts toward inflight until the finally below, so "last
      // one out" is inflight === 1 here, not 0.
      if (inflight === 1 && pending.size === 0) setStatus('saved', ()=>tr('notice.allSaved'));
      return;
    }
    if (await maintenanceResponse(res)) {
      if (!pending.has(anchor)) pending.set(anchor, text);
      setStatus('error', ()=>tr('errors.maintenance'));
      return;
    }
    // A 4xx is a PERMANENT refusal (not permitted, bad request), not a blip:
    // retrying it just spins forever — the "Saving→Failing→Saving→Failing" loop
    // that silently throws the edit away on reload. Stop, and say so honestly so
    // the reviewer isn't left thinking their work was saved.
    if (res.status >= 400 && res.status < 500) {
      let why = '';
      try { why = (await res.json())?.error || ''; } catch {}
      if (res.status === 403 || why === 'edit_not_allowed' || why === 'not_your_doc') {
        // The most common case: a guest on a doc they can't directly edit. Point
        // them at Suggesting (which they usually CAN do) instead of a dead retry.
        setStatus('error', "You don't have edit access — switch to Suggesting to propose changes.");
      } else {
        setStatus('error', `Couldn’t save this change (${why || res.status}).`);
      }
      // Any 4xx means this edit will NEVER be stored: roll the block back to its
      // last saved text so the doc doesn't keep showing an edit that vanishes on
      // reload (misleading the reviewer into thinking it saved).
      revertBlockToSaved(anchor);
      saveRetries.delete(anchor);
      return; // do NOT re-queue: the retry can never succeed
    }
    // 5xx / network-shaped failure: genuinely transient — bounded retry.
    throw new Error(`save ${res.status}`);
  } catch {
    // Bounded retry: a persistent 5xx/offline must not spin forever (the same
    // failure class as the original 4xx loop). Give up after SAVE_MAX_RETRIES and
    // keep the text pending so a later successful edit to the block still flushes.
    const tries = (saveRetries.get(anchor) || 0) + 1;
    saveRetries.set(anchor, tries);
    pending.set(anchor, text);
    if (tries <= SAVE_MAX_RETRIES) {
      setStatus('error', 'Save failed — retrying');
      setTimeout(() => saveBlock(anchor), 2500);
    } else {
      setStatus('error', 'Save keeps failing — your change is unsaved. Check your connection.');
    }
  } finally {
    inflight--;
  }
}

// Roll a block's on-screen text back to the last server-confirmed value after a
// refused edit, so the doc doesn't keep showing an edit that was never stored
// (which would vanish on reload and confuse the reviewer).
function revertBlockToSaved(anchor) {
  const el = anchorMap.get(anchor);
  if (!el) return;
  const saved = currentOverlay?.[anchor]?.text;
  const text = typeof saved === 'string' ? decodeEntities(saved) : baseText.get(anchor);
  if (typeof text !== 'string') return;
  if (isGroup(el)) writeGroupText(el, text);
  else el.textContent = text;
}

// IMPORTANT: editing text changes the element's textContent, which would change
// its content-hash. We keep the ORIGINAL anchor pinned on the element via
// data-hs-anchor and always save under that, so a block keeps one stable id for
// its whole editing session regardless of typed content.
function wireEditing() {
  root.addEventListener('input', (e) => {
    const el = e.target.closest?.('[data-hs-anchor]');
    if (!el || !editMode()) return;
    scheduleSave(el.getAttribute('data-hs-anchor'), el);
  });
  root.addEventListener('blur', (e) => {
    const el = e.target.closest?.('[data-hs-anchor]');
    if (!el || !editMode()) return;
    const a = el.getAttribute('data-hs-anchor');
    if (saveTimers.has(a)) { clearTimeout(saveTimers.get(a)); saveTimers.delete(a); }
    saveBlock(a);
  }, true);
  window.addEventListener('beforeunload', () => {
    for (const [a, text] of pending.entries()) {
      try {
        navigator.sendBeacon(
          `/api/edit/${encodeURIComponent(docId)}`,
          new Blob([JSON.stringify({ anchor: a, text })], { type: 'application/json' })
        );
      } catch { /* ignore */ }
    }
  });
  // Suggesting mode: after a mouseup, decide between:
  //  - a span selection inside a text block -> open the phrase-scoped popup
  //    IMMEDIATELY over the highlight (Google-Docs style; no extra click)
  //  - a plain click on a text block        -> whole-block suggest popup
  //  - a click on a non-text element        -> comment-only popup
  root.addEventListener('mouseup', (e) => {
    if (mode !== 'suggest') return;
    // Defer so the browser has finalized the selection from this mouseup.
    setTimeout(() => {
      const span = currentSpanSelection();
      // A highlighted phrase (or multi-paragraph range) opens a suggestion scoped
      // to JUST that selection, right away — no separate "Suggest edit" bar. For a
      // multi-block span there's no single el; pass the first block for positioning.
      if (span) { openSuggestPopup(span.multi ? span.blocks[0].el : span.el, { span }); return; }
      if (popupEl) return;
      const textEl = e.target.closest?.('[data-hs-anchor]');
      if (textEl) { openSuggestPopup(textEl); return; }
      // Non-text: comment on an image/chart/divider.
      const commentEl = e.target.closest?.('[data-hs-comment-anchor]');
      if (commentEl) openCommentPopup(commentEl);
    }, 0);
  });
}

// --- version history panel (with diffs) ---

// Overlay values are HTML-escaped text; decode for display/diffing.
function overlayText(entry) { return entry ? decodeEntities(entry.text) : undefined; }

// Compute what changed between an older overlay and a newer one. For each anchor
// whose text differs, produce { anchor, from, to }. `from` falls back to the
// block's original template text (baseText) when it's the first edit to a block.
function overlayChanges(prevOverlay, currOverlay) {
  const changes = [];
  const anchors = new Set([...Object.keys(prevOverlay || {}), ...Object.keys(currOverlay || {})]);
  for (const anchor of anchors) {
    const to = overlayText(currOverlay?.[anchor]);
    if (to === undefined) continue; // removed from overlay — ignore for display
    const from = overlayText(prevOverlay?.[anchor]) ?? baseText.get(anchor) ?? '';
    if (normalizeText(from) !== normalizeText(to)) changes.push({ anchor, from, to });
  }
  return changes;
}

async function loadVersions() {
  const panel = $('#hs-versions');
  panel.innerHTML = '<div class="hs-v-load">Loading history…</div>';
  try {
    const listRes = await fetch(`/api/versions/${encodeURIComponent(docId)}`);
    const { versions } = await listRes.json(); // newest first
    if (!versions.length) { panel.innerHTML = '<div class="hs-v-empty">No versions yet. Make an edit.</div>'; return; }

    // Fetch each version's full overlay so we can diff consecutive snapshots.
    // (Small histories; fine to fetch all. Could paginate later.)
    const full = await Promise.all(versions.map((v) =>
      fetch(`/api/version/${encodeURIComponent(docId)}/${v.id}`).then((r) => r.json())
    ));

    panel.innerHTML = '';
    for (let i = 0; i < full.length; i++) {
      const v = full[i];
      const prev = full[i + 1]; // next in list is older (newest-first order)
      const changes = overlayChanges(prev ? prev.overlay : {}, v.overlay);

      const row = document.createElement('div');
      row.className = 'hs-v-row';
      const when = new Date(v.ts).toLocaleString();
      const summary = v.label
        ? v.label
        : changes.length === 0 ? 'no text change'
        : changes.length === 1 ? '1 block changed'
        : `${changes.length} blocks changed`;

      row.innerHTML =
        `<button class="hs-v-toggle" title="Show changes">${icon('chevronRight')}</button>` +
        `<span class="hs-v-when">${escapeHtml(when)}</span>` +
        `<span class="hs-v-label">${escapeHtml(summary)}</span>`;
      const btn = document.createElement('button');
      btn.textContent = 'Restore';
      btn.className = 'hs-v-restore';
      btn.onclick = () => restore(v.id, when);
      row.appendChild(btn);
      panel.appendChild(row);

      // Collapsible diff detail.
      const detail = document.createElement('div');
      detail.className = 'hs-v-detail';
      if (changes.length === 0) {
        detail.innerHTML = '<div class="hs-v-nochange">No text changes in this version.</div>';
      } else {
        detail.innerHTML = changes.map((c) =>
          `<div class="hs-diff-block">${renderDiffHtml(diffWords(c.from, c.to))}</div>`
        ).join('');
      }
      panel.appendChild(detail);

      const toggle = row.querySelector('.hs-v-toggle');
      toggle.onclick = () => {
        const open = detail.classList.toggle('open');
        toggle.innerHTML = open ? icon('chevronDown') : icon('chevronRight');
      };
    }
  } catch {
    panel.innerHTML = '<div class="hs-v-empty">Failed to load history.</div>';
  }
}

async function restore(versionId, when) {
  if (!confirm(`Restore the version from ${when}? Current text will be replaced (a new version is saved so this is undoable).`)) return;
  setStatus('dirty', 'Restoring…');
  try {
    const res = await fetch(`/api/restore/${encodeURIComponent(docId)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ versionId }),
    });
    if (await maintenanceResponse(res)) { setStatus('error', ()=>tr('errors.maintenance')); return; }
    if (!res.ok) throw new Error();
    const { overlay } = await res.json();
    // Re-render clean base, re-anchor, re-apply restored overlay.
    await boot(overlay);
    setStatus('saved', 'Restored');
    loadVersions();
  } catch {
    setStatus('error', 'Restore failed');
  }
}

// --- suggestions (tracked changes) ---

// The current text of a block (edit-applied), used to pre-fill a rewrite and to
// store the "quote" a suggestion refers to.
function blockText(el) { return isGroup(el) ? readGroupText(el) : logicalText(el); }

// Resolve any suggestion anchor to its element: comment anchors ("c:…") live in
// commentMap (non-text elements), text anchors in anchorMap. A multi-block anchor
// ("m:a1,a2,…") resolves to its FIRST block (for goto/scroll + flash cosmetics).
function resolveAnchorEl(anchor) {
  if (!anchor) return undefined;
  if (anchor.startsWith('c:')) return commentMap.get(anchor);
  if (anchor.startsWith('m:')) return anchorMap.get(anchor.slice(2).split(',')[0]);
  return anchorMap.get(anchor);
}

// The list of block anchors packed into a multi-block anchor ("m:a1,a2,…"),
// or a single-element list for an ordinary anchor.
function multiBlockAnchors(anchor) {
  return (anchor && anchor.startsWith('m:')) ? anchor.slice(2).split(',').filter(Boolean) : [anchor];
}

// If there's a non-empty text selection that lands in an anchored block (in
// Suggesting mode), describe the span so we can suggest a rewrite of just that
// phrase. The clamping/whole-block logic lives in span-select.js (unit-tested);
// we pass blockText so grouped blocks report their combined text.
function currentSpanSelection() {
  return resolveSpanSelection(window, (el) => blockText(el));
}

let popupEl = null;
function closeSuggestPopup() { if (popupEl) { popupEl.remove(); popupEl = null; } }

// The visible viewport excludes the area covered by a phone keyboard.
function syncComposerViewport() {
  const vv = window.visualViewport;
  document.documentElement.style.setProperty('--hs-vv-height', `${vv ? vv.height : window.innerHeight}px`);
  document.documentElement.style.setProperty('--hs-vv-bottom', `${vv ? vv.offsetTop + vv.height : window.innerHeight}px`);
}
syncComposerViewport();
window.addEventListener('resize', syncComposerViewport);
window.visualViewport?.addEventListener('resize', syncComposerViewport);
window.visualViewport?.addEventListener('scroll', syncComposerViewport);

function decorateComposer(pop) {
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', 'Review selected content');
  const heading = document.createElement('div');
  heading.className = 'hs-sp-heading';
  heading.innerHTML = '<span>Review selected content</span><button type="button" class="hs-sp-close" aria-label="Close composer">×</button>';
  heading.querySelector('button').onclick = closeSuggestPopup;
  pop.prepend(heading);
  pop.querySelector('textarea').setAttribute('aria-label', 'Rewrite or comment text');
}

function focusComposerText(ta) {
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(0, 0);
  ta.scrollTop = 0;
}

// A multi-paragraph rewrite is whole-paragraph granularity, so we cap how many
// blocks one rewrite may span (the anchor list + re-split get unwieldy, and a
// giant rewrite is better left as a comment). Over the cap the popup drops the
// rewrite tab and offers comment-only; a comment can span any number of blocks.
const MAX_MULTI_REWRITE_BLOCKS = 8;

// Open the "suggest a change" popup.
//   - span mode (opts.span): rewrite/comment on just the highlighted phrase, OR
//     (opts.span.multi) a whole-paragraph rewrite/comment across several blocks.
//   - block mode (default):  rewrite/comment on the whole block.
function openSuggestPopup(el, opts = {}) {
  closeSuggestPopup();
  const span = opts.span || null;
  const multi = span && span.multi ? span : null;
  // For a multi-block selection the anchor is the packed "m:" list; otherwise the
  // clicked block's own anchor.
  const anchor = multi ? multi.anchor : el.getAttribute('data-hs-anchor');
  const blockFull = multi ? multi.phrase : blockText(el);
  const target = multi ? multi.phrase : (span ? span.phrase : blockFull.trim());
  // Rewrite is only offered when the block count is within the cap; a bigger
  // multi-selection is comment-only (honest about what a rewrite can splice back).
  const rewritable = !multi || multi.blocks.length <= MAX_MULTI_REWRITE_BLOCKS;
  const pop = document.createElement('div');
  pop.className = 'hs-suggest-pop';
  const scopeText = multi
    ? (rewritable
        ? `Rewriting ${multi.blocks.length} paragraphs (edit them below, one blank line between each)`
        : `Comment on ${multi.blocks.length} paragraphs (too many to rewrite at once — leave a comment)`)
    : span
    ? `on: “${target.slice(0, 90)}${target.length > 90 ? '…' : ''}”`
    : '';
  const scopeLabel = scopeText ? `<div class="hs-sp-scope">${escapeHtml(scopeText)}</div>` : '';
  const tabs = rewritable
    ? `<div class="hs-sp-tabs">
      <button data-kind="rewrite" class="active">Suggest rewrite</button>
      <button data-kind="comment">Comment</button>
    </div>`
    : '';
  pop.innerHTML = `
    ${tabs}
    ${scopeLabel}
    <textarea class="hs-sp-text" rows="${multi ? 8 : 4}"></textarea>
    <div class="hs-sp-actions">
      <button class="hs-sp-cancel">Cancel</button>
      <button class="hs-sp-submit">${rewritable ? 'Suggest' : 'Comment'}</button>
    </div>`;
  const ta = pop.querySelector('.hs-sp-text');
  let kind = rewritable ? 'rewrite' : 'comment';
  const setKind = (k) => {
    kind = k;
    pop.querySelectorAll('.hs-sp-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.kind === k));
    if (k === 'rewrite') {
      ta.value = target;
      ta.placeholder = multi ? 'Edit the paragraphs (one blank line between each)…'
        : span ? 'Edit the highlighted phrase…' : 'Edit the text to propose a rewrite…';
    } else {
      ta.value = '';
      ta.placeholder = multi ? 'Comment on these paragraphs…'
        : span ? 'Comment on the highlighted phrase…' : 'Leave a comment on this block…';
    }
    focusComposerText(ta);
  };
  pop.querySelectorAll('.hs-sp-tabs button').forEach((b) => b.onclick = () => setKind(b.dataset.kind));
  pop.querySelector('.hs-sp-cancel').onclick = closeSuggestPopup;
  pop.querySelector('.hs-sp-submit').onclick = async () => {
    const body = ta.value.trim();
    if (!body) { ta.focus(); return; }
    // Multi-block: span_occ -2 tells the server this is a whole-paragraph rewrite
    // across the packed anchor list; base_text carries the original paragraphs
    // (blank-line separated) so accept can re-split against them.
    const spanOcc = multi ? (kind === 'rewrite' ? -2 : -1) : (span ? span.spanOcc : -1);
    const submitted = await submitSuggestion({
      anchor,
      quote: target,
      body,
      kind,
      spanOcc,
      baseText: multi ? multi.phrase : (span ? blockFull : ''),
    });
    if (submitted) closeSuggestPopup();
  };

  // Position near the block (block mode) or the selection (span/multi mode).
  decorateComposer(pop);
  document.body.appendChild(pop);
  const r = (span && span.rect) ? span.rect : el.getBoundingClientRect();
  positionPopupNear(pop, r);
  popupEl = pop;
  setKind(kind);
}

// Describe a non-text element for a comment card ("image", "chart", etc.).
function describeCommentTarget(el) {
  const tag = el.tagName.toLowerCase();
  if (el.hasAttribute('data-hs-asset-missing')) return 'missing image';
  if (tag === 'img' || tag === 'picture') return 'image' + (el.getAttribute('alt') ? ` (“${el.getAttribute('alt').slice(0, 40)}”)` : '');
  if (tag === 'svg' || tag === 'canvas') return 'chart / graphic';
  if (tag === 'hr') return 'divider';
  if (tag === 'video' || tag === 'audio') return tag;
  return tag;
}

// Open a comment-only popup for a NON-TEXT element (image, chart, divider…).
// No rewrite tab — you can't rewrite an image's text; you leave a note pinned
// to the element via its comment anchor.
function openCommentPopup(el) {
  closeSuggestPopup();
  const commentAnchor = el.getAttribute('data-hs-comment-anchor');
  const what = describeCommentTarget(el);
  const pop = document.createElement('div');
  pop.className = 'hs-suggest-pop';
  pop.innerHTML = `
    <div class="hs-sp-scope">Comment on this ${what}</div>
    <textarea class="hs-sp-text" rows="4" placeholder="Leave a comment on this ${what}…"></textarea>
    <div class="hs-sp-actions">
      <button class="hs-sp-cancel">Cancel</button>
      <button class="hs-sp-submit">Comment</button>
    </div>`;
  const ta = pop.querySelector('.hs-sp-text');
  pop.querySelector('.hs-sp-cancel').onclick = closeSuggestPopup;
  pop.querySelector('.hs-sp-submit').onclick = async () => {
    const body = ta.value.trim();
    if (!body) { ta.focus(); return; }
    const submitted = await submitSuggestion({
      anchor: commentAnchor, quote: what, body, kind: 'comment', spanOcc: -1, baseText: '',
    });
    if (submitted) closeSuggestPopup();
  };
  decorateComposer(pop);
  document.body.appendChild(pop);
  const r = el.getBoundingClientRect();
  positionPopupNear(pop, r);
  popupEl = pop;
  focusComposerText(ta);
}

// Open a suggest/comment popup for an element clicked INSIDE the interactive
// frame. The frame can't reach our DOM, so it reports a target descriptor:
//   { anchor, isText, quote/snippet, rect (in FRAME coords) }
// We position the popup over the frame using the frame's own offset + the rect,
// and submit via the same /api/suggest path. Comment is always offered; a
// rewrite tab is offered only for real markup text (isText) — JS-generated text
// can be commented on but not baked into the download, so it stays comment-only.
function openFrameCommentPopup({ anchor, isText, snippet, rect }) {
  closeSuggestPopup();
  const label = snippet || (isText ? 'this text' : 'this element');
  const pop = document.createElement('div');
  pop.className = 'hs-suggest-pop';
  const tabs = isText && !document.body.hasAttribute('data-review-v3')
    ? `<div class="hs-sp-tabs"><button data-kind="rewrite">Suggest rewrite</button><button data-kind="comment">Comment</button></div>`
    : '';
  pop.innerHTML = `
    ${tabs}
    <div class="hs-sp-scope">${escapeHtml(label)}</div>
    <textarea class="hs-sp-text" rows="4"></textarea>
    <div class="hs-sp-actions">
      <button class="hs-sp-cancel">Cancel</button>
      <button class="hs-sp-submit">${isText ? 'Suggest' : 'Comment'}</button>
    </div>`;
  const ta = pop.querySelector('.hs-sp-text');
  // Default kind: rewrite when the target is editable markup text, else comment.
  let kind = isText && !document.body.hasAttribute('data-review-v3') ? 'rewrite' : 'comment';
  const setKind = (k) => {
    kind = k;
    pop.querySelectorAll('.hs-sp-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.kind === k));
    ta.placeholder = k === 'rewrite'
      ? 'Propose new wording for this text…'
      : 'Leave a comment (e.g. “make this header smaller”)…';
    focusComposerText(ta);
  };
  pop.querySelectorAll('.hs-sp-tabs button').forEach((b) => (b.onclick = () => setKind(b.dataset.kind)));
  pop.querySelector('.hs-sp-cancel').onclick = closeSuggestPopup;
  pop.querySelector('.hs-sp-submit').onclick = async () => {
    const body = ta.value.trim();
    if (!body) { ta.focus(); return; }
    const submitted = await submitSuggestion({ anchor, quote: label, body, kind, spanOcc: -1, baseText: '' });
    if (submitted) closeSuggestPopup();
  };
  decorateComposer(pop);
  document.body.appendChild(pop);
  const r = frameToParentRect(rect);
  positionPopupNear(pop, r);
  popupEl = pop;
  setKind(kind);
}

// Translate a rect reported in FRAME (iframe-internal) coordinates into the
// parent's viewport coordinates by adding the iframe's on-screen origin. The
// frame scrolls independently, so rect.top/left are already relative to the
// iframe's own viewport — exactly what adding the iframe box origin needs.
function frameToParentRect(rect) {
  const box = frame && frame.getBoundingClientRect ? frame.getBoundingClientRect() : { left: 0, top: 0 };
  const sx = frame?.offsetWidth ? box.width / frame.offsetWidth : 1;
  const sy = frame?.offsetHeight ? box.height / frame.offsetHeight : 1;
  const left = box.left + (rect.left + (frame?.clientLeft || 0)) * sx;
  const top = box.top + (rect.top + (frame?.clientTop || 0)) * sy;
  return { left, top, bottom: top + (rect.height || 0) * sy, right: left + (rect.width || 0) * sx };
}

// Place an already-appended popup near a target rect `r` (in VIEWPORT coords).
// Prefers below the target; flips ABOVE when there isn't room in the viewport,
// so a popup pinned to a low element never overflows off-screen. Also clamps the
// left edge so the popup stays fully on screen horizontally. `pop` must be in the
// DOM already (so we can measure its height).
function positionPopupNear(pop, r) {
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const ph = pop.offsetHeight || 220;
  const pw = pop.offsetWidth || 340;
  const gap = 6, margin = 8;
  // Vertical: below by default; flip above if it would run past the viewport
  // bottom AND there's more room above than below.
  const roomBelow = vh - r.bottom;
  const roomAbove = r.top;
  let topVp;
  if (roomBelow >= ph + gap || roomBelow >= roomAbove) {
    // Floor at `margin` too: if the popup is taller than the viewport, the min()
    // above can go negative — which would push the top off-screen ABOVE the
    // document origin, unrecoverable (can't scroll to negative). Clamp it so the
    // top never leaves the viewport; the bottom may still overflow (unavoidable
    // for a popup taller than the viewport), but that's recoverable by scrolling.
    topVp = Math.max(margin, Math.min(r.bottom + gap, vh - ph - margin));
  } else {
    topVp = Math.max(margin, r.top - ph - gap);
  }
  // Horizontal: align to the target's left, clamped into the viewport.
  let leftVp = Math.max(margin, r.left);
  if (leftVp + pw + margin > vw) leftVp = Math.max(margin, vw - pw - margin);
  pop.style.top = `${window.scrollY + topVp}px`;
  pop.style.left = `${window.scrollX + leftVp}px`;
}

// Highlighting a phrase now opens the phrase-scoped suggest popup IMMEDIATELY
// (see the mouseup handler) — there's no intermediate "Suggest edit" bar to click.
// closeSpanBar is kept as a harmless no-op so the mode-exit / Escape / outside-click
// cleanup paths don't need to change.
function closeSpanBar() { /* no span bar anymore; kept for call-site compatibility */ }

async function submitSuggestion({ anchor, quote, body, kind, spanOcc = -1, baseText: bt = '' }) {
  setStatus('dirty', 'Sending suggestion…');
  try {
    const res = await fetch(`/api/suggest/${encodeURIComponent(docId)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor, quote, body, kind, author: myName, spanOcc, baseText: bt }),
    });
    if (await maintenanceResponse(res)) { setStatus('error', ()=>tr('errors.maintenance')); return false; }
    if (!res.ok) throw new Error();
    setStatus('saved', 'Suggestion added');
    await loadSuggestions();
    document.body.classList.add('hs-show-suggest');
    return true;
  } catch {
    setStatus('error', 'Suggestion failed');
    return false;
  }
}

// Render the toolbar identity chip ("You: <name>"). Reviewers get a pencil hint
// that it's editable; the owner's is static.
function paintIdentityChip() {
  const chip = $('#hs-whoami');
  if (!chip) return;
  // Small avatar: show just the first letter; the full name lives in the tooltip.
  // (The name still stamps suggestions via myName; this is only the toolbar chip.)
  const name = myName || 'Anonymous';
  // Use the first CODE POINT, not charAt(0): an emoji/multibyte first char is a
  // surrogate pair, and charAt(0) would grab half of it and render a broken "�".
  const initial = escapeHtml([...name.trim()][0] || '?');
  chip.innerHTML = `<span class="hs-who-label">${initial}</span>`;
  chip.classList.toggle('hs-who-owner', isOwner);
  chip.title = isOwner
    ? `Your edits are attributed to ${name}`
    : `You: ${name} — click to change the name on your suggestions`;
}

// A brief bottom-center toast (used by Share). Auto-dismisses.
let toastTimer = null;
function toast(msg) {
  const el = $('#hs-toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

// The canonical shareable URL for this doc — never leaks a ?key= if one is present.
function shareLink() {
  const u = new URL(location.href);
  u.searchParams.delete('key');
  return u.href;
}

// Copy a string to the clipboard, with a legacy execCommand fallback for older
// browsers / insecure contexts. Returns true on success.
async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    return true;
  } catch { return false; }
}

// Open/close the Share popover (Google-Docs style). Opening fills the link field
// and — for the doc owner — the access-level control. `note` describes the current
// access so a reviewer understands what the link grants.
function openSharePopover() {
  const pop = $('#hs-share-pop');
  const btn = $('#hs-share-btn');
  if (!pop) return;
  $('#hs-share-link').value = shareLink();
  const row = $('#hs-access-row');
  if (row) {
    row.hidden = !isDocOwner;
    const sel = $('#hs-access-sel');
    if (sel) sel.value = access;
  }
  paintShareNote();
  pop.hidden = false;
  btn?.setAttribute('aria-expanded', 'true');
}
function closeSharePopover() {
  const pop = $('#hs-share-pop');
  if (!pop || pop.hidden) return;
  pop.hidden = true;
  $('#hs-share-btn')?.setAttribute('aria-expanded', 'false');
}
function toggleSharePopover() {
  const pop = $('#hs-share-pop');
  if (!pop) return;
  if (pop.hidden) openSharePopover(); else closeSharePopover();
}

// Human-readable note of what the link currently grants.
function paintShareNote() {
  const note = $('#hs-share-note');
  if (!note) return;
  const desc = {
    view: 'Anyone with the link can view this document.',
    suggest: 'Anyone with the link can view and suggest changes.',
    edit: 'Anyone with the link can view, suggest, and edit directly.',
  };
  note.textContent = desc[access] || desc.suggest;
}

// Wire the Share popover: open/close, copy the link, and (owner only) change the
// link-access level from inside the popover. Changing the level PUTs it and re-boots
// so the mode pill + editability reflect the new capabilities right away. Guests
// don't see the access row (and the server rejects their PUT regardless).
function wireShare() {
  const btn = $('#hs-share-btn');
  const pop = $('#hs-share-pop');
  if (!btn || !pop) return;

  btn.addEventListener('click', (e) => { e.stopPropagation(); toggleSharePopover(); });

  $('#hs-share-copy')?.addEventListener('click', async () => {
    const okCopy = await copyText(shareLink());
    toast(okCopy ? 'Link copied — share it with reviewers' : 'Copy failed — select the link and copy it');
  });

  const sel = $('#hs-access-sel');
  sel?.addEventListener('change', async () => {
    const level = sel.value;
    const prev = access;
    try {
      const res = await fetch(`/api/access/${encodeURIComponent(docId)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ level }),
      });
      if (await maintenanceResponse(res)) { sel.value = prev; toast(tr('errors.maintenance')); return; }
      if (!res.ok) throw new Error(`access ${res.status}`);
      access = level;
      paintShareNote();
      const labels = { view: 'view only', suggest: 'suggest', edit: 'edit' };
      toast(`Link access set to: ${labels[level] || level}`);
      // Re-boot so canEdit/canSuggest and the mode pill reflect the new level.
      await boot();
    } catch {
      sel.value = prev; // revert the control on failure
      toast('Could not change link access');
    }
  });

  // Clicks inside the popover shouldn't close it; outside clicks + Escape do.
  pop.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => closeSharePopover());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSharePopover(); });
}

async function loadSuggestions() {
  try {
    const res = await fetch(`/api/suggestions/${encodeURIComponent(docId)}`);
    const { suggestions: list } = await res.json();
    suggestions = list || [];
  } catch { /* keep last known */ }
  renderSuggestions();
  updateSuggestBadge();
}

function updateSuggestBadge() {
  const badge = $('#hs-suggest-count');
  if (badge) { badge.textContent = suggestions.length ? String(suggestions.length) : ''; badge.style.display = suggestions.length ? 'inline-block' : 'none'; }
}

function renderSuggestions() {
  const panel = $('#hs-suggestions');
  if (!panel) return;
  const head = '<h3>Suggestions</h3>';
  if (!suggestions.length) { panel.innerHTML = head + '<div class="hs-sg-empty">No open suggestions. In Suggesting mode, click a block to propose a change.</div>'; return; }
  panel.innerHTML = head + suggestions.map((s) => {
    const el = resolveAnchorEl(s.anchor);
    // quote/body are plain text here; renderDiffHtml re-escapes, and every other
    // interpolation below goes through escapeHtml — decoded text never hits
    // innerHTML raw (see the stored-XSS note on escapeHtml).
    const quote = decodeEntities(s.quote || '');
    // For interactive docs the element lives in the frame (not in our anchorMap),
    // so "found" is decided by the frame at goto time; only mark not-found once the
    // frame has told us it can't locate it (best-effort JS-element anchoring).
    const locatable = interactive ? !missingCommentAnchors.has(s.anchor) : !!el;
    const target = locatable ? quote : '(couldn’t locate on page)';
    const isRewrite = s.kind === 'rewrite';
    const isSpan = Number(s.span_occ) >= 0;
    const isMulti = (s.anchor || '').startsWith('m:');
    const diff = isRewrite ? renderDiffHtml(diffWords(quote, decodeEntities(s.body))) : '';
    const scope = isMulti
      ? `<span class="hs-sg-span">${multiBlockAnchors(s.anchor).length} paragraphs</span>`
      : isSpan ? '<span class="hs-sg-span">phrase</span>' : '';
    return `
      <div class="hs-sg-card" data-sid="${s.id}">
        <div class="hs-sg-meta"><span class="hs-sg-kind ${s.kind}">${isRewrite ? 'Rewrite' : 'Comment'}</span> ${scope} <span class="hs-sg-author">${escapeHtml(s.author || 'reviewer')}</span></div>
        ${isRewrite
          ? `<div class="hs-sg-diff">${diff}</div>`
          : `<div class="hs-sg-quote">on: “${escapeHtml((target || '').slice(0, 80))}”</div><div class="hs-sg-body">${escapeHtml(decodeEntities(s.body))}</div>`}
        <div class="hs-sg-actions">
          ${isRewrite ? `<button class="hs-sg-accept">Accept</button>` : ''}
          <button class="hs-sg-reject">${isRewrite ? 'Reject' : 'Resolve'}</button>
          <button class="hs-sg-goto" title="Scroll to block">${icon('jump', { size: 15 })}</button>
        </div>
      </div>`;
  }).join('');
  // Wire card buttons.
  for (const card of panel.querySelectorAll('.hs-sg-card')) {
    const sid = card.getAttribute('data-sid');
    card.querySelector('.hs-sg-accept')?.addEventListener('click', () => resolveSuggestion(sid, 'accept'));
    card.querySelector('.hs-sg-reject')?.addEventListener('click', () => resolveSuggestion(sid, 'reject'));
    card.querySelector('.hs-sg-goto')?.addEventListener('click', () => {
      const s = suggestions.find((x) => x.id === sid);
      if (!s) return;
      // Phone: the suggestions list is a full-width overlay, so close it before
      // scrolling — otherwise the block being jumped to stays hidden behind the
      // sheet. Desktop keeps the side rail open, as before.
      if (window.matchMedia('(max-width: 700px)').matches) document.body.classList.remove('hs-show-suggest');
      // Interactive doc: the element lives in the sandboxed frame, not our DOM.
      // Ask the frame to scroll to it + flash; it replies `commentMissing` if the
      // (best-effort) anchor can't be re-found, which marks the card.
      if (interactive) {
        if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: 'flashComment', anchor: s.anchor }, '*');
        return;
      }
      // Multi-block: scroll to the first block, flash EVERY block in the range.
      if ((s.anchor || '').startsWith('m:')) {
        const els = multiBlockAnchors(s.anchor).map((a) => anchorMap.get(a)).filter(Boolean);
        if (els.length) {
          els[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
          els.forEach((e) => e.classList.add('hs-flash'));
          setTimeout(() => els.forEach((e) => e.classList.remove('hs-flash')), 1200);
        }
        return;
      }
      const el = resolveAnchorEl(s.anchor);
      if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('hs-flash'); setTimeout(() => el.classList.remove('hs-flash'), 1200); }
    });
  }
}

async function resolveSuggestion(sid, action) {
  const verb = action === 'accept' ? 'accept' : 'resolve'; // UI calls reject "Resolve"
  setStatus('dirty', action === 'accept' ? 'Accepting…' : 'Resolving…');
  try {
    const res = await fetch(`/api/suggest/${encodeURIComponent(docId)}/${encodeURIComponent(sid)}/${action}`, { method: 'POST' });
    if (res.ok) {
      if (action === 'accept') {
        const { overlay } = await res.json();
        await boot(overlay);        // re-render with the accepted text applied
        loadVersions();
      }
      setStatus('saved', action === 'accept' ? 'Accepted' : 'Resolved');
      await loadSuggestions();
      return;
    }
    // Non-OK: give an honest, specific reason instead of a dead-end "Could not…".
    const err = await res.json().catch(() => ({}));
    if (res.status === 503 && err.error === 'maintenance') {
      setStatus('error', ()=>tr('errors.maintenance'));
    } else if (res.status === 409 && err.error === 'span_stale') {
      setStatus('error', 'The highlighted phrase changed — suggestion is now stale, not applied.');
      await loadSuggestions();
    } else if (res.status === 409) {
      // Already handled (someone else, or a double-click) — refresh so it drops off.
      setStatus('saved', 'Already resolved');
      await loadSuggestions();
    } else if (res.status === 403) {
      // Only the doc owner can accept/resolve; a guest reviewer cannot.
      setStatus('error', 'Only the document owner can accept or resolve suggestions.');
    } else if (res.status === 404) {
      setStatus('error', 'That suggestion no longer exists.');
      await loadSuggestions();
    } else {
      setStatus('error', `Couldn’t ${verb} this suggestion.`);
    }
  } catch {
    // Network/transport failure (not an HTTP status) — genuinely try-again.
    setStatus('error', `Couldn’t ${verb} — check your connection and try again.`);
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(loadSuggestions, 5000);
}

// --- interactive (sandboxed-iframe) render path ------------------------------
//
// An interactive doc (its own JS builds the page) can't be injected into our page
// DOM — that would run untrusted script at our origin. Instead we run it inside an
// <iframe sandbox="allow-scripts"> (opaque origin): the doc's JS runs but can't
// reach our cookies, APIs, or parent DOM. A trusted in-frame controller
// (frame-controller.js) makes the doc's ORIGINAL-markup text editable, marks
// JS-generated text read-only, and bridges edits back here via postMessage.

let frameControllerSrc = null; // cached controller source (fetched once)

async function getFrameControllerSrc() {
  if (frameControllerSrc != null) return frameControllerSrc;
  frameControllerSrc = await fetch('/frame-controller.js').then((r) => r.text());
  return frameControllerSrc;
}

// Build the srcdoc for the sandboxed frame: the doc's original HTML with our
// controller + its inputs inlined. We inline (not <script src>) so the opaque-
// origin frame is fully self-contained and needs nothing from our origin at runtime.
function buildSrcdoc(rawHtml, controllerSrc, id) {
  // JSON.stringify safely encodes the raw HTML + id as JS string literals for the
  // bootstrap globals the controller reads. </script> in the doc can't break out
  // of OUR injected <script> because it lives in string literals we control; but
  // to be safe against a literal `</script>` in rawHtml closing our tag, we escape
  // the sequence in the JSON we emit.
  const safe = (v) => JSON.stringify(v).replace(/<\/(script)/gi, '<\\/$1');
  const boot =
    `<script>window.__MMW_RAW__=${safe(rawHtml)};window.__MMW_DOC__=${safe(id)};</script>`;
  // Controller runs after the doc so the doc's own load handlers fire first.
  const controller = `<script>${controllerSrc}</script>`;
  // Prepend the bootstrap (globals must exist before the doc's scripts, harmless
  // there) and append the controller at end of body via string concat.
  return boot + `<script>${logicalSource()};const annotationAffordances=${annotationAffordances.toString()};const elementReview=${elementReview.toString()};const singleBlockRange=${singleBlockRange.toString()};</script>` + controller + String(rawHtml);
}

// Handle a message from the sandboxed frame. The frame runs untrusted JS next to
// our controller, so validate: it must come from OUR frame, be an object, and any
// edit must target an anchor the controller reported (no anchor-injection into a
// block we never surfaced).
function onFrameMessage(e) {
  if (!frame || e.source !== frame.contentWindow) return;
  const m = e.data;
  if (!m || typeof m !== 'object') return;
  if (m.type === 'targetCleared') { document.dispatchEvent(new Event('review-target-clear')); return; }
  if (m.type === 'reviewThread' && Array.isArray(m.ids)) document.dispatchEvent(new CustomEvent('review-frame-thread',{detail:m.ids}));
  if (m.type === 'commentLocated' && validRect(m.rect)) {
    document.dispatchEvent(new CustomEvent('preview-reveal', { detail: { frame, rect: m.rect, anchor: m.anchor } }));
    return;
  }
  if (m.type === 'ready') {
    // The producer legitimately resends ready after DOM rescans (scan(false)).
    // Validate each complete snapshot; never turn that lifecycle into one-shot init.
    const ready = parseFrameReady(m);
    if (!ready) return;
    frame.contentWindow.postMessage({type:'locale',locale:locale.language},'*');
    frameAnchors = ready.anchors;
    frameOrigText = ready.origText;
    // Push any existing overlay into the frame so saved edits show on load.
    if (currentOverlay) frame.contentWindow.postMessage({ type: 'applyOverlay', overlay: currentOverlay }, '*');
    frame.contentWindow.postMessage({ type: 'setMode', mode }, '*');
    frame.style.pointerEvents = '';
    if (frameReadyResolve) { frameReadyResolve(true); frameReadyResolve = null; }
    setStatus('saved', ()=>tr('notice.ready'));
    return;
  }
  if (m.type === 'edit') {
    if (mode !== 'edit' || !canEdit) return;
    if (typeof m.anchor !== 'string' || !frameAnchors.has(m.anchor)) return; // reject unknown anchor
    if (typeof m.text !== 'string' || m.text.length > 1000000) return;
    frameEdit(m.anchor, m.text);
    return;
  }
  if (m.type === 'navBlocked') {
    // The doc tried to navigate the frame to a companion file that isn't part of
    // this upload (or a dead href="#"). We blocked it so the frame can't load the
    // app inside itself. Tell the reviewer plainly instead of showing nothing.
    const href = typeof m.href === 'string' ? m.href : '';
    const isDead = href === '' || href === '#';
    flashNote(()=>isDead
      ? tr('notice.deadLink')
      : tr('notice.outsideUpload'));
    return;
  }
  if (m.type === 'suggestTarget') {
    // The reviewer clicked an element in the frame while in Suggesting mode. The
    // frame runs untrusted JS, so shape-validate before opening a popup (bounded
    // anchor + finite/bounded rect); a malformed message is silently ignored.
    if (mode !== 'suggest') return;
    const t = parseSuggestTarget(m);
    if (!t) return;
    if (document.body.hasAttribute('data-review-v3')) document.dispatchEvent(new CustomEvent('review-frame-comment', { detail: t }));
    else openFrameCommentPopup(t);
    return;
  }
  if (m.type === 'commentMissing') {
    // The frame couldn't re-find an element for a comment anchor (best-effort
    // anchoring — a JS-drawn element that changed on reload). Mark its card so the
    // reviewer knows the comment can't be pinpointed on the page anymore.
    if (typeof m.anchor !== 'string') return;
    markCommentMissing(m.anchor);
    return;
  }
  if (m.type === 'snapshot') {
    // Response to a serialize request. The string is UNTRUSTED (frame ran the doc's
    // JS); the resolver hands it to /api/snapshot for server-side sanitizing.
    if (typeof m.html === 'string' && snapshotResolve) { snapshotResolve(m.html); }
    return;
  }
}

// Anchors the frame told us it couldn't locate on the page (goto misses). Cards
// for these show a "couldn't locate on page" marker.
const missingCommentAnchors = new Set();
function markCommentMissing(anchor) {
  if (document.body.hasAttribute('data-review-v3')) document.dispatchEvent(new CustomEvent('review-frame-missing', {detail: {anchor}}));
  missingCommentAnchors.add(anchor);
  renderSuggestions();
}

// Ask the frame to serialize its live DOM; resolves with the (still untrusted) HTML.
let snapshotResolve = null;
function requestFrameSnapshot() {
  return new Promise((resolve, reject) => {
    if (!frame || !frame.contentWindow) return reject(new Error('no frame'));
    let done = false;
    snapshotResolve = (html) => { if (!done) { done = true; snapshotResolve = null; resolve(html); } };
    frame.contentWindow.postMessage({ type: 'serialize' }, '*');
    setTimeout(() => { if (!done) { done = true; snapshotResolve = null; reject(new Error('timeout')); } }, 8000);
  });
}

let currentOverlay = null; // last overlay fetched, so a late 'ready' can apply it

// Debounced save of a frame edit (mirrors scheduleSave, but text already in hand).
function frameEdit(anchor, text) {
  pending.set(anchor, text);
  setStatus('dirty', ()=>tr('notice.editing'));
  if (saveTimers.has(anchor)) clearTimeout(saveTimers.get(anchor));
  saveTimers.set(anchor, setTimeout(() => saveBlock(anchor), 800));
}

// Render an interactive doc into a sandboxed iframe. Returns true on success.
let frameReadyResolve = null;
async function bootInteractive(data) {
  interactive = true;
  currentOverlay = data.overlay || {};
  // Fetch the original bytes + controller in parallel.
  let raw, controllerSrc;
  try {
    [raw, controllerSrc] = await Promise.all([
      fetch(`/api/raw/${encodeURIComponent(docId)}`).then((r) => { if (!r.ok) throw new Error(); return r.json(); }).then((j) => {const html=j.renderHtml||j.rawHtml;return j.resourceBase ? (()=>{const base=`<base href="${new URL(j.resourceBase,location.origin).href}">`;return /<head(?:\s|>)/i.test(html)?html.replace(/<head([^>]*)>/i,`<head$1>${base}`):base+html;})() : html}),
      getFrameControllerSrc(),
    ]);
  } catch {
    emptyDocument('notice.failedInteractive');
    setStatus('error', ()=>tr('notice.loadFailed'));
    return false;
  }

  root.innerHTML = '';
  const f = document.createElement('iframe');
  // allow-scripts ONLY. NEVER add allow-same-origin (that would let the frame drop
  // its sandbox and reach our cookies/APIs). No popups/forms/downloads/top-nav.
  f.setAttribute('sandbox', 'allow-scripts');
  bind(f,'frame.sandboxFrame',{},'title');
  f.style.cssText = 'width:100%;height:calc(100vh - var(--hs-bar-h));border:0;display:block;background:#fff;';
  const v3 = document.body.hasAttribute('data-review-v3');
  let readyTimer;
  const ready = v3 ? new Promise(resolve => {
    frameReadyResolve = resolve;
    readyTimer = setTimeout(() => { frameReadyResolve = null; resolve(false); }, 8000);
  }) : null;
  if (v3) f.style.pointerEvents = 'none';
  f.srcdoc = buildSrcdoc(raw, (await frameLocaleSource())+controllerSrc, docId);
  root.appendChild(f);
  frame = f;

  window.addEventListener('message', onFrameMessage);
  // Standing capability/security guidance lives in README, not document chrome.
  warn('');
  setStatus('', ()=>tr('notice.rendering'));
  if (ready) {
    const ok = await ready;
    clearTimeout(readyTimer);
    if (!ok) { setStatus('error', ()=>tr('notice.initializationTimeout')); return false; }
  }
  return true;
}

// (Re)render + anchor + apply a given overlay. Used on first load and after restore.
async function boot(overlayOverride) {
  let data;
  if (!overlayOverride) {
    const res = await fetch(`/api/doc/${encodeURIComponent(docId)}`);
    if (res.status === 404) { emptyDocument('notice.missingDoc',{id:docId}); setStatus('error', ()=>tr('notice.notFound')); return false; }
    if (!res.ok) { emptyDocument('notice.failedDoc'); setStatus('error', ()=>tr('notice.loadFailed')); return false; }
    data = await res.json();
  } else {
    // Need base html; fetch fresh but use the provided overlay.
    const res = await fetch(`/api/doc/${encodeURIComponent(docId)}`);
    data = await res.json();
    data.overlay = overlayOverride;
  }
  // Capture link-access state from the doc payload (drives which modes are offered
  // and whether the owner sees the access picker). Missing fields (older server)
  // fall back to the permissive default so behavior is unchanged.
  access = typeof data.access === 'string' ? data.access : 'suggest';
  isDocOwner = data.isDocOwner === true;
  canEdit = data.canEdit !== false;
  canSuggest = data.canSuggest !== false;
  // Interactive (JS) doc -> sandboxed-iframe path (skips the inline pipeline).
  retainedOriginal = data.hasRaw === true;
  interactive = isInteractive(data);
  if (interactive) return bootInteractive(data);
  renderBaseHtml(data.renderHtml||data.baseHtml, data.resourceBase);
  // Apply block-grouping from per-doc config BEFORE anchoring, so grouped
  // containers are anchored as one unit. (Config lives in docs/<id>.config.json
  // so HTML formatters can't strip the marker.)
  applyGroupConfig(data.config);
  // Handle assets BEFORE anchoring: swap unresolved <img> for placeholders (so
  // they're never treated as editable text) and force-reveal JS-hidden content.
  // First, heal relative <img> to the copies we host under /docs/assets/ (uploaded
  // alongside the doc), so an image that IS on the server actually loads instead
  // of showing a placeholder. Only what's still missing after this is flagged.
  try {
    const avail = (await fetch('/api/assets').then((r) => r.json())).assets || [];
    healImageAssets(root, avail);
  } catch { /* non-fatal: fall through to placeholders for anything unresolved */ }
  const assetReport = resolveAssets(root, document);
  forceRevealContent(document);
  anchorMap = await assignAnchors(root);
  // Non-text elements (images, charts, dividers) get comment anchors so a
  // reviewer can comment on anything, not only editable text.
  commentMap = await assignCommentAnchors(root);
  // Isolated enhancement for the existing canonical Metal Arm plan only.
  let metalPlanWarning = '';
  if (docId === 'metal-arm-payload-plan-v2') {
    try {
      const { prepareMetalPlan } = await import('./metal-arm-plan.js');
      await prepareMetalPlan({docId, root, anchorMap, baseHtml: data.baseHtml});
    } catch (error) { metalPlanWarning = String(error.message || error); }
  }
  // Capture original template text per anchor BEFORE applying edits, so version
  // diffs can show "original words -> edit" for the very first change to a block.
  baseText = new Map();
  for (const [anchor, el] of anchorMap) baseText.set(anchor, isGroup(el) ? readGroupText(el) : logicalText(el));
  // Keep the last-saved overlay for the static path too (bootInteractive sets its
  // own). revertBlockToSaved uses it to roll a refused edit back to the stored
  // value rather than the original template text.
  currentOverlay = data.overlay || {};
  const stale = applyOverlay(data.overlay);
  setEditable(editMode);
  // Combine asset + stale + unreachable-text warnings into one banner line.
  const warnings = [];
  if (metalPlanWarning) warnings.push(metalPlanWarning);
  if (assetReport.count > 0) warnings.push(()=>summarizeMissing(assetReport.missing));
  if (stale > 0) warnings.push(()=>tr('notice.staleEdits',{count:stale}));
  const unreachable = findUnreachableText(root);
  if (unreachable.length > 0) warnings.push(()=>summarizeUnreachable(unreachable));
  warn(()=>warnings.map(fn=>typeof fn==='function'?fn():fn).join('  •  '));
  // (Block count is asserted in tests, but not shown in the UI — it's noise for
  // the reviewer. See test/anchoring.test.mjs.)
  setStatus('saved', ()=>tr('notice.ready'));
  return true;
}

// Export the reviewed HTML: fetch the base + current overlay, apply the edits to
// a detached copy (same anchoring/grouping as the viewer), strip our internal
// data-hs-* attributes, and hand back a clean standalone file. This is the
// round-trip out — the reviewed document becomes a local file again (drop it in
// your repo, re-upload, whatever). Edits are applied; suggestions/comments are
// review-time metadata and are intentionally NOT baked into the exported file.
// Trigger a browser download of an HTML string.
async function downloadRetainedOriginal() {
  try {
    const res = await fetch(`/api/raw/${encodeURIComponent(docId)}`);
    if (!res.ok) throw Error('original unavailable');
    saveHtmlFile((await res.json()).rawHtml, 'original');
  } catch { setStatus('error', ()=>tr('notice.downloadFailed')); }
}

function saveHtmlFile(out, suffix) {
  const blob = new Blob([out], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `${docId}.${suffix}.html`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

// Edited snapshot of an interactive doc: freeze the LIVE (post-JS) page with the
// reviewer's edits. The server removes obvious scripts/handlers, not all possible
// active HTML. Like the original export, this file must be treated as untrusted;
// neither download inherits the viewer's iframe sandbox.
async function downloadSnapshot() {
  setStatus('', ()=>tr('notice.snapshotPreparing'));
  try {
    const liveHtml = await requestFrameSnapshot();      // untrusted (frame ran doc JS)
    const res = await fetch(`/api/snapshot/${encodeURIComponent(docId)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ html: liveHtml }),
    });
    if (await maintenanceResponse(res)) { setStatus('error', ()=>tr('errors.maintenance')); return; }
    if (!res.ok) throw new Error('snapshot failed');
    const { html } = await res.json();
    saveHtmlFile(html, 'snapshot');
    setStatus('saved', ()=>tr('notice.ready'));
  } catch {
    setStatus('error', ()=>tr('notice.snapshotFailed'));
  }
}

// Interactive-doc dispatcher: two choices, since for a self-unpacking bundle you
// can't have both an interactive file AND baked-in edits at once.
async function downloadHtml() {
  const data0 = await fetch(`/api/doc/${encodeURIComponent(docId)}`).then((r) => r.ok ? r.json() : null).catch(() => null);
  if (data0 && isInteractive(data0)) { openDownloadMenu(); return; }
  return downloadOriginal();
}

// Download the ORIGINAL file with edits applied — and still fully interactive.
// For interactive (self-unpacking) docs, the visible text is regenerated from
// gzip+base64 payload blobs on every open, so we source-patch those blobs: for each
// edit we swap the ORIGINAL rendered text (captured by the frame at load) for the
// new text inside the payload. The result runs exactly like the original and shows
// the edits. Static docs use the DOMParser rebuild path below.
async function downloadOriginal() {
  setStatus('', ()=>tr('notice.downloadPreparing'));
  let data;
  try {
    const res = await fetch(`/api/doc/${encodeURIComponent(docId)}`);
    if (!res.ok) throw new Error('fetch failed');
    data = await res.json();
  } catch {
    setStatus('error', ()=>tr('notice.downloadFailed'));
    return;
  }

  // Interactive doc: source-patch the compressed payload so the edit survives the
  // doc's own JS re-render. Build {from,to} from the frame's original text + overlay.
  if (isInteractive(data)) {
    const edits = [];
    for (const [anchor, entry] of Object.entries(data.overlay || {})) {
      const from = frameOrigText[anchor];
      if (typeof from !== 'string' || !from || !entry) continue;
      const to = decodeEntities(entry.text);
      if (to !== from) edits.push({ from, to });
    }
    try {
      const res = await fetch(`/api/patch-download/${encodeURIComponent(docId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ edits }),
      });
      if (await maintenanceResponse(res)) { setStatus('error', ()=>tr('errors.maintenance')); return; }
      if (!res.ok) throw new Error('patch failed');
      const out = await res.json();
      saveHtmlFile(out.html, 'reviewed');
      // Honest status: some edits may not have matched a payload string (e.g. text
      // the doc assembles from fragments). Those aren't in the interactive file.
      const missed = Array.isArray(out.unmatched) ? out.unmatched.length : 0;
      setStatus('saved', missed ? tr('notice.missedEdits',{count:missed}) : tr('notice.ready'));
    } catch {
      setStatus('error', ()=>tr('notice.downloadFailed'));
    }
    return;
  }

  // Static doc: parse the base HTML (full doc, so <head>/styles are preserved) and
  // apply overlay edits by anchor on a detached copy. (Interactive docs returned
  // above via source-patch.)
  const doc = new DOMParser().parseFromString(data.baseHtml, 'text/html');
  const body = doc.body;

  // Mirror load-time grouping so grouped passages get the same single anchor.
  for (const sel of (data.config?.groups || [])) {
    let matches; try { matches = body.querySelectorAll(sel); } catch { matches = []; }
    for (const el of matches) el.setAttribute(GROUP_ATTR, '');
  }
  const map = await assignAnchors(body);

  // Apply overlay text onto matching anchors (same rules as applyOverlay).
  for (const [anchor, entry] of Object.entries(data.overlay || {})) {
    const el = map.get(anchor);
    if (!el || !entry) continue;                 // stale edits are skipped, not misplaced
    const text = decodeEntities(entry.text);
    if (el.hasAttribute(GROUP_ATTR)) writeGroupText(el, text);
    else if(entry.patches){if(entry.patchBaseText!==undefined)el.textContent=entry.patchBaseText;if(!applyDOMPatches(el,entry.patches))continue}
    else el.textContent = text;
  }

  // Strip every internal attribute we added so the file is clean.
  for (const el of body.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      if (attr.name.startsWith('data-hs-')) el.removeAttribute(attr.name);
    }
  }

  // Bundle exports are HTML entries, not standalone packages. Keep the author's
  // src/srcset so they resolve within the original bundle layout. Only legacy
  // uploads use the flat shared asset store for portable images.
  if (!data.resourceBase) {
    // Preserve raw bytes (including animated GIFs); never fetch remote URLs.
    const assets = await fetch('/api/assets').then(r => r.json()).catch(() => ({ assets: [] }));
    for (const img of body.querySelectorAll('img[src]')) {
      const src = img.getAttribute('src');
      if (!src || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)) continue;
      const name = src.split(/[?#]/)[0].split('/').pop();
      if (!assets.assets?.includes(name)) continue;
      const response = await fetch('/docs/assets/' + encodeURIComponent(name));
      if (!response.ok) continue;
      const blob = await response.blob();
      img.src = await new Promise((resolve, reject) => {
        const reader = new FileReader(); reader.onload = () => resolve(reader.result);
        reader.onerror = reject; reader.readAsDataURL(blob);
      });
      // A responsive alternate could otherwise override the portable image.
      img.removeAttribute('srcset');
    }
  }
  const out = '<!doctype html>\n' + doc.documentElement.outerHTML;
  saveHtmlFile(out, 'reviewed');
  setStatus('saved', ()=>tr('notice.ready'));
}

// Two-choice download menu for interactive docs. A self-unpacking bundle can't be
// both interactive AND carry baked-in edits (its JS regenerates text on open), so
// the reviewer picks per download.
let dlMenuEl = null;
function closeDownloadMenu() { if (dlMenuEl) { dlMenuEl.remove(); dlMenuEl = null; } }
function openDownloadMenu() {
  closeDownloadMenu();
  const btn = $('#hs-download-btn');
  const menu = document.createElement('div');
  menu.id = 'hs-dl-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML =
    '<button data-dl="original" role="menuitem">'
    + '<b>Interactive + edits</b><span>The fully working file with your text edits patched into it. Best of both — opens and behaves like the original, showing your changes.</span></button>'
    + '<button data-dl="snapshot" role="menuitem">'
    + '<b>Edited snapshot (static)</b><span>A frozen page with every edit baked in. No JavaScript — not interactive, but guaranteed to match exactly what you see.</span></button>';
  const r = btn.getBoundingClientRect();
  menu.style.cssText =
    'position:fixed;top:' + Math.round(r.bottom + 4) + 'px;right:' + Math.round(window.innerWidth - r.right)
    + 'px;z-index:1000;background:#fff;border:1px solid #ccc;border-radius:8px;'
    + 'box-shadow:0 4px 16px rgba(0,0,0,0.18);width:300px;overflow:hidden;';
  for (const b of menu.querySelectorAll('button')) {
    b.style.cssText = 'display:block;width:100%;text-align:left;border:0;border-bottom:1px solid #eee;'
      + 'background:#fff;padding:10px 12px;cursor:pointer;font:inherit;';
    b.querySelector('b').style.cssText = 'display:block;font-size:13px;color:#111;';
    b.querySelector('span').style.cssText = 'display:block;font-size:11.5px;color:#666;margin-top:2px;line-height:1.35;';
    b.addEventListener('mouseenter', () => { b.style.background = '#f5f5f5'; });
    b.addEventListener('mouseleave', () => { b.style.background = '#fff'; });
  }
  menu.addEventListener('click', (e) => {
    const choice = e.target.closest('button')?.getAttribute('data-dl');
    if (!choice) return;
    closeDownloadMenu();
    if (choice === 'original') downloadOriginal();
    else if (choice === 'snapshot') downloadSnapshot();
  });
  document.body.appendChild(menu);
  dlMenuEl = menu;
}

async function main() {
  docId = getDocId();
  if (!docId) { root.innerHTML = '<div id="hs-empty">No document. Use <code>?doc=&lt;id&gt;</code>.</div>'; setStatus('error', 'No doc'); return; }
  $('#hs-docname').textContent = docId;
  setStatus('', ()=>tr('notice.loading'));

  // Who are we? Owner (doc author) vs. reviewer (anyone with the link). Drives the
  // display name stamped on suggestions so the owner can see WHO proposed a change.
  try {
    const who = await fetch('/api/whoami').then((r) => r.json());
    isOwner = !!who.isOwner;
  } catch { isOwner = false; }
  myName = reviewerName(isOwner);

  const ok = await boot();
  if (!ok) return;
  wireEditing();

  // Paint the toolbar icons (vendored inline SVG; see icons.js).
  $('#hs-suggest-ic').innerHTML = icon('message', { size: 15 });
  $('#hs-history-ic').innerHTML = icon('clock', { size: 15 });
  $('#hs-download-ic').innerHTML = icon('download', { size: 15 });
  $('#hs-share-ic').innerHTML = icon('link', { size: 15 });

  // Mode dropdown (Editing / Suggesting / Using). A single compact trigger opens a
  // menu; picking a row sets `mode` and calls applyMode(). All three rows are always
  // present so the control never "loses" a button — but a row the caller can't use
  // is DISABLED with a reason, not hidden (hiding is what made the bar feel broken).
  // The selectability + default decision lives in mode-policy.js (pure + tested).
  const MODE_UI = {
    edit:    { label: 'Editing',    icon: 'pencil'  },
    suggest: { label: 'Suggesting', icon: 'message' },
    use:     { label: 'Using',      icon: 'cursor'  },
  };
  const caps = { canEdit, canSuggest, interactive };
  const policy = modePolicy(caps);
  const modeOpts = Array.from(document.querySelectorAll('.hs-mode-opt'));
  const modeTrigger = $('#hs-mode-trigger');
  const modeMenu = $('#hs-mode-menu');
  const modeAllowed = (m) => canUseMode(m, caps);
  // Mark each row enabled/disabled up front (link access & doc type don't change
  // mid-session), keeping the default sub-line but swapping in the reason when off.
  for (const p of policy.modes) {
    const btn = modeOpts.find((b) => b.dataset.mode === p.mode);
    if (!btn) continue;
    if (!p.enabled) {
      btn.setAttribute('aria-disabled', 'true');
      const sub = btn.querySelector('.hs-mode-sub');
      if (sub) sub.textContent = p.reason;
    }
  }
  function paintTrigger(m) {
    const ui = MODE_UI[m] || MODE_UI.edit;
    const icEl = $('#hs-mode-cur-ic'), lblEl = $('#hs-mode-cur-lbl');
    if (icEl) icEl.innerHTML = icon(ui.icon, { size: 14 });
    if (lblEl) lblEl.textContent = ui.label;
  }
  function openModeMenu() { if (modeMenu) { modeMenu.hidden = false; modeTrigger?.setAttribute('aria-expanded', 'true'); } }
  function closeModeMenu() { if (modeMenu) { modeMenu.hidden = true; modeTrigger?.setAttribute('aria-expanded', 'false'); } }
  function selectMode(next) {
    // Guard: never enter a mode the caller can't use (defence in depth — the row is
    // also disabled). Fall back to the current mode so nothing silently breaks.
    if (!modeAllowed(next)) { closeModeMenu(); return; }
    mode = next;
    for (const btn of modeOpts) btn.setAttribute('aria-checked', String(btn.dataset.mode === next));
    paintTrigger(next);
    applyMode();
    // The suggestions panel opens with Suggesting mode and closes when you leave it
    // (the standalone Suggestions button can still reopen it in any mode). On phone
    // widths the panel is a full overlay, so opening it the moment you pick
    // Suggesting would hide the article you just wanted to comment on — keep it
    // closed there and let the Suggestions button open it on demand.
    const phoneLayout = window.matchMedia('(max-width: 700px)').matches;
    document.body.classList.toggle('hs-show-suggest', mode === 'suggest' && !phoneLayout);
    if (mode === 'suggest') loadSuggestions();
  }
  modeTrigger?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (modeMenu?.hidden) openModeMenu(); else closeModeMenu();
  });
  for (const btn of modeOpts) {
    btn.addEventListener('click', () => {
      if (btn.getAttribute('aria-disabled') === 'true') return; // disabled row: no-op
      selectMode(btn.dataset.mode);
      closeModeMenu();
    });
  }
  // Dismiss the menu on outside click / Escape.
  document.addEventListener('click', (e) => { if (!e.target.closest('#hs-mode')) closeModeMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModeMenu(); });
  // Default to the most capable mode the caller is allowed (edit → suggest → use;
  // see mode-policy.js). A caller with none of those (a view-only static link) gets
  // 'view': a locked "Viewing" trigger — applyMode() renders read-only, and the menu
  // holds nothing selectable, so we disable the trigger rather than fake a selection.
  if (policy.default === 'view') {
    mode = 'view';
    applyMode(); // read-only: no contenteditable, no suggest affordances
    if (modeTrigger) modeTrigger.disabled = true;
    const lbl = $('#hs-mode-cur-lbl'); if (lbl) lbl.textContent = 'Viewing';
    const ic = $('#hs-mode-cur-ic'); if (ic) ic.innerHTML = icon('document', { size: 14 });
  } else {
    selectMode(policy.default);
  }

  // Share opens a popover (Google-Docs style) holding the copyable link and, for
  // the owner, the "Anyone with the link can…" access control.
  wireShare();

  $('#hs-history-btn').addEventListener('click', () => {
    document.body.classList.toggle('hs-show-history');
    if (document.body.classList.contains('hs-show-history')) loadVersions();
  });
  $('#hs-suggest-btn').addEventListener('click', () => {
    document.body.classList.toggle('hs-show-suggest');
    if (document.body.classList.contains('hs-show-suggest')) loadSuggestions();
  });
  $('#hs-download-btn').addEventListener('click', downloadHtml);

  // Identity chip: shows who your suggestions will be attributed to. Owners see a
  // fixed "Owner"; reviewers see their auto-assigned "Anonymous <Animal>" and can
  // rename themselves (Google-Docs style). Rename persists locally, not server-side.
  paintIdentityChip();
  $('#hs-whoami')?.addEventListener('click', () => {
    if (isOwner) return; // owner identity isn't editable
    const next = prompt('Your name on suggestions (leave blank for the auto name):', myName);
    if (next === null) return; // cancelled
    myName = setReviewerName(next);
    paintIdentityChip();
  });

  // Dismiss the suggest popup / span bar / download menu on outside click / Escape.
  document.addEventListener('click', (e) => {
    if (dlMenuEl && !dlMenuEl.contains(e.target) && !e.target.closest('#hs-download-btn')) closeDownloadMenu();
    if (popupEl && !popupEl.contains(e.target) && !e.target.closest('[data-hs-anchor]')) closeSuggestPopup();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeSuggestPopup(); closeSpanBar(); closeDownloadMenu(); } });

  // Load suggestions once + poll (so accepted/new suggestions appear "live enough").
  await loadSuggestions();
  startPolling();
}

if (!document.body.hasAttribute('data-review-v3')) main();
export const reviewBridge = {
 async init(id) { docId=id; mode='view'; return boot(); },
 async reload() { return boot(); },
 get state() { return {docId,anchorMap,commentMap,baseText,currentOverlay,canEdit,canSuggest,isDocOwner,interactive,retainedOriginal,frame}; },
 readText: (el) => isGroup(el) ? readGroupText(el) : logicalText(el),
 setMode(next) { mode=next; applyMode(); },
 cloneForStaticPreview,
 exportOriginal: downloadRetainedOriginal,
 exportHtml: downloadOriginal,
 exportSnapshot: downloadSnapshot,
};
