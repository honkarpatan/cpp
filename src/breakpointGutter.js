/**
 * CM6 gutter breakpoints for C/C++ (same pattern as Python debugger).
 * Click line-number gutter to toggle. Store lives in debuggerPanel.
 */
import { getBreakpointsSet, toggleBreakpointAtLine, isCppFile } from './debuggerPanel.js';

const BP_CLASS = 'cpp-dbg-bp-on';

let attached = false;
let observer = null;
let repaintTimer = null;

function getEditor() {
  try {
    return editorManager?.editor || null;
  } catch (_) {
    return null;
  }
}

function activeFileKey() {
  const f = editorManager?.activeFile;
  return f?.uri || f?.filename || null;
}

function lineFromEvent(ev) {
  const editor = getEditor();
  const target = ev.target;
  if (editor && typeof editor.posAtCoords === 'function') {
    const pos = editor.posAtCoords({ x: ev.clientX, y: ev.clientY });
    if (pos != null && editor.state?.doc) {
      try {
        return editor.state.doc.lineAt(pos).number;
      } catch (_) {}
    }
  }
  const lineEl = target?.closest?.('.cm-gutterElement') || target;
  const n = parseInt(lineEl?.textContent, 10);
  if (!Number.isNaN(n) && n > 0) return n;
  return null;
}

function isGutterTarget(target) {
  if (!target) return false;
  return !!(
    target.classList?.contains('cm-gutterElement') ||
    target.classList?.contains('cm-lineNumbers') ||
    target.classList?.contains('cm-gutter') ||
    target.closest?.('.cm-gutters, .cm-lineNumbers, .cm-gutter')
  );
}

function paintAll() {
  const key = activeFileKey();
  const lines = key ? getBreakpointsSet(key) : new Set();
  const els = document.querySelectorAll('.cm-lineNumbers .cm-gutterElement');
  els.forEach((el) => {
    const n = parseInt(el.textContent, 10);
    if (Number.isNaN(n)) return;
    if (lines.has(n)) {
      el.classList.add(BP_CLASS);
      el.title = 'Breakpoint line ' + n;
    } else {
      el.classList.remove(BP_CLASS);
      if (el.title?.startsWith('Breakpoint')) el.title = '';
    }
  });
}

function scheduleRepaint(ms = 40) {
  if (repaintTimer) clearTimeout(repaintTimer);
  repaintTimer = setTimeout(() => {
    repaintTimer = null;
    paintAll();
  }, ms);
}

function onGutterClick(ev) {
  if (!isCppFile(editorManager?.activeFile)) return;
  if (!isGutterTarget(ev.target)) return;
  const line = lineFromEvent(ev);
  if (line == null) return;
  ev.preventDefault();
  ev.stopPropagation();
  toggleBreakpointAtLine(line);
  paintAll();
  scheduleRepaint(60);
  scheduleRepaint(160);
}

export function registerBreakpointGutter() {
  if (attached) return;
  attached = true;
  document.addEventListener('click', onGutterClick, true);
  try {
    editorManager?.on?.('switch-file', () => scheduleRepaint(30));
  } catch (_) {}
  try {
    const gutters = document.querySelector('.cm-gutters') || document.body;
    observer = new MutationObserver(() => scheduleRepaint(30));
    observer.observe(document.body, { childList: true, subtree: true });
  } catch (_) {}
  scheduleRepaint(100);
}

export function unregisterBreakpointGutter() {
  if (!attached) return;
  attached = false;
  document.removeEventListener('click', onGutterClick, true);
  try { observer?.disconnect(); } catch (_) {}
  observer = null;
}

export function refreshBreakpointMarkers() {
  paintAll();
}
