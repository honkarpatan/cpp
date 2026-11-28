// src/debuggerPanel.js
// Integrated Multi-Backend Debugger UI (pydbg-style Side Panel + Bottom Bar/Drawer + Line & Variable Highlighting)
// Supports LLDB-DAP / LLDB CLI / GDB MI2 on both Acode Android (Executor + Terminal PTY) and Web Host.

import { getSettings, onSettingsChange } from './settings.js';
import { DEBUGGER_FEATURE_ENABLED } from './settingsDefaults.js';
import { prepareProject } from './virtualWorkspace.js';
import { getEffectiveStandard, getEffectiveFlags, getCompilerInfo } from './buildPresets.js';
import {
  startExecutorDebugSession,
  runExecutorDebugCommand,
  isExecutorDebugSession,
} from './executorDebugger.js';
import {
  DBG_BUG_SVG,
  DBG_PLAY_SVG,
  DBG_CONTINUE_SVG,
  DBG_STEP_OVER_SVG,
  DBG_STEP_INTO_SVG,
  DBG_STEP_OUT_SVG,
  DBG_RESTART_SVG,
  DBG_STOP_SVG,
  DBG_BP_SVG,
  DBG_CLOSE_SVG,
  DBG_EXPAND_SVG,
  DBG_COLLAPSE_SVG,
  DBG_PLUS_SVG,
  DBG_TRASH_SVG,
  DBG_SIDEBAR_SVG,
  registerDebuggerAcodeIcon,
} from './debuggerIcons.js';

const toast = acode.require('toast');

// Shared debugger state across Side Panel & Bottom Panel
const breakpointsByFile = new Map(); // fileKey -> Set<number>
const watchExpressions = []; // string[]
const watchValues = new Map(); // expr -> { value, changed }
let prevLocalsMap = new Map(); // name -> string (previous step value)
let changedVarsSet = new Set(); // variable names that changed on current step

let activeSessionId = null;
let lastState = null;
let statusMode = 'idle'; // 'idle' | 'running' | 'paused' | 'error' | 'exited'
let statusText = 'Idle (LLDB-first · -g -gdwarf-4 -O0)';
let consoleLogText = '';
let showInstallHint = false;
let isBusy = false;

// Editor highlight state
let activeLineMarker = null;
let aceVarMarkers = [];
let cmDebugCompartment = null;
let cmInlineVarsCompartment = null;

// Bottom panel refs
let drawerEl = null;
let isBottomOpen = false;
let isBottomExpanded = true;
let activeBottomTab = 'vars'; // 'vars' | 'stack' | 'bps' | 'watch' | 'log'
const bottomRefs = {};

// Side panel (sidebarApps) refs
let sidebarContainer = null;
const sideRefs = {};
const sideCollapsed = { vars: false, watch: false, stack: false, bps: false, log: false };

// Floating debugger tool refs (Python pydbg-style, visible only on C/C++ files)
let floatEl = null;
const floatRefs = {};

let dbgSideButton = null;

