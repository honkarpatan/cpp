// src/debuggerPanel.js
// Integrated Multi-Backend Debugger Panel (LLDB-DAP / LLDB CLI / GDB MI2)
// Prefers LLDB-DAP (CodeLLDB protocol) by default for reliable Android / Termux breakpoints.

import { getSettings, onSettingsChange } from './settings.js';
import { prepareProject } from './virtualWorkspace.js';
import { getEffectiveStandard, getEffectiveFlags, getCompilerInfo } from './buildPresets.js';

const toast = acode.require('toast');

let drawerEl = null;
let statusEl = null;
let backendSelectEl = null;
let installBarEl = null;
let bpsEl = null;
let stackEl = null;
let localsEl = null;
let evalInputEl = null;
let evalOutEl = null;
let logEl = null;
let isOpen = false;
let activeSessionId = null;
let activeLineMarker = null;

// fileUri -> Set<number> (1-based line numbers)
const breakpointsByFile = new Map();

function h(tagName, props = {}, ...children) {
  const el = document.createElement(tagName);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return el;
}

function getActiveFileKey() {
  const f = editorManager?.activeFile;
  return f?.uri || f?.filename || 'untitled.cpp';
}

function getBreakpointsSet() {
  const k = getActiveFileKey();
  if (!breakpointsByFile.has(k)) breakpointsByFile.set(k, new Set());
  return breakpointsByFile.get(k);
}

function clearActiveLineHighlight() {
  const session = editorManager?.activeFile?.session;
  if (activeLineMarker != null && session?.removeMarker) {
    try { session.removeMarker(activeLineMarker); } catch (_) {}
  }
  activeLineMarker = null;
}

