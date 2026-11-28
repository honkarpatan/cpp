// src/executorDebugger.js
// Native Acode Android / Termux / Alpine debugger driver.
// Phase 1: Compiles & prepares debug target via fast one-shot Executor (`sh -c`).
// Phase 2: Hosts the persistent `lldb` / `gdb` process inside Acode's persistent Terminal PTY
//          (`acode.require('terminal')`), restoring focus to the editor tab and reading
//          `$WORK/out.log` non-blockingly via `Executor` so background processes are never
//          killed between steps and FIFO `open()` can never deadlock.

import { executeCommand } from './terminalManager.js';
import { shellEscape, toBase64 } from './virtualWorkspace.js';

const sessions = new Map();
let debugTerminalId = null;

function shRun(scriptLines) {
  const b64 = toBase64(scriptLines.join('\n'));
  return executeCommand(`echo '${shellEscape(b64)}' | base64 -d | sh`, true);
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getTerminalApi() {
  try {
    return acode.require('terminal') || null;
  } catch (_) {
    return null;
  }
}

function restoreActiveEditorTab(prevFile) {
  if (!prevFile || typeof prevFile.makeActive !== 'function') return;
  try { prevFile.makeActive(); } catch (_) {}
  setTimeout(() => {
    try {
      if (window.editorManager?.activeFile !== prevFile) {
        prevFile.makeActive();
      }
    } catch (_) {}
  }, 160);
  setTimeout(() => {
    try {
      if (window.editorManager?.activeFile !== prevFile) {
        prevFile.makeActive();
      }
    } catch (_) {}
  }, 420);
}

async function getOrCreateDebugTerminal(prevFile) {
  const terminal = getTerminalApi();
  if (!terminal || typeof terminal.createServer !== 'function' || typeof terminal.write !== 'function') {
    return null;
  }

  if (debugTerminalId && typeof terminal.get === 'function' && terminal.get(debugTerminalId)) {
    return { terminal, id: debugTerminalId, created: false };
  }

  try {
    const all = terminal.getAll?.();
    if (all && typeof all.entries === 'function') {
      for (const [id, info] of all.entries()) {
        if (info && info.name === 'C/C++ Debug' && terminal.get(id)) {
          debugTerminalId = id;
          return { terminal, id, created: false };
        }
      }
    }
  } catch (_) {}

  const term = await terminal.createServer({ name: 'C/C++ Debug' });
  if (!term?.id) return null;
  debugTerminalId = term.id;
  restoreActiveEditorTab(prevFile);
  await sleepMs(450);
  restoreActiveEditorTab(prevFile);
  return { terminal, id: term.id, created: true };
}

export async function probeExecutorCompilerInfo() {
  const out = await shRun([
    'echo "GCC=$(gcc -dumpfullversion -dumpversion 2>/dev/null || true)"',
    'echo "GPP=$(g++ -dumpfullversion -dumpversion 2>/dev/null || true)"',
    'echo "CLANG=$(command -v clang >/dev/null 2>&1 && clang --version 2>/dev/null | head -n 1 || true)"',
    'echo "CLANGPP=$(command -v clang++ >/dev/null 2>&1 && echo 1 || echo 0)"',
    'DAP_BIN=""',
    'for b in lldb-dap lldb-dap-19 lldb-dap-18 lldb-vscode lldb-vscode-17 lldb-vscode-16 lldb-vscode-15 lldb-vscode-14 /usr/lib/llvm-*/bin/lldb-dap /usr/lib/llvm-*/bin/lldb-vscode; do',
    '  if command -v "$b" >/dev/null 2>&1 || [ -x "$b" ]; then DAP_BIN="$b"; break; fi',
    'done',
    'echo "LLDB_DAP_BIN=$DAP_BIN"',
    'echo "LLDB=$(command -v lldb >/dev/null 2>&1 && lldb --version 2>/dev/null | head -n 1 || true)"',
    'echo "GDB=$(command -v gdb >/dev/null 2>&1 && gdb --version 2>/dev/null | head -n 1 || true)"',
  ]);

  const kv = {};
  for (const line of String(out || '').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) kv[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }

  const gccVersion = kv.GCC || '';
  const gppVersion = kv.GPP || '';
  const gppMajor = parseInt(gppVersion.split('.')[0] || '0', 10) || 0;
  const clangVersion = kv.CLANG || '';
  const lldbDapBin = kv.LLDB_DAP_BIN || '';
  const lldbVersion = kv.LLDB || '';
  const gdbVersion = kv.GDB || '';
  const lldbAvailable = Boolean(lldbVersion);
  const lldbDapAvailable = Boolean(lldbDapBin);
  const gdbAvailable = Boolean(gdbVersion);

  return {
    ok: true,
    gccAvailable: Boolean(gccVersion),
    gccVersion,
    gppAvailable: Boolean(gppVersion),
    gppVersion,
    gppMajor,
    clangAvailable: Boolean(clangVersion),
    clangppAvailable: kv.CLANGPP === '1',
    clangVersion,
    supportsCpp20: gppMajor >= 10 || Boolean(clangVersion),
    supportsStdFormat: gppMajor >= 13,
    stdFormatNote:
      gppMajor > 0 && gppMajor < 13
        ? `GCC ${gppVersion} supports -std=c++20 language features, but libstdc++ only ships <format> / std::format starting in GCC 13+. Install {fmt} from Libraries as a drop-in alternative.`
        : '',
    lldbDapAvailable,
    lldbDapBin,
    lldbDapVersion: lldbDapBin ? lldbVersion : '',
    lldbAvailable,
    lldbVersion,
    gdbAvailable,
    gdbVersion,
    preferredDebugger: lldbAvailable ? 'lldb' : lldbDapAvailable ? 'lldb-dap' : gdbAvailable ? 'gdb' : 'none',
    installHints: {
      termux: 'pkg install lldb lldb-dap',
      alpine: 'apk add lldb',
      debian: 'apt-get install -y lldb',
    },
  };
}

function stripLldbNoise(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/^(?:\(lldb\)\s*)*help\s+__acode_(?:done|sep)_\d+__.*(?:\n)?/gm, '')
    .replace(/^(?:\(lldb\)\s*)*error:\s*['"]__acode_(?:done|sep)_\d+__['"] is not a known command\.?(?:\n)?/gm, '')
    .replace(/^(?:\(lldb\)\s*)*Try 'help' to see a current list of commands\.?(?:\n)?/gm, '')
    .replace(/^(?:\(lldb\)\s*)*Try 'apropos __acode_(?:done|sep)_\d+__'[^\n]*(?:\n)?/gm, '')
    .replace(/^(?:\(lldb\)\s*)*Try 'type lookup __acode_(?:done|sep)_\d+__'[^\n]*(?:\n)?/gm, '')
    .replace(/^Traceback \(most recent call last\):[\s\S]*?ModuleNotFoundError: No module named '(?:lldb\.embedded_interpreter|lsb_release)'(?:\n)?/gm, '')
    .replace(/^\(lldb\)\s*$/gm, '')
    .trim();
}

function basenameOf(p) {
  const s = String(p || '');
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(idx + 1) : s;
}

function parseLldbFrames(btText, fallbackFile) {
  const frames = [];
  const seen = new Set();
  for (const line of String(btText || '').split(/\r?\n/)) {
    const m = /frame #(\d+):\s+\S+\s+[^`]+`([^\n]+?)\s+at\s+([^:\s]+):(\d+)(?::\d+)?/.exec(line);
    if (m) {
      const level = parseInt(m[1], 10);
      if (seen.has(level)) continue;
      seen.add(level);
      frames.push({
        level,
        func: m[2].trim(),
        file: basenameOf(m[3]),
        line: parseInt(m[4], 10),
      });
    }
  }
  if (!frames.length) {
    const m2 = /at\s+([^:\s]+):(\d+)/.exec(String(btText || ''));
    if (m2) {
      frames.push({ level: 0, func: 'main', file: basenameOf(m2[1]) || fallbackFile, line: parseInt(m2[2], 10) });
    }
  }
  return frames;
}

function parseLldbLocals(varText) {
  const locals = [];
  const seen = new Set();
  for (const rawLine of String(varText || '').split(/\r?\n/)) {
    const line = rawLine.replace(/^(?:\(lldb\)\s*)+/, '').trim();
    const m = /^\(([^)]+)\)\s+([a-zA-Z_][\w]*)\s*=\s*(.+)$/.exec(line);
    if (m && !seen.has(m[2])) {
      seen.add(m[2]);
      locals.push({ type: m[1].trim(), name: m[2].trim(), value: m[3].trim() });
    }
  }
  return locals;
}

function parseMiTupleList(text) {
  const out = [];
  const frameRe = /frame=\{([^}]*)\}/g;
  let m;
  while ((m = frameRe.exec(text)) !== null) {
    const inner = m[1];
    const obj = {};
    const kv = /(\w+)="([^"]*)"/g;
    let k;
    while ((k = kv.exec(inner)) !== null) obj[k[1]] = k[2];
    out.push(obj);
  }
  return out;
}

