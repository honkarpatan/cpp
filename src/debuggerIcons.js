// src/debuggerIcons.js
// Crisp VS Code / pydbg style SVG icons for the C/C++ Debugger (side panel, bottom panel, side button).

export const DBG_BUG_SVG = `<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 5.2V4.3a2.5 2.5 0 0 1 5 0v.9"/><rect x="4.5" y="5.2" width="7" height="7.3" rx="3.4"/><path d="M8 5.2v7.3"/><path d="M4.5 7.5H2.3M13.7 7.5h-2.2M4.7 10.4l-2 1.1M11.3 10.4l2 1.1M4.9 5.5 3.1 4M11.1 5.5 12.9 4"/></svg>`;

export const DBG_PLAY_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M4 2.8v10.4a.5.5 0 0 0 .77.42l8.1-5.2a.5.5 0 0 0 0-.84l-8.1-5.2A.5.5 0 0 0 4 2.8Z"/></svg>`;

export const DBG_CONTINUE_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="2.5" y="3" width="2" height="10" rx=".6"/><path d="M6.2 3.2v9.6a.45.45 0 0 0 .7.38l6.8-4.8a.45.45 0 0 0 0-.76l-6.8-4.8a.45.45 0 0 0-.7.38Z"/></svg>`;

export const DBG_STEP_OVER_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.2a4.8 4.8 0 0 1 9.2-1.4"/><path d="M12.8 3.6v3.4H9.4"/><circle cx="8" cy="12.2" r="1.5" fill="currentColor" stroke="none"/></svg>`;

export const DBG_STEP_INTO_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2v6.9"/><path d="M5.1 6.5 8 9.4l2.9-2.9"/><circle cx="8" cy="12.6" r="1.5" fill="currentColor" stroke="none"/></svg>`;

export const DBG_STEP_OUT_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 9.5V2.6"/><path d="M5.1 5.2 8 2.3l2.9 2.9"/><circle cx="8" cy="12.6" r="1.5" fill="currentColor" stroke="none"/></svg>`;

export const DBG_RESTART_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.9 6.3A5.2 5.2 0 1 0 13 9.7"/><path d="M13.2 2.9v3.6H9.6"/></svg>`;

export const DBG_STOP_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><rect x="3.2" y="3.2" width="9.6" height="9.6" rx="1.4"/></svg>`;

export const DBG_BP_SVG = `<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><circle cx="8" cy="8" r="4.5"/></svg>`;

export const DBG_CLOSE_SVG = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;

export const DBG_EXPAND_SVG = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10l4-4 4 4"/></svg>`;

export const DBG_COLLAPSE_SVG = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>`;

export const DBG_PLUS_SVG = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>`;

export const DBG_TRASH_SVG = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M5.2 4.5l.5 8.5h4.6l.5-8.5"/></svg>`;

export const DBG_SIDEBAR_SVG = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.4"/><path d="M6.2 2.5v11"/></svg>`;

let iconRegistered = false;

export function registerDebuggerAcodeIcon() {
  if (iconRegistered) return 'cpp-debug-icon';
  try {
    if (typeof acode?.addIcon === 'function') {
      const dataUrl = `data:image/svg+xml;utf8,${encodeURIComponent(DBG_BUG_SVG)}`;
      acode.addIcon('cpp-debug-icon', dataUrl, { monochrome: true });
      iconRegistered = true;
    }
  } catch (e) {
    console.warn('[CppDbg] addIcon failed:', e);
  }
  return 'cpp-debug-icon';
}