function h(tagName, props = {}, ...children) {
  const el = document.createElement(tagName);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

function svgBtn(svgMarkup, title, className, onclick) {
  return h('button', {
    type: 'button',
    class: `cpp-dbg-icon-btn ${className || ''}`.trim(),
    title,
    'aria-label': title,
    html: svgMarkup,
    onclick,
  });
}

export function isCppFile(file) {
  if (!file) return false;
  return /\.(c|cc|cpp|cxx|h|hpp|hxx)$/i.test(file.filename || file.name || '');
}

function getActiveFileKey() {
  const f = editorManager?.activeFile;
  return f?.uri || f?.filename || 'untitled.cpp';
}

export function getBreakpointsSet(key) {
  const k = key || getActiveFileKey();
  if (!breakpointsByFile.has(k)) breakpointsByFile.set(k, new Set());
  return breakpointsByFile.get(k);
}

function formatBackendName(b) {
  if (b === 'lldb-dap') return 'LLDB-DAP';
  if (b === 'lldb') return 'LLDB';
  if (b === 'gdb') return 'GDB';
  return b || 'Debugger';
}

function jumpToLine(lineNum) {
  const ln = parseInt(lineNum, 10);
  if (!ln || ln < 1) return;
  const ed = editorManager?.editor;
  if (!ed) return;
  try {
    if (typeof ed.dispatch === 'function' && ed.state?.doc) {
      const clamped = Math.min(Math.max(1, ln), ed.state.doc.lines || 1);
      const lineObj = ed.state.doc.line(clamped);
      ed.dispatch({
        selection: { anchor: lineObj.from },
        scrollIntoView: true,
      });
      return;
    }
    if (typeof ed.gotoLine === 'function') {
      ed.gotoLine(ln, 0, true);
    }
  } catch (_) {}
}

function clearEditorHighlights() {
  const session = editorManager?.activeFile?.session;
  if (activeLineMarker != null && session?.removeMarker) {
    try { session.removeMarker(activeLineMarker); } catch (_) {}
  }
  activeLineMarker = null;

  if (aceVarMarkers.length && session?.removeMarker) {
    for (const id of aceVarMarkers) {
      try { session.removeMarker(id); } catch (_) {}
    }
  }
  aceVarMarkers = [];

  const ed = editorManager?.editor;
  if (typeof ed?.dispatch === 'function') {
    try {
      if (cmDebugCompartment) ed.dispatch({ effects: cmDebugCompartment.reconfigure([]) });
      if (cmInlineVarsCompartment) ed.dispatch({ effects: cmInlineVarsCompartment.reconfigure([]) });
    } catch (_) {}
  }
}

function findLineVarHits(lineText, locals) {
  const hits = [];
  const seen = new Set();
  const stripped = String(lineText || '').replace(/\/\/.*$/, '');
  for (const v of locals || []) {
    if (!v?.name || seen.has(v.name)) continue;
    const re = new RegExp(`\\b${v.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
    let m;
    let firstMatch = null;
    while ((m = re.exec(stripped)) !== null) {
      if (!firstMatch) firstMatch = m;
      hits.push({ v, fromCol: m.index, toCol: m.index + v.name.length, first: firstMatch === m });
    }
    if (firstMatch) seen.add(v.name);
  }
  return hits;
}

function applyEditorHighlights(lineNum, locals = []) {
  clearEditorHighlights();
  if (!lineNum || lineNum < 1) return;
  const ed = editorManager?.editor;
  const session = editorManager?.activeFile?.session;

  // CodeMirror 6 (Acode Android)
  if (typeof ed?.dispatch === 'function' && ed.state?.doc) {
    jumpToLine(lineNum);
    try {
      const cm = acode.require('codemirror');
      const cmView = cm?.view || acode.require('@codemirror/view');
      const cmState = cm?.state || acode.require('@codemirror/state');
      if (cmState?.Compartment && cmState?.StateEffect && cmView?.Decoration && cmView?.EditorView) {
        const doc = ed.state.doc;
        const clamped = Math.min(Math.max(1, lineNum), doc.lines || 1);
        const activeLineObj = doc.line(clamped);

        const activeDeco = cmView.Decoration.line({ class: 'cpp-dbg-active-line' }).range(activeLineObj.from);
        const activeExt = cmView.EditorView.decorations.of(cmView.Decoration.set([activeDeco]));
        if (!cmDebugCompartment) cmDebugCompartment = new cmState.Compartment();
        if (cmDebugCompartment.get(doc ? ed.state : null) === undefined) {
          ed.dispatch({ effects: cmState.StateEffect.appendConfig.of(cmDebugCompartment.of(activeExt)) });
        } else {
          ed.dispatch({ effects: cmDebugCompartment.reconfigure(activeExt) });
        }

        // Inline Variable Badges + Active-Line Variable Token Highlights
        if (Array.isArray(locals) && locals.length && cmView.WidgetType) {
          class DbgVarLineWidget extends cmView.WidgetType {
            constructor(entries) {
              super();
              this.entries = entries;
            }
            eq(other) {
              return (
                other instanceof DbgVarLineWidget &&
                other.entries.length === this.entries.length &&
                other.entries.every((e, i) => e.name === this.entries[i].name && e.value === this.entries[i].value && e.changed === this.entries[i].changed)
              );
            }
            toDOM() {
              const wrap = document.createElement('span');
              wrap.className = 'cpp-dbg-inline-vars';
              wrap.contentEditable = 'false';
              this.entries.forEach((e) => {
                const chip = document.createElement('span');
                chip.className = 'cpp-dbg-inline-var' + (e.changed ? ' is-changed' : '');
                const nm = document.createElement('span');
                nm.className = 'cpp-dbg-inline-var-k';
                nm.textContent = e.name;
                const eq = document.createElement('span');
                eq.textContent = ' = ';
                const vl = document.createElement('span');
                vl.className = 'cpp-dbg-inline-var-v';
                vl.textContent = e.value;
                chip.append(nm, eq, vl);
                wrap.append(chip);
              });
              return wrap;
            }
            ignoreEvent() {
              return true;
            }
          }

          const varRanges = [];
          const startScan = Math.max(1, clamped - 16);
          for (let ln = startScan; ln <= clamped; ln++) {
            const lObj = doc.line(ln);
            const hits = findLineVarHits(lObj.text, locals);
            if (!hits.length) continue;

            // Highlight variable token occurrences on the active paused line
            if (ln === clamped) {
              for (const hit of hits) {
                const isChg = changedVarsSet.has(hit.v.name);
                varRanges.push(
                  cmView.Decoration.mark({
                    class: isChg ? 'cpp-dbg-var-token-changed' : 'cpp-dbg-var-token',
                  }).range(lObj.from + hit.fromCol, lObj.from + hit.toCol)
                );
              }
            }

            // Deduplicate variable names per line for end-of-line value badges
            const uniqueVars = [];
            const seenNames = new Set();
            for (const hit of hits) {
              if (!seenNames.has(hit.v.name)) {
                seenNames.add(hit.v.name);
                uniqueVars.push({
                  name: hit.v.name,
                  value: String(hit.v.value ?? '').slice(0, 36),
                  changed: changedVarsSet.has(hit.v.name),
                });
              }
            }
            if (uniqueVars.length) {
              varRanges.push(
                cmView.Decoration.widget({
                  widget: new DbgVarLineWidget(uniqueVars.slice(0, 5)),
                  side: 1,
                }).range(lObj.to)
              );
            }
          }

          if (varRanges.length) {
            varRanges.sort((a, b) => a.from - b.from || a.startSide - b.startSide);
            const ext = cmView.EditorView.decorations.of(cmView.Decoration.set(varRanges, true));
            if (!cmInlineVarsCompartment) cmInlineVarsCompartment = new cmState.Compartment();
            if (cmInlineVarsCompartment.get(ed.state) === undefined) {
              ed.dispatch({ effects: cmState.StateEffect.appendConfig.of(cmInlineVarsCompartment.of(ext)) });
            } else {
              ed.dispatch({ effects: cmInlineVarsCompartment.reconfigure(ext) });
            }
          }
        }
      }
    } catch (_) {}
    return;
  }

  // Ace Editor (Web Host / Legacy Acode)
  if (ed && session && window.ace?.Range) {
    try {
      const range = new window.ace.Range(lineNum - 1, 0, lineNum - 1, 1);
      activeLineMarker = session.addMarker(range, 'cpp-dbg-active-line', 'fullLine');
      if (Array.isArray(locals) && locals.length) {
        const lineText = session.getLine(lineNum - 1) || '';
        const hits = findLineVarHits(lineText, locals);
        for (const hit of hits) {
          const r = new window.ace.Range(lineNum - 1, hit.fromCol, lineNum - 1, hit.toCol);
          const cls = changedVarsSet.has(hit.v.name) ? 'cpp-dbg-var-token-changed' : 'cpp-dbg-var-token';
          aceVarMarkers.push(session.addMarker(r, cls, 'text'));
        }
      }
      ed.gotoLine(lineNum, 0, true);
    } catch (_) {}
  }
}

function syncAceBreakpoints() {
  const session = editorManager?.activeFile?.session;
  if (!session?.clearBreakpoints || !session?.setBreakpoint) return;
  try {
    session.clearBreakpoints();
    for (const ln of getBreakpointsSet()) {
      session.setBreakpoint(ln - 1, 'ace_breakpoint');
    }
  } catch (_) {}
}

function computeChangedVariables(locals = []) {
  const nextChanged = new Set();
  const nextMap = new Map();
  for (const v of locals || []) {
    if (!v?.name) continue;
    const valStr = String(v.value ?? '');
    nextMap.set(v.name, valStr);
    if (prevLocalsMap.has(v.name) && prevLocalsMap.get(v.name) !== valStr) {
      nextChanged.add(v.name);
    }
  }
  changedVarsSet = nextChanged;
  prevLocalsMap = nextMap;
}

function copyVal(text) {
  try {
    navigator.clipboard?.writeText(String(text));
    toast('Copied value', 1200);
  } catch (_) {}
}

function renderStatusTargets() {
  [bottomRefs, sideRefs, floatRefs].forEach((r) => {
    if (r.statusEl) r.statusEl.textContent = statusText;
    if (r.statusDotEl) {
      r.statusDotEl.className = `cpp-dbg-dot is-${statusMode}`;
    }
    if (r.installBarEl) {
      r.installBarEl.hidden = !showInstallHint;
    }
    if (r.startContinueBtn) {
      const isPaused = Boolean(activeSessionId && !lastState?.exited);
      r.startContinueBtn.innerHTML = isPaused ? DBG_CONTINUE_SVG : DBG_PLAY_SVG;
      r.startContinueBtn.title = isPaused ? 'Continue' : 'Start Debugging';
      r.startContinueBtn.setAttribute('aria-label', isPaused ? 'Continue' : 'Start Debugging');
    }
    const disabledStep = !activeSessionId || Boolean(lastState?.exited) || isBusy;
    ['nextBtn', 'stepBtn', 'finishBtn', 'stopBtn'].forEach((k) => {
      if (r[k]) r[k].disabled = disabledStep;
    });
    if (r.restartBtn) r.restartBtn.disabled = isBusy;
  });
}

function renderBreakpointsInto(el) {
  if (!el) return;
  const bps = Array.from(getBreakpointsSet()).sort((a, b) => a - b);
  el.textContent = '';
  if (!bps.length) {
    el.append(h('div', { class: 'cpp-dbg-muted', text: 'Tap gutter line numbers or Toggle BP' }));
    return;
  }
  bps.forEach((ln) => {
    const fileLabel = editorManager?.activeFile?.filename || 'file';
    el.append(
      h(
        'div',
        { class: 'cpp-dbg-bp-row' },
        h(
          'button',
          {
            type: 'button',
            class: 'cpp-dbg-bp-jump',
            title: 'Jump to line',
            onclick: () => jumpToLine(ln),
          },
          h('span', { class: 'cpp-dbg-bp-dot-svg', html: DBG_BP_SVG }),
          h('span', { text: `${fileLabel}:${ln}` })
        ),
        svgBtn(DBG_CLOSE_SVG, 'Remove breakpoint', 'is-mini', () => toggleBreakpointAtLine(ln))
      )
    );
  });
}

function renderLocalsInto(el) {
  if (!el) return;
  el.textContent = '';
  const locals = lastState?.locals || [];
  if (!locals.length) {
    el.append(
      h('div', {
        class: 'cpp-dbg-muted',
        text: activeSessionId ? 'No local variables in scope' : 'Start debugging to inspect variables',
      })
    );
    return;
  }
  locals.forEach((v) => {
    const changed = changedVarsSet.has(v.name);
    el.append(
      h(
        'div',
        {
          class: `cpp-dbg-var-row${changed ? ' is-changed' : ''}`,
          title: 'Click to copy value',
          onclick: () => copyVal(`${v.name} = ${v.value}`),
        },
        h('span', { class: 'cpp-dbg-var-name', text: v.name }),
        v.type ? h('span', { class: 'cpp-dbg-var-type', text: `: ${v.type}` }) : null,
        h('span', { class: 'cpp-dbg-var-val', text: ` = ${v.value}` }),
        changed ? h('span', { class: 'cpp-dbg-chg-pill', text: 'chg' }) : null
      )
    );
  });
}

function renderWatchInto(el) {
  if (!el) return;
  el.textContent = '';
  if (!watchExpressions.length) {
    el.append(h('div', { class: 'cpp-dbg-muted', text: 'No watch expressions added' }));
    return;
  }
  watchExpressions.forEach((expr, idx) => {
    const entry = watchValues.get(expr);
    const valStr = entry ? entry.value : activeSessionId ? '…' : 'not running';
    el.append(
      h(
        'div',
        { class: `cpp-dbg-var-row${entry?.changed ? ' is-changed' : ''}` },
        h('span', { class: 'cpp-dbg-var-name', text: expr }),
        h('span', { class: 'cpp-dbg-var-val', text: ` = ${valStr}` }),
        svgBtn(DBG_TRASH_SVG, 'Remove watch', 'is-mini', () => {
          watchExpressions.splice(idx, 1);
          watchValues.delete(expr);
          syncAllViews();
        })
      )
    );
  });
}

function renderStackInto(el) {
  if (!el) return;
  el.textContent = '';
  const frames = lastState?.frames || [];
  if (!frames.length) {
    el.append(h('div', { class: 'cpp-dbg-muted', text: 'No active call stack' }));
    return;
  }
  frames.forEach((f, idx) => {
    el.append(
      h(
        'button',
        {
          type: 'button',
          class: `cpp-dbg-row-btn${idx === 0 ? ' is-top-frame' : ''}`,
          onclick: () => jumpToLine(f.line),
        },
        h('span', { class: 'cpp-dbg-frame-idx', text: `#${f.level ?? idx}` }),
        h('span', { class: 'cpp-dbg-frame-fn', text: f.func || '?' }),
        h('span', { class: 'cpp-dbg-frame-loc', text: `${f.file || '?'}:${f.line || '?'}` })
      )
    );
  });
}