function parseMiLocals(text) {
  const out = [];
  const itemRe = /\{name="([^"]*)"(?:,arg="[^"]*")?(?:,type="([^"]*)")?(?:,value="([^"]*)")?\}/g;
  let m;
  while ((m = itemRe.exec(text)) !== null) {
    out.push({ name: m[1], type: m[2] || '', value: m[3] ?? '' });
  }
  return out;
}

function sanitizeFlags(str) {
  return String(str || '')
    .split(/\s+/)
    .filter((f) => /^[a-zA-Z0-9_./=+:,@-]+$/.test(f) && !/^-O[123s]|^-s$/.test(f))
    .join(' ');
}

function sanitizeFileName(name) {
  const base = basenameOf(name || 'main.cpp').replace(/[^a-zA-Z0-9._+-]/g, '_');
  return base || 'main.cpp';
}

async function readOutSize(workDir) {
  const work = shellEscape(workDir);
  const raw = await shRun([
    `SZ=$(wc -c < '${work}/out.log' 2>/dev/null || echo 0)`,
    'SZ=$(echo "$SZ" | tr -dc "0-9")',
    'echo "__SIZE__=${SZ:-0}"',
  ]);
  const m = /__SIZE__=(\d+)/.exec(String(raw || ''));
  return m ? parseInt(m[1], 10) : 0;
}

