// src/aiAssistant.js
// Side AI Assistant Panel + Inline Explain/Quick-Fix + Refactoring + Completion client

import { getSettings } from './settings.js';
import { getAllProblems } from './problemsStore.js';
import { getEffectiveStandard } from './buildPresets.js';
import { fetchAiProfiles, openAiModelsPage } from './aiSettingsPage.js';

const toast = acode.require('toast');
const confirm = acode.require('confirm');
const prompt = acode.require('prompt');

let panelEl = null;
let messagesEl = null;
let inputEl = null;
let modelSelectEl = null;
let contextBadgeEl = null;
let sendBtnEl = null;
let isOpen = false;
let isBusy = false;
let profilesCache = [];
const history = [];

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

function getActiveContext() {
  const file = editorManager?.activeFile || null;
  const editor = editorManager?.editor || null;
  const isCM6 = editor && typeof editor.dispatch === 'function';
  const code = isCM6
    ? editor.state?.doc?.toString() || ''
    : file?.session?.getValue?.() || '';
  const selection = !isCM6 && editor?.getSelectedText ? editor.getSelectedText() : '';
  const fileName = file?.filename || file?.name || 'untitled.cpp';
  const isCpp = !/\.c$/i.test(fileName);
  const standard = getEffectiveStandard(getSettings(), isCpp);

  const { files } = getAllProblems();
  const matchFile = files.find(
    (f) => f.fileName === fileName || (file?.uri && f.fileUri === file.uri)
  );
  const diagnostics = matchFile?.problems || [];
  const diagnosticText = diagnostics
    .map((d) => `Line ${(d.row | 0) + 1}: [${d.type}] ${d.text}`)
    .join('\n');

  return { file, editor, isCM6, code, selection, fileName, isCpp, standard, diagnostics, diagnosticText };
}

function applyCodeToEditor(newCode, mode = 'replaceFile') {
  const editor = editorManager?.editor;
  const file = editorManager?.activeFile;
  if (!editor || !file) {
    toast('Open a C/C++ file first', 1800);
    return false;
  }
  const isCM6 = typeof editor.dispatch === 'function';
  if (isCM6 && editor.state) {
    if (mode === 'insert') {
      const pos = editor.state.selection.main.head;
      editor.dispatch({ changes: { from: pos, insert: newCode } });
    } else if (mode === 'selection') {
      const sel = editor.state.selection.main;
      editor.dispatch({ changes: { from: sel.from, to: sel.to, insert: newCode } });
    } else {
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: newCode } });
    }
    toast('Applied to editor', 1500);
    return true;
  }

  const session = file.session;
  if (!session) return false;
  if (mode === 'insert') {
    editor.insert(newCode);
  } else if (mode === 'selection') {
    const range = editor.getSelectionRange?.();
    if (range && !range.isEmpty()) {
      session.replace(range, newCode);
    } else {
      editor.insert(newCode);
    }
  } else {
    // Preserve undo manager by replacing full document range cleanly
    const lastRow = Math.max(0, session.getLength() - 1);
    const lastCol = (session.getLine(lastRow) || '').length;
    if (window.ace?.Range) {
      session.replace(new window.ace.Range(0, 0, lastRow, lastCol), newCode);
    } else {
      session.setValue(newCode);
    }
  }
  toast('Applied to editor (Ctrl+Z to undo)', 1800);
  return true;
}

function splitMarkdownCodeSegments(text) {
  const src = String(text || '');
  const parts = [];
  const fence = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let lastIdx = 0;
  let m;
  while ((m = fence.exec(src)) !== null) {
    if (m.index > lastIdx) {
      parts.push({ type: 'text', content: src.slice(lastIdx, m.index).trim() });
    }
    parts.push({ type: 'code', lang: m[1] || 'cpp', content: m[2].trimEnd() });
    lastIdx = fence.lastIndex;
  }
  if (lastIdx < src.length) {
    parts.push({ type: 'text', content: src.slice(lastIdx).trim() });
  }
  return parts.filter((p) => p.content);
}