function renderConsoleInto(el) {
  if (!el) return;
  el.textContent = consoleLogText || '';
  el.scrollTop = el.scrollHeight;
}

function syncAllViews() {
  renderStatusTargets();
  [bottomRefs, sideRefs].forEach((r) => {
    renderLocalsInto(r.localsEl);
    renderWatchInto(r.watchEl);
    renderStackInto(r.stackEl);
    renderBreakpointsInto(r.bpsEl);
    renderConsoleInto(r.logEl);
  });
  if (bottomRefs.tabs) {
    const lc = lastState?.locals?.length || 0;
    const sc = lastState?.frames?.length || 0;
    const bc = getBreakpointsSet().size;
    const wc = watchExpressions.length;
    if (bottomRefs.tabVarsBtn) bottomRefs.tabVarsBtn.textContent = `Vars${lc ? ` (${lc})` : ''}`;
    if (bottomRefs.tabStackBtn) bottomRefs.tabStackBtn.textContent = `Stack${sc ? ` (${sc})` : ''}`;
    if (bottomRefs.tabBpsBtn) bottomRefs.tabBpsBtn.textContent = `BPs${bc ? ` (${bc})` : ''}`;
    if (bottomRefs.tabWatchBtn) bottomRefs.tabWatchBtn.textContent = `Watch${wc ? ` (${wc})` : ''}`;
  }
}

async function refreshWatchExpressions() {
  if (!activeSessionId || !watchExpressions.length || lastState?.exited) return;
  for (const expr of watchExpressions) {
    try {
      let data;
      if (!window.__ACODE_WEB_HOST__ || isExecutorDebugSession(activeSessionId)) {
        data = await runExecutorDebugCommand({ sessionId: activeSessionId, action: 'eval', expression: expr });
      } else {
        const resp = await fetch('/api/debug/cmd', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: activeSessionId, action: 'eval', expression: expr }),
        });
        data = await resp.json();
      }
      if (data?.ok) {
        const newVal = String(data.value ?? '').trim();
        const prev = watchValues.get(expr)?.value;
        watchValues.set(expr, { value: newVal, changed: prev !== undefined && prev !== newVal });
      }
    } catch (_) {}
  }
}