function highlightDebugLine(lineNum) {
  clearActiveLineHighlight();
  if (!lineNum || lineNum < 1) return;
  const ed = editorManager?.editor;
  const session = editorManager?.activeFile?.session;
  if (ed && session && window.ace?.Range) {
    try {
      const range = new window.ace.Range(lineNum - 1, 0, lineNum - 1, 1);
      activeLineMarker = session.addMarker(range, 'cpp-dbg-active-line', 'fullLine');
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

function setInstallBarVisible(show) {
  if (installBarEl) installBarEl.hidden = !show;
}

function renderBreakpoints() {
  if (!bpsEl) return;
  const bps = Array.from(getBreakpointsSet()).sort((a, b) => a - b);
  bpsEl.textContent = '';
  if (!bps.length) {
    bpsEl.append(h('span', { class: 'cpp-dbg-muted', text: 'No breakpoints set (stops at entry/main)' }));
    return;
  }
  bps.forEach((ln) => {
    bpsEl.append(
      h(
        'button',
        {
          type: 'button',
          class: 'cpp-dbg-bp-chip',
          title: 'Click to jump · Right-click to remove',
          onclick: () => {
            try { editorManager?.editor?.gotoLine(ln, 0, true); } catch (_) {}
          },
          oncontextmenu: (e) => {
            e.preventDefault();
            getBreakpointsSet().delete(ln);
            syncAceBreakpoints();
            renderBreakpoints();
            if (activeSessionId) {
              sendDebugCmd('syncBreakpoints', { breakpoints: Array.from(getBreakpointsSet()) });
            }
          },
        },
        `● Line ${ln}`
      )
    );
  });
}

function formatBackendName(b) {
  if (b === 'lldb-dap') return 'LLDB-DAP';
  if (b === 'lldb') return 'LLDB CLI';
  if (b === 'gdb') return 'GDB MI2';
  return b || 'Debugger';
}

function renderDebugState(state) {
  if (!state) return;
  const tag = formatBackendName(state.backend);
  if (state.exited) {
    clearActiveLineHighlight();
    activeSessionId = null;
    if (statusEl) statusEl.textContent = `[${tag}] Process exited`;
  } else if (state.line) {
    highlightDebugLine(state.line);
    if (statusEl) statusEl.textContent = `[${tag}] Paused at ${state.file || ''}:${state.line} (${state.func || 'main'})`;
  }

  if (stackEl) {
    stackEl.textContent = '';
    const frames = state.frames || [];
    if (!frames.length) {
      stackEl.append(h('div', { class: 'cpp-dbg-muted', text: 'No stack frames' }));
    } else {
      frames.forEach((f, idx) => {
        stackEl.append(
          h('button', {
            type: 'button',
            class: 'cpp-dbg-row-btn',
            text: `#${f.level ?? idx} ${f.func || '?'} (${f.file || '?'}:${f.line || '?'})`,
            onclick: () => {
              const ln = parseInt(f.line || '0', 10);
              if (ln > 0) editorManager?.editor?.gotoLine(ln, 0, true);
            },
          })
        );
      });
    }
  }

  if (localsEl) {
    localsEl.textContent = '';
    const locals = state.locals || [];
    if (!locals.length) {
      localsEl.append(h('div', { class: 'cpp-dbg-muted', text: 'No local variables in scope' }));
    } else {
      locals.forEach((v) => {
        localsEl.append(
          h(
            'div',
            { class: 'cpp-dbg-var-row' },
            h('span', { class: 'cpp-dbg-var-name', text: v.name }),
            v.type ? h('span', { class: 'cpp-dbg-var-type', text: v.type }) : null,
            h('span', { class: 'cpp-dbg-var-val', text: `= ${v.value}` })
          )
        );
      });
    }
  }

  if (logEl && state.output) {
    logEl.textContent = String(state.output).slice(-4000);
  }
}

async function startDebugging() {
  const file = editorManager?.activeFile;
  const editor = editorManager?.editor;
  if (!file || !editor) {
    toast('Open a C/C++ file first', 1800);
    return;
  }

  const isCM6 = typeof editor.dispatch === 'function';
  const code = isCM6 ? editor.state?.doc?.toString() || '' : file.session?.getValue?.() || '';
  const settings = getSettings();
  const backend = backendSelectEl?.value || settings.debugBackend || 'auto';

  if (statusEl) statusEl.textContent = `Compiling with -g -gdwarf-4 -O0 (${backend})…`;
  if (logEl) logEl.textContent = '';
  setInstallBarVisible(false);

  try {
    const project = await prepareProject(file, code, false);
    const { runFlags } = getEffectiveFlags(settings, project.isCpp);
    const standard = getEffectiveStandard(settings, project.isCpp);

    const resp = await fetch('/api/debug/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectDir: project.projectDir,
        fileContents: project.fileContents,
        mainFileName: project.mainFileName,
        isCpp: project.isCpp,
        standard,
        backend,
        extraFlags: runFlags,
        breakpoints: Array.from(getBreakpointsSet()),
      }),
    });
    const data = await resp.json();

    if (!data.compiled) {
      if (statusEl) statusEl.textContent = 'Compile failed';
      if (logEl) logEl.textContent = data.compileOutput || data.error || 'Compilation error';
      toast('Debug compile failed', 2200);
      return;
    }

    if (data.debuggerAvailable === false || (!data.sessionId && !data.gdbAvailable && !data.debuggerAvailable)) {
      activeSessionId = null;
      setInstallBarVisible(true);
      if (statusEl) statusEl.textContent = 'Compiled (-g -O0) · install lldb-dap / lldb for live stepping';
      if (logEl) {
        logEl.textContent =
          data.message ||
          'Compiled cleanly (-g -gdwarf-4 -O0).\nTermux (recommended): pkg install lldb lldb-dap\nAlpine: apk add lldb\nDebian/Ubuntu: apt-get install -y lldb';
      }
      toast('Built (-g -O0). Install lldb / lldb-dap to enable stepping', 3200);
      return;
    }

    if (!data.ok || !data.sessionId) {
      if (statusEl) statusEl.textContent = 'Debugger launch error';
      if (logEl) logEl.textContent = data.compileOutput || data.error || 'Could not start debugger';
      toast('Debugger failed to start', 2500);
      return;
    }

    activeSessionId = data.sessionId;
    if (data.state) renderDebugState(data.state);
    toast(`${formatBackendName(data.backend)} session started`, 1600);
  } catch (err) {
    if (statusEl) statusEl.textContent = 'Error';
    if (logEl) logEl.textContent = err.message || String(err);
  }
}