function appendMessage(role, text, meta = {}) {
  if (!messagesEl) return;
  const bubble = h('div', { class: `cpp-ai-msg is-${role}` });

  const header = h(
    'div',
    { class: 'cpp-ai-msg-head' },
    h('span', { text: role === 'user' ? 'You' : meta.model ? `AI · ${meta.model}` : 'AI Assistant' })
  );
  bubble.append(header);

  if (role === 'user') {
    bubble.append(h('div', { class: 'cpp-ai-msg-text', text }));
  } else {
    const segments = splitMarkdownCodeSegments(text);
    if (!segments.length) {
      bubble.append(h('div', { class: 'cpp-ai-msg-text', text: text || '(empty response)' }));
    }
    for (const seg of segments) {
      if (seg.type === 'text') {
        bubble.append(h('div', { class: 'cpp-ai-msg-text', text: seg.content }));
      } else {
        const pre = h('pre', { class: 'cpp-ai-code' }, h('code', { text: seg.content }));
        const actions = h(
          'div',
          { class: 'cpp-ai-code-actions' },
          h('button', {
            type: 'button',
            class: 'cpp-ai-mini-btn',
            text: 'Copy',
            onclick: async () => {
              try {
                await navigator.clipboard?.writeText(seg.content);
                toast('Code copied', 1200);
              } catch (_) {}
            },
          }),
          h('button', {
            type: 'button',
            class: 'cpp-ai-mini-btn',
            text: 'Insert',
            onclick: () => applyCodeToEditor(seg.content, 'insert'),
          }),
          h('button', {
            type: 'button',
            class: 'cpp-ai-mini-btn is-accent',
            text: 'Apply to File',
            onclick: async () => {
              const ok = await confirm('Apply AI Code?', 'Replace the active editor content with this AI snippet? (Undoable with Ctrl+Z)');
              if (ok) applyCodeToEditor(seg.content, 'replaceFile');
            },
          })
        );
        bubble.append(h('div', { class: 'cpp-ai-code-wrap' }, actions, pre));
      }
    }
  }

  messagesEl.append(bubble);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function currentSelectionPayload() {
  const settings = getSettings();
  const selVal = modelSelectEl?.value || '';
  if (selVal.startsWith('profile:')) {
    const id = selVal.slice('profile:'.length);
    const prof = profilesCache.find((p) => p.id === id);
    if (prof) {
      return { provider: prof.provider, profileId: prof.id, model: prof.model };
    }
  }
  if (selVal.startsWith('gemini:')) {
    return { provider: 'gemini', model: selVal.slice('gemini:'.length) };
  }
  return {
    provider: settings.aiProvider || 'gemini',
    profileId: settings.aiProfileId || '',
    model: settings.aiModel || 'gemini-4-hydrogen',
  };
}

async function refreshModelSelector() {
  if (!modelSelectEl) return;
  const settings = getSettings();
  profilesCache = await fetchAiProfiles();
  modelSelectEl.textContent = '';

  const gemModels = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];
  gemModels.forEach((m) => {
    const opt = h('option', {
      value: `gemini:${m}`,
      text: `Gemini · ${m}`,
    });
    if ((settings.aiProvider || 'gemini') === 'gemini' && (settings.aiModel || 'gemini-4-hydrogen') === m) {
      opt.selected = true;
    }
    modelSelectEl.append(opt);
  });

  profilesCache.forEach((p) => {
    const opt = h('option', {
      value: `profile:${p.id}`,
      text: `${p.label} (${p.provider}: ${p.model})`,
    });
    if (settings.aiProfileId === p.id) opt.selected = true;
    modelSelectEl.append(opt);
  });
}

function refreshContextBadge() {
  if (!contextBadgeEl) return;
  const ctx = getActiveContext();
  const diagCount = ctx.diagnostics.length;
  contextBadgeEl.textContent = `${ctx.fileName} · -std=${ctx.standard}${diagCount ? ` · ${diagCount} issue${diagCount === 1 ? '' : 's'}` : ''}`;
}