async function renderDebugState(state) {
  if (!state) return;
  lastState = state;
  const tag = formatBackendName(state.backend);

  if (state.exited) {
    clearEditorHighlights();
    activeSessionId = null;
    prevLocalsMap.clear();
    changedVarsSet.clear();
    statusMode = 'exited';
    statusText = `[${tag}] Process exited`;
  } else if (state.line) {
    computeChangedVariables(state.locals || []);
    applyEditorHighlights(state.line, state.locals || []);
    statusMode = 'paused';
    statusText = `${tag} · ${state.file || ''}:${state.line} (${state.func || 'main'})`;
    await refreshWatchExpressions();
  }

  if (state.output) {
    consoleLogText = String(state.output).slice(-5000);
  }
  syncAllViews();
}

function makeInstallBar(refsObj) {
  const bar = h(
    'div',
    { class: 'cpp-dbg-install-bar', hidden: true },
    h('span', {
      class: 'cpp-dbg-install-text',
      text: 'Alpine: apk add lldb clang · Termux: pkg install lldb lldb-dap',
    }),
    h('button', {
      type: 'button',
      class: 'cpp-dbg-btn',
      text: 'Copy Cmd',
      onclick: async () => {
        try {
          await navigator.clipboard?.writeText('apk add lldb clang');
          toast('Copied: apk add lldb clang', 1800);
        } catch (_) {
          toast('Run in terminal: apk add lldb clang', 2400);
        }
      },
    }),
    h('button', {
      type: 'button',
      class: 'cpp-dbg-btn',
      text: 'Install Deps…',
      onclick: async () => {
        try {
          const { checkDependenciesAction } = await import('./dependencyChecker.js');
          await checkDependenciesAction();
        } catch (e) {
          toast('Deps setup: ' + (e?.message || e), 2000);
        }
      },
    })
  );
  refsObj.installBarEl = bar;
  return bar;
}

function makeEvalRow(onSubmit) {
  const input = h('input', {
    type: 'text',
    class: 'cpp-dbg-eval-input',
    placeholder: 'Evaluate or add watch (e.g. x + y, arr[0])…',
  });
  const out = h('div', { class: 'cpp-dbg-eval-out' });
  const run = () => {
    const expr = input.value.trim();
    if (!expr) return;
    onSubmit(expr, out, input);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      run();
    }
  });
  return {
    row: h(
      'div',
      { class: 'cpp-dbg-eval-wrap' },
      h(
        'div',
        { class: 'cpp-dbg-eval-row' },
        input,
        h('button', { type: 'button', class: 'cpp-dbg-btn', text: 'Eval', onclick: run }),
        h('button', {
          type: 'button',
          class: 'cpp-dbg-btn',
          title: 'Pin to Watch list',
          text: '+Watch',
          onclick: () => {
            const expr = input.value.trim();
            if (!expr) return;
            if (!watchExpressions.includes(expr)) watchExpressions.push(expr);
            input.value = '';
            refreshWatchExpressions().then(() => syncAllViews());
            syncAllViews();
          },
        })
      ),
      out
    ),
    out,
  };
}

async function evaluateExpression(expr, outEl) {
  if (!activeSessionId) {
    toast('Start a debug session first', 1500);
    return;
  }
  try {
    let data;
    if (!window.__ACODE_WEB_HOST__ || isExecutorDebugSession(activeSessionId)) {
      data = await runExecutorDebugCommand({ sessionId: activeSessionId, action: 'eval', expression: expr });
    } else {
      const resp = await fetch('/api/debug/cmd', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: activeSessionId, action: 'eval', expression: expr }),
      });
      data = await resp.json();
    }
    if (data?.ok) {
      const txt = `${expr} = ${data.value}`;
      if (outEl) outEl.textContent = txt;
      if (bottomRefs.evalOutEl && bottomRefs.evalOutEl !== outEl) bottomRefs.evalOutEl.textContent = txt;
      if (sideRefs.evalOutEl && sideRefs.evalOutEl !== outEl) sideRefs.evalOutEl.textContent = txt;
    } else {
      toast(data?.error || 'Eval failed', 1800);
    }
  } catch (e) {
    toast('Eval error: ' + (e?.message || e), 2000);
  }
}

