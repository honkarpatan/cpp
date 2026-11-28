// src/initPlugin.js 
import { runLinter, clearLinterState } from './linter.js';
import { cleanupRunner } from './runner.js';
import { registerAcodeCompleter, removeCompleter } from './completer.js';
import { getSettings } from './settings.js';
import { DEBUGGER_FEATURE_ENABLED } from './settingsDefaults.js';
import { ensureCDeps } from './dependencyChecker.js';
import { initFormatter, destroyFormatter } from './formatter.js';
import { handleEditorUpdate, clearAllLogs, hidePopup } from './inlineDisplay.js';
import { initializeTreeSitter } from './treeSitterManager.js';
import { analyzeAndImportHeaders } from './autoImport.js';
import runButtonManager from './runButtonManager.js';
import { initInputChips, destroyInputChips, scheduleRefresh as refreshInputChips } from './inputChips.js';
import { initInlineRunOutput, destroyInlineRunOutput } from './inlineRunOutput.js';
import { registerToolsPanel, unregisterToolsPanel } from './toolsPanel.js';
import { disposeFindReferences } from './findReferences.js';

import { executeGoToDefinition } from './goToDefinition.js'; 
import { hideContextMenu } from './customContextMenu.js';

// 🚀 NEW: LSP Import
import { registerClangdServer, unregisterClangdServer } from './lspServer.js';
import { initProblemsUI, destroyProblemsUI, onActiveFileChanged } from './problemsPage.js';
import { initAiAssistant, destroyAiAssistant, toggleAiPanel } from './aiAssistant.js';
import { initDebuggerPanel, destroyDebuggerPanel, toggleDebugger } from './debuggerPanel.js';
import { registerBreakpointGutter, unregisterBreakpointGutter } from './breakpointGutter.js';
import { refreshLocalLibsCache, getCompilerInfo, BUILD_PRESETS } from './buildPresets.js';

let currentFile = null;
let currentSession = null;
let lintTimeout = null;
let autoImportTimeout = null; 
let editorChangeListenerAttached = false; 

let lastLintedCode = ""; 

async function runAutoImportAnalysis() { 
    if (!currentFile || currentFile !== editorManager.activeFile) return;
    const settings = getSettings();
    if (!settings.enableTreeSitterAnalysis || !/\.(c|cpp|cxx|cc|h|hpp)$/i.test(currentFile.filename)) return;
    await analyzeAndImportHeaders(currentSession || editorManager.activeFile?.session);
}

function checkFileAndSetup() {
    const activeFile = editorManager.activeFile;
    const oldSession = currentSession;
    currentFile = activeFile;
    currentSession = activeFile?.session;

    hideContextMenu(); 

    if (oldSession && oldSession !== currentSession) {
        clearLinterState(oldSession); 
        removeCompleter();
        clearAllLogs(); 
        lastLintedCode = ""; 
    }

    const isCppFile = currentFile && /\.(c|cpp|cxx|cc|h|hpp)$/i.test(currentFile.filename);

    // Problems side button: only on C/C++ tabs
    try { onActiveFileChanged(); } catch (_) {}

    if (isCppFile) {
        registerAcodeCompleter();
        const settings = getSettings();
        if (settings.enableLinter !== 'disable' && currentFile) {
            ensureCDeps().then(ok => {
                if (ok && currentFile === editorManager.activeFile) { 
                    runLinter(currentSession, currentFile); 
                }
            });
        }
        triggerDebouncedLint('checkFileAndSetup');
        try { refreshInputChips(); } catch (_) {}
    } else {
        if (oldSession && (!currentFile || !/\.(c|cpp|cxx|cc|h|hpp)$/i.test(currentFile?.filename || ''))) {
             const settings = getSettings();
             if (settings && settings.enableLinter !== 'disable'){ 
                 clearLinterState(oldSession);
                 clearAllLogs();
             }
        }
        removeCompleter();
    }
}

/** Debounce (ms) from settings; clamped so a bad value can't freeze or spam the linter. */
function getLintDelay() {
    const n = Number(getSettings().lintDelay);
    return Number.isFinite(n) ? Math.min(5000, Math.max(200, n)) : 500;
}

function triggerDebouncedLint(source) {
    clearTimeout(lintTimeout);
    if (!currentFile || !/\.(c|cpp|cxx|cc|h|hpp)$/i.test(currentFile.filename)) return;

    lintTimeout = setTimeout(async () => {
        if (!currentFile || currentFile !== editorManager.activeFile) return;
        const settings = getSettings();
        
        if (settings.enableLinter === 'disable') return; 

        const editor = editorManager.editor;
        if (!editor) return;
        
        const isCM6 = typeof editor.dispatch === 'function';
        if (isCM6 && !editor.state) return;
        if (!isCM6 && !currentSession) return;
        
        const currentCode = isCM6 ? editor.state.doc.toString() : currentSession.getValue();
        if (currentCode === lastLintedCode) return;

        const ok = await ensureCDeps();
        if (ok && currentFile === editorManager.activeFile) {
            lastLintedCode = currentCode; 
            await runLinter(currentSession, currentFile); 
        }
    }, getLintDelay());
}