async function readOutSlice(workDir, fromByte) {
  const work = shellEscape(workDir);
  const raw = await shRun([
    `WORK='${work}'`,
    'EXITED=0',
    '[ -f "$WORK/dbg.exited" ] && EXITED=1',
    'SZ=$(wc -c < "$WORK/out.log" 2>/dev/null || echo 0)',
    'SZ=$(echo "$SZ" | tr -dc "0-9")',
    '[ -z "$SZ" ] && SZ=0',
    'echo "__SIZE__=$SZ"',
    'echo "__EXITED__=$EXITED"',
    'echo "__DATA__"',
    `tail -c +${Math.max(1, fromByte)} "$WORK/out.log" 2>/dev/null || true`,
  ]);
  const s = String(raw || '');
  const szM = /__SIZE__=(\d+)/.exec(s);
  const exM = /__EXITED__=(\d)/.exec(s);
  const idx = s.indexOf('__DATA__\n');
  const data = idx >= 0 ? s.slice(idx + '__DATA__\n'.length) : s;
  return {
    size: szM ? parseInt(szM[1], 10) : 0,
    exited: exM ? exM[1] === '1' : false,
    data,
  };
}

async function pollUntilMatch(sess, fromByte, matchRe, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let latest = { size: fromByte - 1, exited: false, data: '' };
  while (Date.now() < deadline) {
    latest = await readOutSlice(sess.workDir, fromByte);
    const normalized = latest.data.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (matchRe.test(normalized)) {
      // Tiny settle so trailing lines flush into out.log
      await sleepMs(110);
      latest = await readOutSlice(sess.workDir, fromByte);
      break;
    }
    if (latest.exited) {
      await sleepMs(80);
      latest = await readOutSlice(sess.workDir, fromByte);
      break;
    }
    await sleepMs(160);
  }
  sess.lastOffset = Math.max(sess.lastOffset, latest.size);
  if (latest.exited) sess.closed = true;
  return {
    exited: latest.exited,
    raw: sess.backend === 'lldb' ? stripLldbNoise(latest.data) : latest.data.replace(/\r\n/g, '\n').trim(),
    rawUntrimmed: latest.data.replace(/\r\n/g, '\n'),
  };
}