export async function startDebugging() {
  if (!DEBUGGER_FEATURE_ENABLED) return;
  const file = editorManager?.activeFile;
  const editor = editorManager?.editor;
  if (!file || !editor) {
    toast('Open a C/C++ file first', 1800);
    return;
  }

  const isCM6 = typeof editor.dispatch === 'function';
  const code = isCM6 ? editor.state?.doc?.toString() || '' : file.session?.getValue?.() || '';
  const settings = getSettings();
  const backend = bottomRefs.backendSelectEl?.value || sideRefs.backendSelectEl?.value || settings.debugBackend || 'auto';

  isBusy = true;
  statusMode = 'running';
  statusText = `Compiling -g -gdwarf-4 -O0 (${backend})…`;
  consoleLogText = '';
  showInstallHint = false;
  prevLocalsMap.clear();
  changedVarsSet.clear();
  syncAllViews();

  try {
    const project = await prepareProject(file, code, false);
    if (!project) throw new Error('Could not prepare workspace project');
    const { runFlags } = getEffectiveFlags(settings, project.isCpp);
    const standard = getEffectiveStandard(settings, project.isCpp);

    const payload = {
      projectDir: project.projectDir,
      fileContents: project.fileContents,
      mainFileName: project.mainFileName,
      isCpp: project.isCpp,
      standard,
      backend,
      extraFlags: runFlags,
      breakpoints: Array.from(getBreakpointsSet()),
    };

    let data = null;
    if (window.__ACODE_WEB_HOST__) {
      const resp = await fetch('/api/debug/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      data = await resp.json();
    } else {
      data = await startExecutorDebugSession(payload);
    }

    if (!data.compiled) {
      statusMode = 'error';
      statusText = 'Compile failed';
      consoleLogText = data.compileOutput || data.error || 'Compilation error';
      toast('Debug compile failed', 2200);
      return;
    }

    if (data.debuggerAvailable === false || (!data.sessionId && !data.gdbAvailable && !data.debuggerAvailable)) {
      activeSessionId = null;
      showInstallHint = true;
      statusMode = 'error';
      statusText = 'Compiled (-g -O0) · install lldb / gdb';
      consoleLogText =
        data.message ||
        'Compiled cleanly (-g -gdwarf-4 -O0).\nAlpine: apk add lldb clang\nTermux: pkg install lldb lldb-dap';
      toast('Built (-g -O0). Install lldb to enable live stepping', 3000);
      return;
    }

    if (!data.ok || !data.sessionId) {
      statusMode = 'error';
      statusText = 'Debugger launch error';
      consoleLogText = data.compileOutput || data.error || 'Could not start debugger';
      toast('Debugger failed to start', 2500);
      return;
    }

    activeSessionId = data.sessionId;
    if (data.state) {
      await renderDebugState(data.state);
    }
    toast(`${formatBackendName(data.backend)} paused`, 1400);
  } catch (err) {
    const msg = err?.message || String(err);
    statusMode = 'error';
    statusText = `Error: ${msg.slice(0, 64)}`;
    consoleLogText = msg;
    toast('Debug error: ' + msg, 2500);
  } finally {
    isBusy = false;
    syncAllViews();
  }
}

async function sendDebugCmd(action, extra = {}) {
  if (!activeSessionId) {
    if (action === 'continue') {
      return startDebugging();
    }
    toast('Start a debug session first', 1600);
    return;
  }
  if (isBusy && action !== 'stop') return;
  isBusy = true;
  if (['continue', 'next', 'step', 'finish'].includes(action)) {
    statusMode = 'running';
    statusText = `Stepping (${action})…`;
  }
  syncAllViews();

  try {
    let data;
    if (!window.__ACODE_WEB_HOST__ || isExecutorDebugSession(activeSessionId)) {
      data = await runExecutorDebugCommand({ sessionId: activeSessionId, action, ...extra });
    } else {
      const resp = await fetch('/api/debug/cmd', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: activeSessionId, action, ...extra }),
      });
      data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || 'Debugger command failed');
    }
    if (!data?.ok) {
      toast(data?.error || 'Debugger command failed', 2000);
      return;
    }
    if (action === 'stop') {
      clearEditorHighlights();
      activeSessionId = null;
      lastState = null;
      prevLocalsMap.clear();
      changedVarsSet.clear();
      statusMode = 'idle';
      statusText = 'Stopped';
      syncAllViews();
      return;
    }
    if (data.state) await renderDebugState(data.state);
  } catch (err) {
    const msg = err?.message || String(err);
    statusMode = 'error';
    statusText = `Error: ${msg.slice(0, 64)}`;
    toast('Debug error: ' + msg, 2000);
  } finally {
    isBusy = false;
    syncAllViews();
  }
}

async function restartDebugging() {
  if (activeSessionId) {
    await sendDebugCmd('stop');
  }
  await startDebugging();
}

export function toggleBreakpointAtLine(line) {
  if (!DEBUGGER_FEATURE_ENABLED) return false;
  const ln = Number(line);
  if (!ln || ln < 1) return false;
  const bps = getBreakpointsSet();
  let added;
  if (bps.has(ln)) {
    bps.delete(ln);
    added = false;
    toast(`Removed breakpoint at line ${ln}`, 1100);
    if (activeSessionId) sendDebugCmd('syncBreakpoints', { breakpoints: Array.from(bps) });
  } else {
    bps.add(ln);
    added = true;
    toast(`Breakpoint set at line ${ln}`, 1100);
    if (activeSessionId) sendDebugCmd('break', { line: ln, breakpoints: Array.from(bps) });
  }
  syncAceBreakpoints();
  syncAllViews();
  try {
    import('./breakpointGutter.js').then((m) => m.refreshBreakpointMarkers()).catch(() => {});
  } catch (_) {}
  return added;
}

export function toggleBreakpointAtCursor() {
  if (!DEBUGGER_FEATURE_ENABLED) return;
  const ed = editorManager?.editor;
  if (!ed) return;
  let line = 1;
  try {
    if (typeof ed.getCursorPosition === 'function') {
      const pos = ed.getCursorPosition();
      line = (pos.row | 0) + 1;
    } else if (ed.state?.doc && ed.state?.selection) {
      const main = ed.state.selection.main;
      line = ed.state.doc.lineAt(main.head).number;
    }
  } catch (_) {}
  toggleBreakpointAtLine(line);
}

function buildBackendSelect(refsObj) {
  const sel = h(
    'select',
    {
      class: 'cpp-dbg-select',
      title: 'Debugger backend',
      onchange: (e) => {
        const val = e.target.value;
        onSettingsChange('debugBackend', val);
        if (bottomRefs.backendSelectEl && bottomRefs.backendSelectEl !== sel) bottomRefs.backendSelectEl.value = val;
        if (sideRefs.backendSelectEl && sideRefs.backendSelectEl !== sel) sideRefs.backendSelectEl.value = val;
      },
    },
    h('option', { value: 'auto', text: 'Auto (LLDB → GDB)' }),
    h('option', { value: 'lldb-dap', text: 'LLDB-DAP' }),
    h('option', { value: 'lldb', text: 'LLDB CLI' }),
    h('option', { value: 'gdb', text: 'GDB MI2' })
  );
  sel.value = getSettings().debugBackend || 'auto';
  refsObj.backendSelectEl = sel;
  return sel;
}