async function sendDebugCmd(action, extra = {}) {
  if (!activeSessionId) {
    toast('Start a debug session first', 1600);
    return;
  }
  try {
    const resp = await fetch('/api/debug/cmd', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: activeSessionId, action, ...extra }),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      toast(data.error || 'Debugger command failed', 2000);
      return;
    }
    if (action === 'stop') {
      clearActiveLineHighlight();
      activeSessionId = null;
      if (statusEl) statusEl.textContent = 'Stopped';
      return;
    }
    if (action === 'eval' && evalOutEl) {
      evalOutEl.textContent = `${extra.expression} = ${data.value}`;
      return;
    }
    if (data.state) renderDebugState(data.state);
  } catch (err) {
    toast('Debug error: ' + (err.message || err), 2000);
  }
}

export function toggleBreakpointAtCursor() {
  const ed = editorManager?.editor;
  if (!ed) return;
  const pos = ed.getCursorPosition?.() || { row: 0 };
  const line = (pos.row | 0) + 1;
  const bps = getBreakpointsSet();
  if (bps.has(line)) {
    bps.delete(line);
    toast(`Removed breakpoint at line ${line}`, 1200);
    if (activeSessionId) sendDebugCmd('syncBreakpoints', { breakpoints: Array.from(bps) });
  } else {
    bps.add(line);
    toast(`Breakpoint set at line ${line}`, 1200);
    if (activeSessionId) sendDebugCmd('break', { line, breakpoints: Array.from(bps) });
  }
  syncAceBreakpoints();
  renderBreakpoints();
}