async function writeToSessionDebugger(sess, lines) {
  const text = lines.join('\r') + '\r';
  if (sess.mode === 'terminal') {
    const terminal = getTerminalApi();
    if (!terminal || !terminal.get?.(sess.termId)) {
      throw new Error('Debug terminal closed');
    }
    terminal.write(sess.termId, text);
    return;
  }

  // Fallback FIFO mode (non-Acode headless tests where Executor preserves background jobs)
  const payload = lines.join('\n') + '\n';
  const payloadB64 = toBase64(payload);
  const work = shellEscape(sess.workDir);
  const check = await shRun([
    `WORK='${work}'`,
    'if [ ! -p "$WORK/in.fifo" ] || [ ! -f "$WORK/dbg.pid" ] || ! kill -0 "$(cat "$WORK/dbg.pid" 2>/dev/null)" 2>/dev/null; then',
    '  echo "__DBG_DEAD__"',
    '  exit 0',
    'fi',
    `echo '${payloadB64}' | base64 -d > "$WORK/in.fifo"`,
    'echo "__WROTE__"',
  ]);
  if (String(check || '').includes('__DBG_DEAD__')) {
    sess.closed = true;
    throw new Error('Debugger process exited unexpectedly');
  }
}

async function runDebuggerCommand(sess, cmds, { isExec = false, timeoutMs = 10000 } = {}) {
  const tok = ++sess.token;
  const sentinel = `__acode_done_${tok}__`;
  const cmdList = Array.isArray(cmds) ? cmds : [cmds];
  const curSize = await readOutSize(sess.workDir);
  const fromByte = curSize + 1;

  let sendLines;
  let waitRe;
  if (sess.backend === 'lldb') {
    sendLines = isExec ? cmdList : [...cmdList, `help ${sentinel}`];
    waitRe = isExec
      ? /Process \d+ (?:stopped|exited with status)|error:\s*(?:'A' packet|invalid thread|process launch failed|could not)/i
      : new RegExp(`['"]${sentinel}['"] is not a known command|apropos ${sentinel}`, 'i');
  } else {
    sendLines = isExec
      ? cmdList.map((c) => `${tok}${c}`)
      : [...cmdList.map((c) => `${tok}${c}`), `${tok}-gdb-version`];
    waitRe = isExec
      ? new RegExp(`\\*stopped|\\^error`, 'i')
      : new RegExp(`${tok}\\^(done|error|exit)`, 'i');
  }

  await writeToSessionDebugger(sess, sendLines);
  const res = await pollUntilMatch(sess, fromByte, waitRe, timeoutMs);
  if (res.raw) sess.output = (sess.output + '\n' + res.raw).slice(-32000);
  return res;
}

async function inspectExecutorState(sess, lastRaw = '') {
  if (sess.closed || /exited with status|\*stopped,reason="exited/i.test(lastRaw)) {
    return {
      stopped: true,
      exited: true,
      backend: sess.backend,
      frames: [],
      locals: [],
      output: lastRaw || sess.output,
    };
  }

  if (sess.backend === 'lldb') {
    const res = await runDebuggerCommand(sess, ['bt 15', 'frame variable'], {
      isExec: false,
      timeoutMs: 9000,
    });
    const frames = parseLldbFrames(res.raw + '\n' + lastRaw, sess.mainFileName);
    const locals = parseLldbLocals(res.raw);
    const top = frames[0] || {};
    return {
      stopped: true,
      exited: false,
      backend: 'lldb',
      line: top.line || null,
      file: top.file || sess.mainFileName,
      func: top.func || '',
      frames,
      locals,
      output: lastRaw || res.raw || sess.output,
    };
  }

  const framesRes = await runDebuggerCommand(sess, '-stack-list-frames', { isExec: false });
  const varsRes = await runDebuggerCommand(sess, '-stack-list-variables --all-values', { isExec: false });
  const frames = parseMiTupleList(framesRes.raw);
  const locals = parseMiLocals(varsRes.raw);
  const top = frames[0] || {};
  return {
    stopped: true,
    exited: false,
    backend: 'gdb',
    line: top.line ? parseInt(top.line, 10) : null,
    file: top.file || sess.mainFileName,
    func: top.func || '',
    frames,
    locals,
    output: lastRaw || sess.output,
  };
}