function buildBottomDrawer() {
  if (drawerEl) return drawerEl;

  bottomRefs.statusDotEl = h('span', { class: 'cpp-dbg-dot is-idle' });
  bottomRefs.statusEl = h('span', { class: 'cpp-dbg-status', text: statusText });
  const backendSel = buildBackendSelect(bottomRefs);

  bottomRefs.startContinueBtn = svgBtn(DBG_PLAY_SVG, 'Start / Continue', 'is-play', () =>
    activeSessionId ? sendDebugCmd('continue') : startDebugging()
  );
  bottomRefs.nextBtn = svgBtn(DBG_STEP_OVER_SVG, 'Step Over', 'is-step', () => sendDebugCmd('next'));
  bottomRefs.stepBtn = svgBtn(DBG_STEP_INTO_SVG, 'Step Into', 'is-step', () => sendDebugCmd('step'));
  bottomRefs.finishBtn = svgBtn(DBG_STEP_OUT_SVG, 'Step Out', 'is-step', () => sendDebugCmd('finish'));
  bottomRefs.restartBtn = svgBtn(DBG_RESTART_SVG, 'Restart', 'is-restart', () => restartDebugging());
  bottomRefs.bpBtn = svgBtn(DBG_BP_SVG, 'Toggle Breakpoint at Cursor', 'is-bp', () => toggleBreakpointAtCursor());
  bottomRefs.stopBtn = svgBtn(DBG_STOP_SVG, 'Stop', 'is-stop', () => sendDebugCmd('stop'));
  bottomRefs.expandBtn = svgBtn(
    isBottomExpanded ? DBG_COLLAPSE_SVG : DBG_EXPAND_SVG,
    'Minimize / Expand Bottom Panel',
    '',
    () => {
      isBottomExpanded = !isBottomExpanded;
      if (bottomRefs.bodyEl) bottomRefs.bodyEl.hidden = !isBottomExpanded;
      if (bottomRefs.expandBtn) {
        bottomRefs.expandBtn.innerHTML = isBottomExpanded ? DBG_COLLAPSE_SVG : DBG_EXPAND_SVG;
      }
    }
  );
  const closeBtn = svgBtn(DBG_CLOSE_SVG, 'Close Debugger Panel', '', () => closeDebugger());

  bottomRefs.localsEl = h('div', { class: 'cpp-dbg-list' });
  bottomRefs.watchEl = h('div', { class: 'cpp-dbg-list' });
  bottomRefs.stackEl = h('div', { class: 'cpp-dbg-list' });
  bottomRefs.bpsEl = h('div', { class: 'cpp-dbg-bps-list' });
  bottomRefs.logEl = h('pre', { class: 'cpp-dbg-log' });

  const { row: evalRow, out: evalOut } = makeEvalRow((expr, out) => evaluateExpression(expr, out));
  bottomRefs.evalOutEl = evalOut;

  const panVars = h('div', { class: 'cpp-dbg-tab-pane' }, bottomRefs.localsEl, evalRow);
  const panStack = h('div', { class: 'cpp-dbg-tab-pane', hidden: true }, bottomRefs.stackEl);
  const panBps = h('div', { class: 'cpp-dbg-tab-pane', hidden: true }, bottomRefs.bpsEl);
  const panWatch = h('div', { class: 'cpp-dbg-tab-pane', hidden: true }, bottomRefs.watchEl);
  const panLog = h('div', { class: 'cpp-dbg-tab-pane', hidden: true }, makeInstallBar(bottomRefs), bottomRefs.logEl);

  const panes = { vars: panVars, stack: panStack, bps: panBps, watch: panWatch, log: panLog };
  const setTab = (tabId) => {
    activeBottomTab = tabId;
    Object.entries(panes).forEach(([id, p]) => {
      p.hidden = id !== tabId;
    });
    Object.entries(tabBtns).forEach(([id, b]) => {
      b.classList.toggle('is-active', id === tabId);
    });
  };

  bottomRefs.tabVarsBtn = h('button', { type: 'button', class: 'cpp-dbg-tab is-active', text: 'Vars', onclick: () => setTab('vars') });
  bottomRefs.tabStackBtn = h('button', { type: 'button', class: 'cpp-dbg-tab', text: 'Stack', onclick: () => setTab('stack') });
  bottomRefs.tabBpsBtn = h('button', { type: 'button', class: 'cpp-dbg-tab', text: 'BPs', onclick: () => setTab('bps') });
  bottomRefs.tabWatchBtn = h('button', { type: 'button', class: 'cpp-dbg-tab', text: 'Watch', onclick: () => setTab('watch') });
  bottomRefs.tabLogBtn = h('button', { type: 'button', class: 'cpp-dbg-tab', text: 'Console', onclick: () => setTab('log') });
  const tabBtns = {
    vars: bottomRefs.tabVarsBtn,
    stack: bottomRefs.tabStackBtn,
    bps: bottomRefs.tabBpsBtn,
    watch: bottomRefs.tabWatchBtn,
    log: bottomRefs.tabLogBtn,
  };
  bottomRefs.tabs = tabBtns;

  bottomRefs.bodyEl = h(
    'div',
    { class: 'cpp-dbg-bottom-body', hidden: !isBottomExpanded },
    h(
      'div',
      { class: 'cpp-dbg-tabs-row' },
      h('div', { class: 'cpp-dbg-tabs' }, bottomRefs.tabVarsBtn, bottomRefs.tabStackBtn, bottomRefs.tabBpsBtn, bottomRefs.tabWatchBtn, bottomRefs.tabLogBtn),
      backendSel
    ),
    h('div', { class: 'cpp-dbg-tab-content' }, panVars, panStack, panBps, panWatch, panLog)
  );

  drawerEl = h(
    'section',
    { class: 'cpp-dbg-drawer', hidden: true, 'aria-label': 'C/C++ Debugger' },
    h(
      'div',
      { class: 'cpp-dbg-toolbar' },
      h(
        'div',
        { class: 'cpp-dbg-title-group' },
        h('span', { class: 'cpp-dbg-brand-svg', html: DBG_BUG_SVG }),
        bottomRefs.statusDotEl,
        bottomRefs.statusEl
      ),
      h(
        'div',
        { class: 'cpp-dbg-controls' },
        bottomRefs.startContinueBtn,
        bottomRefs.nextBtn,
        bottomRefs.stepBtn,
        bottomRefs.finishBtn,
        bottomRefs.restartBtn,
        bottomRefs.bpBtn,
        bottomRefs.stopBtn,
        bottomRefs.expandBtn,
        closeBtn
      )
    ),
    bottomRefs.bodyEl
  );

  document.body.append(drawerEl);
  syncAllViews();
  return drawerEl;
}

function makeSidebarSection(id, title, bodyNode, extraAction = null) {
  const chev = h('span', { class: 'cpp-dbg-sec-chev', html: sideCollapsed[id] ? DBG_EXPAND_SVG : DBG_COLLAPSE_SVG });
  const content = h('div', { class: 'cpp-dbg-side-sec-body', hidden: sideCollapsed[id] }, bodyNode);
  const header = h(
    'div',
    { class: 'cpp-dbg-side-sec-hdr' },
    h(
      'button',
      {
        type: 'button',
        class: 'cpp-dbg-side-sec-toggle',
        onclick: () => {
          sideCollapsed[id] = !sideCollapsed[id];
          content.hidden = sideCollapsed[id];
          chev.innerHTML = sideCollapsed[id] ? DBG_EXPAND_SVG : DBG_COLLAPSE_SVG;
        },
      },
      chev,
      h('span', { text: title })
    ),
    extraAction
  );
  return h('div', { class: 'cpp-dbg-side-sec' }, header, content);
}