export async function callAiAssist({ task = 'chat', promptText = '', diagnostic = '', selection = '', includeHistory = true } = {}) {
  const settings = getSettings();
  if (settings.aiModeEnabled === false) {
    throw new Error('AI Mode is disabled in Settings → AI Mode & Models.');
  }
  const ctx = getActiveContext();
  const sel = currentSelectionPayload();
  const body = {
    provider: sel.provider,
    profileId: sel.profileId,
    model: sel.model,
    task,
    prompt: promptText,
    code: ctx.code,
    selection: selection || ctx.selection,
    diagnostic: diagnostic || ctx.diagnosticText,
    fileName: ctx.fileName,
    standard: ctx.standard,
    systemPrompt: settings.aiSystemPrompt || '',
    history: includeHistory ? history.slice(-6) : [],
  };

  const resp = await fetch('/api/ai/assist', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await resp.json();
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || 'AI request failed');
  }
  return data;
}

async function runPanelPrompt(promptText, task = 'chat', diagnostic = '') {
  if (isBusy) return;
  if (!promptText && !diagnostic) return;
  const settings = getSettings();
  if (settings.aiModeEnabled === false) {
    toast('Enable AI Mode in Settings first', 2200);
    return;
  }

  isBusy = true;
  if (sendBtnEl) {
    sendBtnEl.disabled = true;
    sendBtnEl.textContent = 'Thinking…';
  }
  refreshContextBadge();
  const displayLabel = promptText || (task === 'explain_error' ? `Explain error: ${diagnostic}` : `Fix error: ${diagnostic}`);
  appendMessage('user', displayLabel);
  history.push({ role: 'user', text: displayLabel });

  try {
    const res = await callAiAssist({ task, promptText, diagnostic });
    appendMessage('assistant', res.text, { model: res.model });
    history.push({ role: 'model', text: res.text });
  } catch (err) {
    appendMessage('error', err.message || 'AI error');
  } finally {
    isBusy = false;
    if (sendBtnEl) {
      sendBtnEl.disabled = false;
      sendBtnEl.textContent = 'Ask AI';
    }
  }
}

function buildPanel() {
  if (panelEl) return panelEl;

  modelSelectEl = h('select', { class: 'cpp-ai-model-select', 'aria-label': 'Select AI model' });
  contextBadgeEl = h('div', { class: 'cpp-ai-ctx-badge' });
  messagesEl = h('div', { class: 'cpp-ai-messages' });
  inputEl = h('textarea', {
    class: 'cpp-ai-input',
    rows: '2',
    placeholder: 'Ask about C/C++ errors, algorithms, C++20 features, or request a patch…',
  });
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const q = inputEl.value.trim();
      if (q) {
        inputEl.value = '';
        runPanelPrompt(q, 'chat');
      }
    }
  });

  sendBtnEl = h('button', {
    type: 'button',
    class: 'cpp-ai-btn is-primary',
    text: 'Ask AI',
    onclick: () => {
      const q = inputEl.value.trim();
      if (!q) return;
      inputEl.value = '';
      runPanelPrompt(q, 'chat');
    },
  });

  const quickBar = h(
    'div',
    { class: 'cpp-ai-quick-bar' },
    h('button', {
      type: 'button',
      class: 'cpp-ai-chip',
      text: 'Explain File',
      onclick: () => runPanelPrompt('Explain what this C/C++ file does and note any potential edge cases or bugs.', 'chat'),
    }),
    h('button', {
      type: 'button',
      class: 'cpp-ai-chip',
      text: 'Fix All Errors',
      onclick: () => runPanelPrompt('Fix all compiler diagnostics and return the corrected file.', 'quick_fix'),
    }),
    h('button', {
      type: 'button',
      class: 'cpp-ai-chip',
      text: 'Modernize C++20',
      onclick: () => runPanelPrompt('Refactor this code cleanly using modern C++20 best practices.', 'refactor'),
    }),
    h('button', {
      type: 'button',
      class: 'cpp-ai-chip',
      text: 'Generate Tests',
      onclick: () => runPanelPrompt('Write concise unit test cases (assert or doctest) for the functions in this file.', 'chat'),
    })
  );

  panelEl = h(
    'aside',
    { class: 'cpp-ai-drawer', hidden: true, 'aria-label': 'AI Assistant' },
    h(
      'div',
      { class: 'cpp-ai-header' },
      h('div', { class: 'cpp-ai-title', text: 'C/C++ AI Assistant' }),
      h(
        'div',
        { class: 'cpp-ai-head-actions' },
        h('button', {
          type: 'button',
          class: 'cpp-ai-icon-btn',
          title: 'Manage Custom Models',
          text: 'Models',
          onclick: () => openAiModelsPage(() => refreshModelSelector()),
        }),
        h('button', {
          type: 'button',
          class: 'cpp-ai-icon-btn',
          title: 'Clear chat',
          text: 'Clear',
          onclick: () => {
            history.length = 0;
            if (messagesEl) messagesEl.textContent = '';
          },
        }),
        h('button', {
          type: 'button',
          class: 'cpp-ai-icon-btn',
          title: 'Close AI panel',
          text: '✕',
          onclick: () => closeAiPanel(),
        })
      )
    ),
    h('div', { class: 'cpp-ai-subbar' }, modelSelectEl, contextBadgeEl),
    quickBar,
    messagesEl,
    h(
      'div',
      { class: 'cpp-ai-composer' },
      inputEl,
      h('div', { class: 'cpp-ai-composer-foot' }, sendBtnEl)
    )
  );

  const hostApp = document.getElementById('app') || document.body;
  hostApp.append(panelEl);
  return panelEl;
}