export async function startExecutorDebugSession(payload) {
  const prevFile = window.editorManager?.activeFile || null;
  const id = Math.random().toString(16).slice(2, 10) + Date.now().toString(16).slice(-4);
  const workDir = `/tmp/acode_cpp_ws/dbg_${id}`;
  const mainFileName = sanitizeFileName(payload.mainFileName || 'main.cpp');
  const isCpp = Boolean(payload.isCpp || /\.(cpp|cxx|cc|c\+\+|hpp)$/i.test(mainFileName));
  const standard = String(payload.standard || (isCpp ? 'gnu++20' : 'gnu11')).replace(/[^a-zA-Z0-9+_-]/g, '');
  const extraFlags = sanitizeFlags(payload.extraFlags || '-Wall -Wextra');
  const requestedBackend = ['auto', 'lldb-dap', 'lldb', 'gdb'].includes(payload.backend) ? payload.backend : 'auto';
  const bps = (Array.isArray(payload.breakpoints) ? payload.breakpoints : [])
    .map((n) => parseInt(n, 10))
    .filter((n) => n > 0);

  const fileLines = [];
  const written = [];
  for (const [rawName, content] of Object.entries(payload.fileContents || {})) {
    const safeName = sanitizeFileName(rawName);
    written.push(safeName);
    fileLines.push(`echo '${toBase64(String(content ?? ''))}' | base64 -d > '${shellEscape(safeName)}'`);
  }
  const extraSources = written
    .filter((f) => f !== mainFileName && (isCpp ? /\.(cpp|cc|cxx)$/i.test(f) : /\.c$/i.test(f)))
    .map((f) => `'${shellEscape(f)}'`)
    .join(' ');

  const prefCheck =
    requestedBackend === 'gdb'
      ? 'if command -v gdb >/dev/null 2>&1; then DBG=gdb; fi'
      : requestedBackend === 'lldb' || requestedBackend === 'lldb-dap'
        ? 'if command -v lldb >/dev/null 2>&1; then DBG=lldb; fi'
        : 'if command -v lldb >/dev/null 2>&1; then DBG=lldb; elif command -v gdb >/dev/null 2>&1; then DBG=gdb; fi';

  const lldbInit = [
    'settings set auto-confirm true',
    'settings set target.disable-aslr false',
    'settings set interpreter.prompt-on-quit false',
    ...(bps.length > 0
      ? bps.map((ln) => `breakpoint set --file ${mainFileName} --line ${ln}`)
      : ['breakpoint set --name main']),
    'process launch',
  ].join('\n') + '\n';

  const gdbInit = [
    ...(bps.length > 0 ? bps.map((ln) => `-break-insert ${mainFileName}:${ln}`) : ['-break-insert main']),
    '-exec-run',
  ].join('\n') + '\n';

  const setupOut = await shRun([
    `WORK='${shellEscape(workDir)}'`,
    'mkdir -p "$WORK" || { echo "__ERR__mkdir failed"; exit 1; }',
    'cd "$WORK" || exit 1',
    ...fileLines,
    `echo '${toBase64(lldbInit)}' | base64 -d > "$WORK/init.lldb"`,
    `echo '${toBase64(gdbInit)}' | base64 -d > "$WORK/init.gdb"`,
    ': > "$WORK/out.log"',
    'rm -f "$WORK/dbg.exited"',
    'DBG="none"',
    prefCheck,
    'echo "__DBG_BIN__=$DBG"',
    isCpp
      ? 'if [ "$DBG" = "lldb" ] && command -v clang++ >/dev/null 2>&1; then COMP=clang++; else COMP=g++; fi'
      : 'if [ "$DBG" = "lldb" ] && command -v clang >/dev/null 2>&1; then COMP=clang; else COMP=gcc; fi',
    'command -v "$COMP" >/dev/null 2>&1 || COMP=' + (isCpp ? 'clang++' : 'clang'),
    'command -v "$COMP" >/dev/null 2>&1 || COMP=' + (isCpp ? 'c++' : 'cc'),
    `CMD="$COMP -std=${standard} -g -gdwarf-4 -O0 ${extraFlags} -I. '${shellEscape(mainFileName)}' ${extraSources} -o ./debug_target -lm"`,
    'echo "__COMPILE_CMD__=$CMD"',
    `COMPILE_OUT=$($COMP -std=${standard} -g -gdwarf-4 -O0 ${extraFlags} -I. '${shellEscape(mainFileName)}' ${extraSources} -o ./debug_target -lm 2>&1)`,
    'RC=$?',
    'if [ $RC -ne 0 ]; then',
    '  echo "__COMPILE_FAIL__"',
    '  printf "%s\\n" "$COMPILE_OUT"',
    '  exit 0',
    'fi',
    'echo "__COMPILE_OK__"',
    'if [ "$DBG" = "none" ]; then',
    '  echo "__NO_DEBUGGER__"',
    '  exit 0',
    'fi',
    'echo "__READY_TO_LAUNCH__=$DBG"',
  ]);

  const rawText = String(setupOut || '');
  const cmdMatch = /__COMPILE_CMD__=(.*)/.exec(rawText);
  const compileCommand = cmdMatch ? cmdMatch[1].trim() : '';

  if (rawText.includes('__COMPILE_FAIL__')) {
    const compileOutput = rawText.split('__COMPILE_FAIL__')[1]?.trim() || 'Compilation failed';
    return { ok: false, compiled: false, compileCommand, compileOutput };
  }

  if (!rawText.includes('__COMPILE_OK__')) {
    return {
      ok: false,
      compiled: false,
      compileCommand,
      compileOutput: rawText || 'Failed to run compiler via Acode Executor',
    };
  }

  if (rawText.includes('__NO_DEBUGGER__') || !rawText.includes('__READY_TO_LAUNCH__=')) {
    return {
      ok: true,
      compiled: true,
      debuggerAvailable: false,
      gdbAvailable: false,
      lldbDapAvailable: false,
      lldbAvailable: false,
      requestedBackend,
      compileCommand,
      installCommands: {
        termux: 'pkg install lldb lldb-dap',
        alpine: 'apk add lldb',
        debian: 'apt-get install -y lldb',
      },
      message:
        'Debug binary compiled cleanly with -g -gdwarf-4 -O0, but neither lldb nor gdb is installed.\n' +
        '• Alpine Linux (Acode): apk add lldb\n' +
        '• Termux / Android: pkg install lldb lldb-dap',
    };
  }

  const readyMatch = /__READY_TO_LAUNCH__=(lldb|gdb)/.exec(rawText);
  const backend = readyMatch ? readyMatch[1] : 'lldb';

  // Ensure any old session is cleaned up first
  for (const oldId of Array.from(sessions.keys())) {
    try { await runExecutorDebugCommand({ sessionId: oldId, action: 'stop' }); } catch (_) {}
  }

  const termHandle = await getOrCreateDebugTerminal(prevFile);
  let mode = 'terminal';
  let termId = termHandle?.id || null;

  if (mode === 'terminal' && termId) {
    // Launch persistent debugger inside Acode's interactive Alpine terminal PTY
    const work = shellEscape(workDir);
    const launchCmd =
      backend === 'lldb'
        ? `rm -f '${work}/dbg.exited'; : > '${work}/out.log'; lldb --no-use-colors -s '${work}/init.lldb' '${work}/debug_target' > '${work}/out.log' 2>&1; touch '${work}/dbg.exited'`
        : `rm -f '${work}/dbg.exited'; : > '${work}/out.log'; gdb --interpreter=mi2 -q -x '${work}/init.gdb' '${work}/debug_target' > '${work}/out.log' 2>&1; touch '${work}/dbg.exited'`;

    termHandle.terminal.write(termId, launchCmd + '\r');
    restoreActiveEditorTab(prevFile);
  } else {
    // Headless fallback if Acode terminal API is absent
    mode = 'fifo';
    const work = shellEscape(workDir);
    await shRun([
      `WORK='${work}'`,
      'rm -f "$WORK/in.fifo" "$WORK/dbg.exited"',
      'mkfifo "$WORK/in.fifo"',
      ': > "$WORK/out.log"',
      'sleep 3600 > "$WORK/in.fifo" </dev/null 2>/dev/null &',
      'echo $! > "$WORK/hold.pid"',
      backend === 'lldb'
        ? '(lldb --no-use-colors -s "$WORK/init.lldb" "$WORK/debug_target" < "$WORK/in.fifo" > "$WORK/out.log" 2>&1; touch "$WORK/dbg.exited") </dev/null >/dev/null 2>&1 &'
        : '(gdb --interpreter=mi2 -q -x "$WORK/init.gdb" "$WORK/debug_target" < "$WORK/in.fifo" > "$WORK/out.log" 2>&1; touch "$WORK/dbg.exited") </dev/null >/dev/null 2>&1 &',
      'echo $! > "$WORK/dbg.pid"',
    ]);
  }

  const sess = {
    id,
    workDir,
    backend,
    mode,
    termId,
    mainFileName,
    token: 0,
    lastOffset: 0,
    closed: false,
    output: '',
    breakpoints: new Set(bps),
  };
  sessions.set(id, sess);

  const launchWaitRe =
    backend === 'lldb'
      ? /Process \d+ (?:stopped|exited with status)|error:\s*(?:'A' packet|process launch failed|unable to find|could not)/i
      : /\*stopped|\^error/i;

  const launchRes = await pollUntilMatch(sess, 1, launchWaitRe, 12000);
  if (launchRes.raw) sess.output = launchRes.raw.slice(-32000);

  if (!launchRes.raw && mode === 'terminal') {
    // Check if terminal wasn't ready or command failed to write
    const check = await readOutSlice(workDir, 1);
    if (!check.data.trim()) {
      return {
        ok: false,
        compiled: true,
        compileCommand,
        error: 'Debugger did not emit output in C/C++ Debug terminal. Check that lldb runs inside Acode terminal (`lldb --version`).',
      };
    }
  }

  const state = await inspectExecutorState(sess, launchRes.raw);
  restoreActiveEditorTab(prevFile);
  return {
    ok: true,
    sessionId: id,
    compiled: true,
    debuggerAvailable: true,
    backend,
    compileCommand,
    state,
  };
}