function buildSidebarPanel(container) {
  if (!container) return;
  sidebarContainer = container;
  container.textContent = '';

  sideRefs.statusDotEl = h('span', { class: 'cpp-dbg-dot is-idle' });
  sideRefs.statusEl = h('span', { class: 'cpp-dbg-status', text: statusText });
  const backendSel = buildBackendSelect(sideRefs);

  sideRefs.startContinueBtn = svgBtn(DBG_PLAY_SVG, 'Start / Continue', 'is-play', () =>
    activeSessionId ? sendDebugCmd('continue') : startDebugging()
  );
  sideRefs.nextBtn = svgBtn(DBG_STEP_OVER_SVG, 'Step Over', 'is-step', () => sendDebugCmd('next'));
  sideRefs.stepBtn = svgBtn(DBG_STEP_INTO_SVG, 'Step Into', 'is-step', () => sendDebugCmd('step'));
  sideRefs.finishBtn = svgBtn(DBG_STEP_OUT_SVG, 'Step Out', 'is-step', () => sendDebugCmd('finish'));
  sideRefs.restartBtn = svgBtn(DBG_RESTART_SVG, 'Restart', 'is-restart', () => restartDebugging());
  sideRefs.stopBtn = svgBtn(DBG_STOP_SVG, 'Stop', 'is-stop', () => sendDebugCmd('stop'));

  sideRefs.localsEl = h('div', { class: 'cpp-dbg-list' });
  sideRefs.watchEl = h('div', { class: 'cpp-dbg-list' });
  sideRefs.stackEl = h('div', { class: 'cpp-dbg-list' });
  sideRefs.bpsEl = h('div', { class: 'cpp-dbg-bps-list' });
  sideRefs.logEl = h('pre', { class: 'cpp-dbg-log' });

  const { row: evalRow, out: evalOut } = makeEvalRow((expr, out) => evaluateExpression(expr, out));
  sideRefs.evalOutEl = evalOut;

  const watchAddBtn = svgBtn(DBG_PLUS_SVG, 'Add Watch Expression', 'is-mini', async () => {
    const prompt = acode.require('prompt');
    const expr = prompt ? await prompt('Add Watch Expression (e.g. x + y)', '', 'text') : null;
    if (expr && expr.trim()) {
      const clean = expr.trim();
      if (!watchExpressions.includes(clean)) watchExpressions.push(clean);
      await refreshWatchExpressions();
      syncAllViews();
    }
  });

  const bpAddBtn = svgBtn(DBG_PLUS_SVG, 'Toggle Breakpoint at Cursor', 'is-mini', () => toggleBreakpointAtCursor());

  const root = h(
    'div',
    { class: 'cpp-dbg-sidebar' },
    h(
      'div',
      { class: 'cpp-dbg-side-top' },
      h(
        'div',
        { class: 'cpp-dbg-side-title-row' },
        h('span', { class: 'cpp-dbg-side-title', text: 'RUN AND DEBUG' }),
        backendSel
      ),
      h(
        'div',
        { class: 'cpp-dbg-controls cpp-dbg-side-controls' },
        sideRefs.startContinueBtn,
        sideRefs.nextBtn,
        sideRefs.stepBtn,
        sideRefs.finishBtn,
        sideRefs.restartBtn,
        sideRefs.stopBtn
      ),
      h('div', { class: 'cpp-dbg-side-status-row' }, sideRefs.statusDotEl, sideRefs.statusEl)
    ),
    h(
      'div',
      { class: 'cpp-dbg-side-scroll' },
      makeSidebarSection('vars', 'VARIABLES', h('div', {}, sideRefs.localsEl, evalRow)),
      makeSidebarSection('watch', 'WATCH', sideRefs.watchEl, watchAddBtn),
      makeSidebarSection('stack', 'CALL STACK', sideRefs.stackEl),
      makeSidebarSection('bps', 'BREAKPOINTS', sideRefs.bpsEl, bpAddBtn),
      makeSidebarSection('log', 'CONSOLE', h('div', {}, makeInstallBar(sideRefs), sideRefs.logEl))
    )
  );

  container.append(root);
  syncAllViews();
}

function registerSidebarApp() {
  try {
    const sidebarApps = acode.require('sidebarApps');
    if (!sidebarApps || typeof sidebarApps.add !== 'function') return;
    const iconName = registerDebuggerAcodeIcon();
    sidebarApps.add(
      iconName,
      'cpp_debug_sidebar',
      'C/C++ Debug',
      (container) => buildSidebarPanel(container),
      false,
      () => {
        syncAllViews();
        probeDebuggerStatus();
      }
    );
  } catch (e) {
    console.warn('[CppDbg] sidebarApps.add failed:', e);
  }
}

async function probeDebuggerStatus() {
  const info = await getCompilerInfo(true);
  if (!info || activeSessionId) return;
  const avail = [];
  if (info.lldbDapAvailable) avail.push(`LLDB-DAP`);
  if (info.lldbAvailable) avail.push('LLDB');
  if (info.gdbAvailable) avail.push('GDB');
  if (avail.length > 0) {
    showInstallHint = false;
    statusMode = 'idle';
    statusText = `Ready · ${avail.join(', ')}`;
  } else {
    showInstallHint = true;
    statusMode = 'idle';
    statusText = 'Ready (-g -O0) · install lldb';
  }
  syncAllViews();
}

function buildFloatingTool() {
  if (floatEl) return floatEl;

  floatRefs.statusDotEl = h('span', { class: 'cpp-dbg-dot is-idle' });
  floatRefs.startContinueBtn = svgBtn(DBG_PLAY_SVG, 'Start / Continue', 'is-play', () =>
    activeSessionId ? sendDebugCmd('continue') : startDebugging()
  );
  floatRefs.nextBtn = svgBtn(DBG_STEP_OVER_SVG, 'Step Over', 'is-step', () => sendDebugCmd('next'));
  floatRefs.stepBtn = svgBtn(DBG_STEP_INTO_SVG, 'Step Into', 'is-step', () => sendDebugCmd('step'));
  floatRefs.finishBtn = svgBtn(DBG_STEP_OUT_SVG, 'Step Out', 'is-step', () => sendDebugCmd('finish'));
  floatRefs.bpBtn = svgBtn(DBG_BP_SVG, 'Toggle Breakpoint at Cursor', 'is-bp', () => toggleBreakpointAtCursor());
  floatRefs.stopBtn = svgBtn(DBG_STOP_SVG, 'Stop Debugging', 'is-stop', () => sendDebugCmd('stop'));
  floatRefs.panelBtn = svgBtn(DBG_SIDEBAR_SVG, 'Open Debugger Panel', '', () => toggleDebugger());

  const dragHandle = h(
    'span',
    { class: 'cpp-dbg-float-drag', title: 'Drag floating debug toolbar' },
    floatRefs.statusDotEl,
    h('span', { class: 'cpp-dbg-float-grip', text: '⋮⋮' })
  );

  floatEl = h(
    'div',
    { class: 'cpp-dbg-float-bar', hidden: true, 'aria-label': 'Floating C/C++ Debugger Toolbar' },
    dragHandle,
    floatRefs.startContinueBtn,
    floatRefs.nextBtn,
    floatRefs.stepBtn,
    floatRefs.finishBtn,
    floatRefs.bpBtn,
    floatRefs.stopBtn,
    floatRefs.panelBtn
  );

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let origLeft = 0;
  let origTop = 0;

  dragHandle.addEventListener('pointerdown', (e) => {
    dragging = true;
    const rect = floatEl.getBoundingClientRect();
    startX = e.clientX;
    startY = e.clientY;
    origLeft = rect.left;
    origTop = rect.top;
    floatEl.style.left = `${origLeft}px`;
    floatEl.style.top = `${origTop}px`;
    floatEl.style.right = 'auto';
    floatEl.style.bottom = 'auto';
    try { dragHandle.setPointerCapture(e.pointerId); } catch (_) {}
  });

  dragHandle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const maxL = Math.max(4, window.innerWidth - floatEl.offsetWidth - 4);
    const maxT = Math.max(4, window.innerHeight - floatEl.offsetHeight - 4);
    const nextL = Math.min(maxL, Math.max(4, origLeft + (e.clientX - startX)));
    const nextT = Math.min(maxT, Math.max(4, origTop + (e.clientY - startY)));
    floatEl.style.left = `${nextL}px`;
    floatEl.style.top = `${nextT}px`;
  });

  const endDrag = () => { dragging = false; };
  dragHandle.addEventListener('pointerup', endDrag);
  dragHandle.addEventListener('pointercancel', endDrag);

  document.body.append(floatEl);
  syncAllViews();
  return floatEl;
}