function buildDrawer() {
  if (drawerEl) return drawerEl;

  statusEl = h('span', { class: 'cpp-dbg-status', text: 'Idle (LLDB-first · -g -gdwarf-4 -O0)' });
  backendSelectEl = h(
    'select',
    {
      class: 'cpp-dbg-select',
      title: 'Debugger backend (Auto prefers LLDB-DAP / CodeLLDB protocol)',
      onchange: (e) => {
        onSettingsChange('debugBackend', e.target.value);
      },
    },
    h('option', { value: 'auto', text: 'Auto (LLDB-DAP → LLDB → GDB)' }),
    h('option', { value: 'lldb-dap', text: 'LLDB-DAP (Termux/CodeLLDB)' }),
    h('option', { value: 'lldb', text: 'LLDB CLI' }),
    h('option', { value: 'gdb', text: 'GDB MI2' })
  );
  backendSelectEl.value = getSettings().debugBackend || 'auto';

  installBarEl = h(
    'div',
    { class: 'cpp-dbg-install-bar', hidden: true },
    h('span', {
      class: 'cpp-dbg-install-text',
      text: 'Termux: pkg install lldb lldb-dap · Alpine: apk add lldb',
    }),
    h('button', {
      type: 'button',
      class: 'cpp-dbg-btn',
      text: 'Copy Termux Cmd',
      onclick: async () => {
        try {
          await navigator.clipboard?.writeText('pkg install lldb lldb-dap');
          toast('Copied: pkg install lldb lldb-dap', 1800);
        } catch (_) {
          toast('Run in Termux: pkg install lldb lldb-dap', 2400);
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

  bpsEl = h('div', { class: 'cpp-dbg-bps' });
  stackEl = h('div', { class: 'cpp-dbg-list' });
  localsEl = h('div', { class: 'cpp-dbg-list' });
  evalInputEl = h('input', {
    type: 'text',
    class: 'cpp-dbg-eval-input',
    placeholder: 'Evaluate expression (e.g. arr[0], x + y)…',
  });
  evalOutEl = h('div', { class: 'cpp-dbg-eval-out' });
  logEl = h('pre', { class: 'cpp-dbg-log' });

  evalInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const expr = evalInputEl.value.trim();
      if (expr) sendDebugCmd('eval', { expression: expr });
    }
  });

  drawerEl = h(
    'section',
    { class: 'cpp-dbg-drawer', hidden: true, 'aria-label': 'C/C++ Debugger' },
    h(
      'div',
      { class: 'cpp-dbg-toolbar' },
      h('div', { class: 'cpp-dbg-title-group' },
        h('strong', { text: 'Debugger' }),
        backendSelectEl,
        statusEl
      ),
      h(
        'div',
        { class: 'cpp-dbg-controls' },
        h('button', { type: 'button', class: 'cpp-dbg-btn is-primary', text: '▶ Start', onclick: () => startDebugging() }),
        h('button', { type: 'button', class: 'cpp-dbg-btn', text: '● Toggle BP', onclick: () => toggleBreakpointAtCursor() }),
        h('button', { type: 'button', class: 'cpp-dbg-btn', text: 'Continue', onclick: () => sendDebugCmd('continue') }),
        h('button', { type: 'button', class: 'cpp-dbg-btn', text: 'Step Over', onclick: () => sendDebugCmd('next') }),
        h('button', { type: 'button', class: 'cpp-dbg-btn', text: 'Step Into', onclick: () => sendDebugCmd('step') }),
        h('button', { type: 'button', class: 'cpp-dbg-btn', text: 'Step Out', onclick: () => sendDebugCmd('finish') }),
        h('button', { type: 'button', class: 'cpp-dbg-btn', text: 'Stop', onclick: () => sendDebugCmd('stop') }),
        h('button', { type: 'button', class: 'cpp-dbg-btn', text: '✕', onclick: () => closeDebugger() })
      )
    ),
    h(
      'div',
      { class: 'cpp-dbg-grid' },
      h('div', { class: 'cpp-dbg-col' },
        h('div', { class: 'cpp-dbg-sec-title', text: 'Breakpoints' }),
        bpsEl,
        h('div', { class: 'cpp-dbg-sec-title', text: 'Call Stack' }),
        stackEl
      ),
      h('div', { class: 'cpp-dbg-col' },
        h('div', { class: 'cpp-dbg-sec-title', text: 'Locals & Watch' }),
        localsEl,
        h('div', { class: 'cpp-dbg-eval-row' },
          evalInputEl,
          h('button', {
            type: 'button',
            class: 'cpp-dbg-btn',
            text: 'Eval',
            onclick: () => {
              const expr = evalInputEl.value.trim();
              if (expr) sendDebugCmd('eval', { expression: expr });
            },
          })
        ),
        evalOutEl
      ),
      h('div', { class: 'cpp-dbg-col' },
        h('div', { class: 'cpp-dbg-sec-title', text: 'Debugger / Build Output' }),
        installBarEl,
        logEl
      )
    )
  );

  const hostApp = document.getElementById('app') || document.body;
  hostApp.append(drawerEl);
  return drawerEl;
}

export async function openDebugger() {
  buildDrawer();
  isOpen = true;
  drawerEl.hidden = false;
  if (backendSelectEl) backendSelectEl.value = getSettings().debugBackend || 'auto';
  renderBreakpoints();
  syncAceBreakpoints();

  const info = await getCompilerInfo(true);
  if (!info || activeSessionId) return;

  const avail = [];
  if (info.lldbDapAvailable) avail.push(`LLDB-DAP (${info.lldbDapBin})`);
  if (info.lldbAvailable) avail.push('LLDB');
  if (info.gdbAvailable) avail.push('GDB');

  if (avail.length > 0) {
    setInstallBarVisible(false);
    if (statusEl) statusEl.textContent = `Ready · detected: ${avail.join(', ')}`;
  } else {
    setInstallBarVisible(true);
    if (statusEl) statusEl.textContent = 'Ready (-g -O0 compile) · install lldb-dap / lldb';
  }
}

export function closeDebugger() {
  isOpen = false;
  if (drawerEl) drawerEl.hidden = true;
}

export function toggleDebugger() {
  if (isOpen) closeDebugger();
  else openDebugger();
}

export function initDebuggerPanel() {
  buildDrawer();
  try {
    editorManager?.on?.('switch-file', () => {
      syncAceBreakpoints();
      if (isOpen) renderBreakpoints();
    });
    window.addEventListener('cpp-tools-settings', (e) => {
      if (e?.detail?.key === 'debugBackend' && backendSelectEl) {
        backendSelectEl.value = e.detail.value || 'auto';
      }
    });
  } catch (_) {}
}

export function destroyDebuggerPanel() {
  if (activeSessionId) {
    sendDebugCmd('stop').catch(() => {});
  }
  clearActiveLineHighlight();
  closeDebugger();
  if (drawerEl) {
    try { drawerEl.remove(); } catch (_) {}
    drawerEl = null;
  }
}