export async function openAiPanel() {
  const settings = getSettings();
  if (settings.aiModeEnabled === false) {
    toast('AI Mode is disabled in Settings', 2000);
    return;
  }
  if (settings.aiSidePanel === false) {
    toast('Side AI panel is toggled off in Settings → AI Mode', 2000);
    return;
  }
  buildPanel();
  isOpen = true;
  panelEl.hidden = false;
  refreshContextBadge();
  await refreshModelSelector();
}

export function closeAiPanel() {
  isOpen = false;
  if (panelEl) panelEl.hidden = true;
}

export function toggleAiPanel() {
  if (isOpen) closeAiPanel();
  else openAiPanel();
}

export async function explainDiagnostic(diagnosticText) {
  await openAiPanel();
  await runPanelPrompt('', 'explain_error', diagnosticText);
}

export async function quickFixDiagnostic(diagnosticText) {
  await openAiPanel();
  await runPanelPrompt('Provide the corrected source code to resolve this error.', 'quick_fix', diagnosticText);
}

export async function refactorSelection() {
  const settings = getSettings();
  if (settings.aiModeEnabled === false || settings.aiCodeCompletion === false) {
    toast('AI refactoring is disabled in Settings → AI Mode', 2000);
    return;
  }
  const instruction = await prompt(
    'AI Refactor instruction (optional)',
    'Improve safety, clarity, and modern C++20 style',
    'text'
  );
  if (instruction == null) return;
  await openAiPanel();
  await runPanelPrompt(instruction, 'refactor');
}

export async function fetchAiCompletions(prefix, contextSnippet, fileName) {
  const settings = getSettings();
  if (settings.aiModeEnabled === false || settings.aiCodeCompletion === false) return [];
  try {
    const res = await callAiAssist({
      task: 'complete',
      promptText: `Complete near prefix "${prefix}":\n${contextSnippet}`,
      includeHistory: false,
    });
    const raw = (res.code || res.text || '').trim();
    if (!raw) return [];
    const lines = raw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('```'))
      .slice(0, 3);
    return lines.map((line, i) => ({
      caption: line.length > 48 ? line.slice(0, 45) + '…' : line,
      value: line,
      meta: `AI (${res.model || 'gemini'})`,
      score: 950 - i * 10,
    }));
  } catch (_) {
    return [];
  }
}

export function initAiAssistant() {
  buildPanel();
  window.addEventListener('cpp-tools-settings', () => {
    refreshContextBadge();
    refreshModelSelector();
  });
  try {
    editorManager?.on?.('switch-file', () => {
      if (isOpen) refreshContextBadge();
    });
  } catch (_) {}
}

export function destroyAiAssistant() {
  closeAiPanel();
  if (panelEl) {
    try { panelEl.remove(); } catch (_) {}
    panelEl = null;
  }
}