function refreshFloatingToolVisibility() {
  if (!floatEl) return;
  const s = getSettings();
  const visible = Boolean(DEBUGGER_FEATURE_ENABLED && isCppActive() && s.showFloatingDebugTool !== false);
  floatEl.hidden = !visible;
}

function getPanelPosition() {
  return getSettings().debugPanelPosition === 'bottom' ? 'bottom' : 'side';
}

function openSidePanelUI() {
  try {
    const sidebarApps = acode.require('sidebarApps');
    if (sidebarApps && typeof sidebarApps.show === 'function') {
      sidebarApps.show('cpp_debug_sidebar');
      return true;
    }
    if (typeof window.__hostToggleSidebar === 'function') {
      window.__hostToggleSidebar('cpp_debug_sidebar');
      return true;
    }
    const tabBtn = document.querySelector('[data-id="cpp_debug_sidebar"], [action="sidebar-app"][data-app="cpp_debug_sidebar"]');
    if (tabBtn) {
      tabBtn.click();
      return true;
    }
  } catch (_) {}
  toast('Open "C/C++ Debug" from the Sidebar', 2200);
  return false;
}

export async function openDebugger() {
  if (!DEBUGGER_FEATURE_ENABLED) return;
  syncAceBreakpoints();
  syncAllViews();
  if (getPanelPosition() === 'bottom') {
    buildBottomDrawer();
    isBottomOpen = true;
    drawerEl.hidden = false;
    if (bottomRefs.backendSelectEl) bottomRefs.backendSelectEl.value = getSettings().debugBackend || 'auto';
  } else {
    closeDebugger();
    openSidePanelUI();
  }
  await probeDebuggerStatus();
}

export function closeDebugger() {
  isBottomOpen = false;
  if (drawerEl) drawerEl.hidden = true;
}

export function toggleDebugger() {
  if (!DEBUGGER_FEATURE_ENABLED) return;
  if (getPanelPosition() === 'bottom') {
    if (isBottomOpen) closeDebugger();
    else openDebugger();
    return;
  }
  closeDebugger();
  const sidebarApps = acode.require('sidebarApps');
  if (sidebarApps && typeof sidebarApps.toggle === 'function') {
    sidebarApps.toggle('cpp_debug_sidebar');
    probeDebuggerStatus();
  } else {
    openDebugger();
  }
}

function isCppActive() {
  return isCppFile(editorManager?.activeFile);
}

function ensureDbgSideButton() {
  if (dbgSideButton) return;
  try {
    const SideButton = acode.require('sideButton');
    if (!SideButton) return;
    const iconName = registerDebuggerAcodeIcon();
    dbgSideButton = SideButton({
      text: 'Debug',
      icon: iconName,
      backgroundColor: 'var(--primary-color, #e06c75)',
      textColor: 'var(--primary-text-color, #fff)',
      onclick() {
        toggleDebugger();
      },
    });
    try { dbgSideButton.hide(); } catch (_) {}
  } catch (e) {
    console.warn('[CppDbg] SideButton', e);
  }
}

function refreshDbgSideButton() {
  if (!dbgSideButton) return;
  try {
    if (DEBUGGER_FEATURE_ENABLED && isCppActive()) dbgSideButton.show();
    else dbgSideButton.hide();
  } catch (_) {}
}

export function initDebuggerPanel() {
  if (!DEBUGGER_FEATURE_ENABLED) return;
  registerDebuggerAcodeIcon();
  buildBottomDrawer();
  registerSidebarApp();
  buildFloatingTool();
  ensureDbgSideButton();
  refreshDbgSideButton();
  refreshFloatingToolVisibility();
  try {
    const onTabSwitch = () => {
      refreshDbgSideButton();
      refreshFloatingToolVisibility();
      syncAceBreakpoints();
      syncAllViews();
    };
    editorManager?.on?.('switch-file', onTabSwitch);
    editorManager?.on?.('rename-file', onTabSwitch);
    window.addEventListener('cpp-tools-settings', (e) => {
      const k = e?.detail?.key;
      if (k === 'debugBackend') {
        const val = e.detail.value || 'auto';
        if (bottomRefs.backendSelectEl) bottomRefs.backendSelectEl.value = val;
        if (sideRefs.backendSelectEl) sideRefs.backendSelectEl.value = val;
      } else if (k === 'showFloatingDebugTool') {
        refreshFloatingToolVisibility();
      } else if (k === 'debugPanelPosition') {
        if (e.detail.value === 'bottom' && isBottomOpen) {
          buildBottomDrawer();
          drawerEl.hidden = false;
        } else if (e.detail.value === 'side') {
          closeDebugger();
        }
      }
    });
  } catch (_) {}
}

export function destroyDebuggerPanel() {
  if (activeSessionId) {
    sendDebugCmd('stop').catch(() => {});
  }
  try { dbgSideButton?.hide?.(); } catch (_) {}
  dbgSideButton = null;
  try {
    acode.require('sidebarApps')?.remove?.('cpp_debug_sidebar');
  } catch (_) {}
  sidebarContainer = null;
  clearEditorHighlights();
  closeDebugger();
  if (drawerEl) {
    try { drawerEl.remove(); } catch (_) {}
    drawerEl = null;
  }
  if (floatEl) {
    try { floatEl.remove(); } catch (_) {}
    floatEl = null;
  }
}