const onEditorChangeText = (sourceEvent) => {
    hidePopup(); 
    hideContextMenu(); 

    if (currentFile && /\.(c|cpp|cxx|cc|h|hpp)$/i.test(currentFile.filename)) {
        triggerDebouncedLint(sourceEvent); 
        
        const settings = getSettings();
        if (settings.autoImportTrigger === 'onKeypress') {
            clearTimeout(autoImportTimeout);
            autoImportTimeout = setTimeout(runAutoImportAnalysis, 2500); 
        }
        handleEditorUpdate();
        try { refreshInputChips(); } catch (_) {}
    }
};

// Custom floating "Go to Def" popup removed — uses Acode selectionMenu instead.
const handleSelectionEnd = () => {};


const cm6GlobalListeners = {
    input: (e) => {
        if (e.target?.closest?.('.cm-content')) onEditorChangeText('CM6 Global Input');
    },
    keyup: (e) => {
        if (e.target?.closest?.('.cm-content')) onEditorChangeText('CM6 Global Keyup');
    },
    click: (e) => {
        hideContextMenu(); 
        if (e.target?.closest?.('.cm-content') && currentFile && /\.(c|cpp|cxx|cc|h|hpp)$/i.test(currentFile.filename)) {
            handleEditorUpdate();
        }
    }
};

function attachEditorChangeListener() {
    if (editorChangeListenerAttached) return;

    const editor = editorManager.editor;
    if (!editor) {
        setTimeout(attachEditorChangeListener, 500);
        return;
    }

    const isCM6 = typeof editor.dispatch === 'function';

    if (isCM6) {
        document.addEventListener('input', cm6GlobalListeners.input, { capture: true });
        document.addEventListener('keyup', cm6GlobalListeners.keyup, { capture: true });
        document.addEventListener('click', cm6GlobalListeners.click, { capture: true });
        if (typeof editor.on === 'function') editor.on('change', () => onEditorChangeText('CM6 Native Change'));
    } else {
        editor.on('change', () => onEditorChangeText('Ace Native Change'));
        editor.on('changeSelection', () => {
            if (currentFile && /\.(c|cpp|cxx|cc|h|hpp)$/i.test(currentFile.filename)) handleEditorUpdate(); 
        });
        editor.on('scroll', () => {
            hidePopup(); 
            hideContextMenu(); 
            if (currentFile && /\.(c|cpp|cxx|cc|h|hpp)$/i.test(currentFile.filename)) handleEditorUpdate(); 
        });
        if (editor.selection) {
            editor.selection.on('changeCursor', () => {
                hideContextMenu();
                if (currentFile && /\.(c|cpp|cxx|cc|h|hpp)$/i.test(currentFile.filename)) handleEditorUpdate(); 
            });
        }
    }

    document.addEventListener('mouseup', handleSelectionEnd);
    document.addEventListener('touchend', handleSelectionEnd);
    document.addEventListener('scroll', hideContextMenu, true); 

    editorChangeListenerAttached = true; 
}

const onSaveAutoImport = (file) => {
    const settings = getSettings();
    const isTargetFile = file && currentFile && file.filename === currentFile.filename;
    const isCpp = /\.(c|cpp|cxx|cc|h|hpp)$/i.test(file?.filename || '');
    if (settings.autoImportTrigger === 'onSave' && isTargetFile && isCpp) runAutoImportAnalysis(); 
};

