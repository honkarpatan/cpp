// src/buildPresets.js
// Build configuration presets, local plugin library include-path cache, and C++20/compiler compatibility hints.

export const BUILD_PRESETS = {
  custom: {
    id: 'custom',
    label: 'Custom (Compiler Flags)',
    shortLabel: 'Custom',
    flags: '',
  },
  debug: {
    id: 'debug',
    label: 'Debug (-g -O0 -DDEBUG)',
    shortLabel: 'Debug',
    flags: '-g -O0 -DDEBUG -Wall -Wextra',
  },
  release: {
    id: 'release',
    label: 'Release (-O3 -DNDEBUG)',
    shortLabel: 'Release',
    flags: '-O3 -DNDEBUG -Wall -Wextra',
  },
  sanitizer: {
    id: 'sanitizer',
    label: 'Sanitizers (ASan + UBSan)',
    shortLabel: 'ASan+UBSan',
    flags: '-g -O1 -fsanitize=address,undefined -fno-omit-frame-pointer -Wall -Wextra',
  },
  strict: {
    id: 'strict',
    label: 'Strict (-Wall -Wextra -Wshadow -O2)',
    shortLabel: 'Strict',
    flags: '-Wall -Wextra -Wshadow -Wconversion -O2',
  },
};

export function getEffectiveStandard(settings, isCpp) {
  if (isCpp) return settings?.cppStandard || 'gnu++20';
  return settings?.cStandard || 'gnu11';
}

export function getEffectiveFlags(settings, isCpp) {
  const presetId = settings?.buildPreset || 'custom';
  const preset = BUILD_PRESETS[presetId];
  const userFlags = String(settings?.compilerFlags || '-Wall -Wextra -O2').trim();
  const baseFlags = preset && preset.id !== 'custom' ? preset.flags : userFlags;

  // For linter (-fsyntax-only / -S), avoid -O3 slowing diagnostics or runtime linker flags
  const lintFlags = baseFlags
    .replace(/(?:^|\s)-O[0123s](?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim() || '-Wall -Wextra';

  return {
    presetId,
    presetLabel: preset ? preset.shortLabel : 'Custom',
    standard: getEffectiveStandard(settings, isCpp),
    runFlags: baseFlags,
    lintFlags,
  };
}

let cachedLocalLibs = {
  localLibsDir: '/tmp/acode_cpp_ws/libs',
  installed: [],
  includeDirs: [],
  cflags: '',
};

let cachedCompilerInfo = null;
let compilerProbePromise = null;

export function getCachedLocalLibs() {
  return cachedLocalLibs;
}

export function getCachedLocalLibFlags() {
  const parts = [];
  for (const d of cachedLocalLibs.includeDirs || []) {
    parts.push(`-I${d}`);
  }
  const ldflags = [];
  for (const pkg of cachedLocalLibs.installed || []) {
    if (pkg.ldflags) ldflags.push(pkg.ldflags);
  }
  return {
    cflags: parts.join(' '),
    ldflags: [...new Set(ldflags)].join(' '),
  };
}

export async function refreshLocalLibsCache() {
  try {
    if (window.__ACODE_WEB_HOST__) {
      const resp = await fetch('/api/libraries/local');
      if (!resp.ok) return cachedLocalLibs;
      const data = await resp.json();
      if (data && data.ok) {
        cachedLocalLibs = {
          localLibsDir: data.localLibsDir || '/tmp/acode_cpp_ws/libs',
          installed: Array.isArray(data.installed) ? data.installed : [],
          includeDirs: Array.isArray(data.includeDirs) ? data.includeDirs : [],
          cflags: data.cflags || '',
        };
      }
    }
  } catch (_) {}
  return cachedLocalLibs;
}

export function getCompilerInfoSync() {
  return cachedCompilerInfo;
}

export async function getCompilerInfo(force = false) {
  if (cachedCompilerInfo && !force) return cachedCompilerInfo;
  if (compilerProbePromise && !force) return compilerProbePromise;
  compilerProbePromise = (async () => {
    try {
      if (window.__ACODE_WEB_HOST__) {
        const resp = await fetch('/api/compiler/info');
        if (resp.ok) {
          cachedCompilerInfo = await resp.json();
        }
      } else {
        const { probeExecutorCompilerInfo } = await import('./executorDebugger.js');
        cachedCompilerInfo = await probeExecutorCompilerInfo();
      }
    } catch (_) {
      try {
        const { probeExecutorCompilerInfo } = await import('./executorDebugger.js');
        cachedCompilerInfo = await probeExecutorCompilerInfo();
      } catch (_) {}
    }
    compilerProbePromise = null;
    return cachedCompilerInfo;
  })();
  return compilerProbePromise;
}

export function getCompatibilityHint(message, settings, isCpp = true) {
  if (!isCpp || !message) return '';
  const msg = String(message);
  const std = getEffectiveStandard(settings, true).toLowerCase();
  const isCpp20OrLater = /20|23|26/.test(std);

  const mentionsFormat =
    /(?:'|‘|"|<)?format(?:'|’|"|>)?\s*(?:is not a member of|no such file|has not been declared)|std::format/i.test(msg);

  if (mentionsFormat) {
    if (!isCpp20OrLater) {
      return ` — Hint: Current C++ standard is "${std}". Switch to C++20/GNU++20 in Settings → Compiler standards (GCC 13+ required for <format>, or install {fmt} in Libraries).`;
    }
    const info = cachedCompilerInfo;
    if (info && info.gppMajor > 0 && info.gppMajor < 13) {
      return ` — Compiler Compatibility: Active GCC is ${info.gppVersion} (< 13). Even with -std=${std}, libstdc++ in GCC ${info.gppMajor} does not implement <format>/std::format yet. Install "{fmt}" from Tools → Libraries (#include <fmt/format.h>) as a C++20 alternative.`;
    }
    return ` — Hint: If using GCC < 13 or Clang < 17, libstdc++ lacks std::format even under -std=${std}. Install "{fmt}" from Tools → Libraries.`;
  }

  const mentionsCpp20Feature =
    /(?:ranges|concepts|span|jthread|source_location|bit_cast)\b.*(?:not a member of|not declared|no such file)/i.test(msg);
  if (mentionsCpp20Feature && !isCpp20OrLater) {
    return ` — Hint: Active standard is "${std}". Select C++20 or GNU++20 in Settings → Compiler standards.`;
  }

  return '';
}