export async function runExecutorDebugCommand(payload) {
  const sess = sessions.get(String(payload.sessionId || ''));
  if (!sess) throw new Error('Debug session not found');
  const action = String(payload.action || '');

  if (action === 'stop') {
    try {
      if (sess.mode === 'terminal') {
        const terminal = getTerminalApi();
        if (terminal && sess.termId && terminal.get?.(sess.termId)) {
          terminal.write(sess.termId, sess.backend === 'lldb' ? 'quit\r' : '-gdb-exit\r');
          await sleepMs(160);
        }
      }
    } catch (_) {}
    const work = shellEscape(sess.workDir);
    await shRun([
      `WORK='${work}'`,
      '[ -f "$WORK/dbg.pid" ] && kill -9 "$(cat "$WORK/dbg.pid")" 2>/dev/null || true',
      '[ -f "$WORK/hold.pid" ] && kill -9 "$(cat "$WORK/hold.pid")" 2>/dev/null || true',
      'rm -rf "$WORK" 2>/dev/null || true',
    ]).catch(() => {});
    sess.closed = true;
    sessions.delete(sess.id);
    return { ok: true, exited: true };
  }

  if (sess.backend === 'lldb') {
    if (action === 'continue') {
      const r = await runDebuggerCommand(sess, 'continue', { isExec: true });
      return { ok: true, state: await inspectExecutorState(sess, r.raw) };
    }
    if (action === 'next') {
      const r = await runDebuggerCommand(sess, 'next', { isExec: true });
      return { ok: true, state: await inspectExecutorState(sess, r.raw) };
    }
    if (action === 'step') {
      const r = await runDebuggerCommand(sess, 'step', { isExec: true });
      return { ok: true, state: await inspectExecutorState(sess, r.raw) };
    }
    if (action === 'finish') {
      const r = await runDebuggerCommand(sess, 'finish', { isExec: true });
      return { ok: true, state: await inspectExecutorState(sess, r.raw) };
    }
    if (action === 'break' || action === 'syncBreakpoints') {
      const bps = Array.isArray(payload.breakpoints)
        ? payload.breakpoints.map((n) => parseInt(n, 10)).filter((n) => n > 0)
        : (() => {
            const ln = parseInt(payload.line, 10);
            if (ln > 0) sess.breakpoints.add(ln);
            return Array.from(sess.breakpoints);
          })();
      sess.breakpoints = new Set(bps);
      const cmds = ['breakpoint delete -f', ...bps.map((ln) => `breakpoint set --file ${sess.mainFileName} --line ${ln}`)];
      await runDebuggerCommand(sess, cmds, { isExec: false });
      return { ok: true };
    }
    if (action === 'eval') {
      const expr = String(payload.expression || '').replace(/[\r\n]/g, ' ').trim();
      if (!expr) throw new Error('Empty expression');
      const r = await runDebuggerCommand(sess, `expr -- ${expr}`, { isExec: false });
      const cleanedVal = r.raw
        .replace(/^\(lldb\)\s*expr\s*--\s*[^\n]*\n?/i, '')
        .trim();
      return { ok: true, value: cleanedVal || r.raw };
    }
    throw new Error('Unknown debug action');
  }

  // GDB MI2
  if (action === 'continue') {
    const r = await runDebuggerCommand(sess, '-exec-continue', { isExec: true });
    return { ok: true, state: await inspectExecutorState(sess, r.raw) };
  }
  if (action === 'next') {
    const r = await runDebuggerCommand(sess, '-exec-next', { isExec: true });
    return { ok: true, state: await inspectExecutorState(sess, r.raw) };
  }
  if (action === 'step') {
    const r = await runDebuggerCommand(sess, '-exec-step', { isExec: true });
    return { ok: true, state: await inspectExecutorState(sess, r.raw) };
  }
  if (action === 'finish') {
    const r = await runDebuggerCommand(sess, '-exec-finish', { isExec: true });
    return { ok: true, state: await inspectExecutorState(sess, r.raw) };
  }
  if (action === 'break' || action === 'syncBreakpoints') {
    const bps = Array.isArray(payload.breakpoints)
      ? payload.breakpoints.map((n) => parseInt(n, 10)).filter((n) => n > 0)
      : (() => {
          const ln = parseInt(payload.line, 10);
          if (ln > 0) sess.breakpoints.add(ln);
          return Array.from(sess.breakpoints);
        })();
    sess.breakpoints = new Set(bps);
    const cmds = ['-break-delete', ...bps.map((ln) => `-break-insert ${sess.mainFileName}:${ln}`)];
    await runDebuggerCommand(sess, cmds, { isExec: false });
    return { ok: true };
  }
  if (action === 'eval') {
    const expr = String(payload.expression || '').replace(/[\r\n]/g, ' ').trim();
    if (!expr) throw new Error('Empty expression');
    const r = await runDebuggerCommand(sess, `-data-evaluate-expression "${expr.replace(/"/g, '\\"')}"`, { isExec: false });
    const m = /value="([^"]*)"/.exec(r.raw || '');
    return { ok: true, value: m ? m[1] : r.raw };
  }
  throw new Error('Unknown debug action');
}

export function isExecutorDebugSession(sessionId) {
  return sessions.has(String(sessionId || ''));
}