// =======================================
// PLUGIN INITIALIZATION
// =======================================
export function initPlugin(baseUrl) {
  runButtonManager.init(); 
  initFormatter(baseUrl); 
  const settings = getSettings();
  if (settings.enableTreeSitterAnalysis) initializeTreeSitter(baseUrl); 

  // 🚀 NEW: Register LSP if CM6
  const editor = editorManager.editor;
  if (editor && typeof editor.dispatch === 'function') {
      registerClangdServer();
  }

  // Problems side button + diagnosis page
  try {
    initProblemsUI();
  } catch (e) {
    console.warn('[Problems] UI init failed:', e);
  }

  // Input chips (scanf / cin) — small non-intrusive chips
  try {
    initInputChips();
  } catch (e) {
    console.warn('[InputChips] init failed:', e);
  }
  try {
    initInlineRunOutput();
  } catch (e) {
    console.warn('[InlineRun] init failed:', e);
  }

  editorManager.on('switch-file', checkFileAndSetup);
  editorManager.on('rename-file', checkFileAndSetup);
  editorManager.on('save-file', onSaveAutoImport); 

  attachEditorChangeListener();

  try {
      editorManager.editor.commands.addCommand({
          name: "cpp_goto_definition",
          bindKey: { win: "Alt-D", mac: "Option-D" },
          exec: executeGoToDefinition
      });
  } catch (e) {
      console.warn("Could not register Go to Definition command:", e);
  }

  checkFileAndSetup(); 
  try { refreshInputChips(); } catch (_) {}
  try { registerToolsPanel(); } catch (e) { console.warn('[Tools]', e); }
  try { initAiAssistant(); } catch (e) { console.warn('[AI]', e); }
  if (DEBUGGER_FEATURE_ENABLED) {
    try { initDebuggerPanel(); } catch (e) { console.warn('[Debug]', e); }
    try { registerBreakpointGutter(); } catch (e) { console.warn('[Debug BP]', e); }
  }

  refreshLocalLibsCache();
  getCompilerInfo();

  window.__cppHostActions = {
    toggleAi: () => toggleAiPanel(),
    ...(DEBUGGER_FEATURE_ENABLED ? { toggleDebug: () => toggleDebugger() } : {}),
    openLibraries: () => import('./libraries/index.js').then((m) => m.openLibraries()).catch(console.error),
    selectBuildPreset: async () => {
      const select = acode.require('select');
      const toast = acode.require('toast');
      const { onSettingsChange } = await import('./settings.js');
      const cur = getSettings();
      const choices = Object.values(BUILD_PRESETS).map((p) => [p.id, p.label]);
      const picked = await select('Build Configuration Preset', choices, {
        hideOnSelect: true,
        default: cur.buildPreset || 'custom',
      });
      if (picked) {
        onSettingsChange('buildPreset', picked);
        toast(`Build preset: ${BUILD_PRESETS[picked]?.shortLabel || picked}`, 1600);
      }
    },
    getBadgeLabel: () => {
      const s = getSettings();
      const std = String(s.cppStandard || 'gnu++20').toUpperCase();
      const preset = BUILD_PRESETS[s.buildPreset || 'custom']?.shortLabel || 'Custom';
      return `${std} · ${preset}`;
    },
  };
  try { window.dispatchEvent(new CustomEvent('cpp-tools-settings')); } catch (_) {}
}

export function destroyPlugin() {
    runButtonManager.destroy(); 
    hideContextMenu(); 
    try { destroyProblemsUI(); } catch (_) {}
    try { unregisterToolsPanel(); } catch (_) {}
    try { destroyAiAssistant(); } catch (_) {}
    if (DEBUGGER_FEATURE_ENABLED) {
      try { destroyDebuggerPanel(); } catch (_) {}
      try { unregisterBreakpointGutter(); } catch (_) {}
    }
    try { import('./libraries/index.js').then((m) => m.destroyLibraries()).catch(() => {}); } catch (_) {}
    try { disposeFindReferences(); } catch (_) {}
    try { destroyInputChips(); } catch (_) {}
    try { destroyInlineRunOutput(); } catch (_) {}

    // 🚀 NEW: Unregister LSP
    unregisterClangdServer();

    editorManager.off('switch-file', checkFileAndSetup);
    editorManager.off('rename-file', checkFileAndSetup);
    editorManager.off('save-file', onSaveAutoImport); 

    const editor = editorManager.editor;
    const isCM6 = editor && typeof editor.dispatch === 'function';

    if (editor) {
        if (typeof editor.off === 'function') {
            editor.off('change');
            if (!isCM6) {
                editor.off('changeSelection');
                editor.off('scroll');
            }
        }
        if (!isCM6 && editor.selection && typeof editor.selection.off === 'function') {
            editor.selection.off('changeCursor');
        }
    }
    
    if (isCM6 || typeof document.removeEventListener === 'function') {
        document.removeEventListener('input', cm6GlobalListeners.input, { capture: true });
        document.removeEventListener('keyup', cm6GlobalListeners.keyup, { capture: true });
        document.removeEventListener('click', cm6GlobalListeners.click, { capture: true });
    }
    
    document.removeEventListener('mouseup', handleSelectionEnd);
    document.removeEventListener('touchend', handleSelectionEnd);
    document.removeEventListener('scroll', hideContextMenu, true); 

    editorChangeListenerAttached = false; 

    const sessionToClear = currentSession || editorManager.activeFile?.session;
    const settings = getSettings();
    if(sessionToClear && settings && settings.enableLinter !== 'disable') { 
        clearLinterState(sessionToClear);
        clearAllLogs();
    }

    cleanupRunner(); 
    removeCompleter();
    destroyFormatter(); 

    currentFile = null;
    currentSession = null;
    clearTimeout(lintTimeout);
    clearTimeout(autoImportTimeout);
}