/**
 * Memory test: reading Windows Memory Diagnostic's result from the event log, reading memtester's output on
 * Linux, and Apple Diagnostics on a Mac, all in plain words. Only logic and text, so it can be tested
 * anywhere; src/main/memtest.ts runs the tools.
 */

import { CommandDef } from './types';

export const MEMDIAG_PROVIDER = 'Microsoft-Windows-MemoryDiagnostics-Results';
/** Windows writes 1101 or 1201 when it found no errors, and 1102 or 1202 when it found some (older and newer Windows). */
const NO_ERRORS = new Set([1101, 1201]);
const ERRORS = new Set([1102, 1202]);

export interface MemdiagEvent {
  id: number;
  at: string;
  message: string;
  errors: boolean | null;
}

const unxml = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');

/**
 * Events from `wevtutil qe System /q:"*[System[Provider[@Name='Microsoft-Windows-MemoryDiagnostics-Results']]]" /f:RenderedXml /rd:true`:
 * one <Event> element after another, newest first. Events of other kinds are left out.
 */
export function parseMemdiagEvents(xml: string): MemdiagEvent[] {
  const out: MemdiagEvent[] = [];
  for (const m of String(xml ?? '').matchAll(/<Event[\s>][\s\S]*?<\/Event>/g)) {
    const e = m[0];
    if (!new RegExp(`Provider\\s+Name=['"]${MEMDIAG_PROVIDER}['"]`).test(e)) continue;
    const id = Number(/<EventID(?:\s[^>]*)?>(\d+)<\/EventID>/.exec(e)?.[1]);
    const at = /<TimeCreated\s+SystemTime=['"]([^'"]+)['"]/.exec(e)?.[1] ?? '';
    const message = unxml(/<Message>([\s\S]*?)<\/Message>/.exec(e)?.[1] ?? '').trim();
    let errors: boolean | null = NO_ERRORS.has(id) ? false : ERRORS.has(id) ? true : null;
    if (errors === null && message) errors = /no errors|did not (find|detect) any/i.test(message) ? false : /hardware (errors|problems)|detected errors/i.test(message) ? true : null;
    if (errors === null) continue;
    const d = new Date(at);
    out.push({ id, at: isNaN(d.getTime()) ? '' : d.toISOString(), message, errors });
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

export interface MemResult {
  level: 'good' | 'problem' | 'info' | 'attention';
  title: string;
  message: string;
  at?: string;
}

/** When the memory test was asked for on this computer, from MendKit's own record of the request (null otherwise). */
export function requestedOn(rec: any, computer: string): string | null {
  const at = rec && typeof rec === 'object' && rec.computer === computer ? String(rec.at ?? '') : '';
  return at && !isNaN(new Date(at).getTime()) ? at : null;
}

/** The newest result in plain words, and whether a test asked for at `requestedAt` has run yet. */
export function memdiagResult(events: MemdiagEvent[], requestedAt?: string | null): MemResult {
  const last = events[0];
  const asked = requestedAt ? new Date(requestedAt).getTime() : NaN;
  if (!last || (Number.isFinite(asked) && new Date(last.at).getTime() < asked - 60000)) {
    if (Number.isFinite(asked)) return { level: 'info', title: 'Waiting for the restart', message: `The memory test was set up on ${new Date(asked).toLocaleString()} and has not run yet. Restart the computer: Windows Memory Diagnostic runs before Windows starts (about 15 to 30 minutes), then Windows starts as usual and MendKit shows the result here.` };
    return { level: 'info', title: 'No result yet', message: 'Windows Memory Diagnostic has not been run on this computer, or its result has been cleared from the event log.' };
  }
  const when = new Date(last.at).toLocaleString();
  return last.errors
    ? { level: 'problem', title: 'Memory errors found', at: last.at, message: `Windows Memory Diagnostic found hardware errors on ${when}. A memory module is faulty: run Memtest86+ from the ISO Library to see which one (test one module at a time), then replace it. Until then the computer may crash, freeze or damage files it saves.` }
    : { level: 'good', title: 'No memory errors', at: last.at, message: `Windows Memory Diagnostic tested the memory on ${when} and found no errors. For a longer, more thorough test, run Memtest86+ from the ISO Library overnight.` };
}

// ---------- memtester (Linux) ----------

export interface MemtesterResult {
  wantMb: number | null;
  gotMb: number | null;
  /** Whether the memory was locked (needs administrator rights); unlocked testing is less reliable. */
  locked: boolean | null;
  tests: { name: string; ok: boolean }[];
  failures: string[];
  done: boolean;
}

/** Applies backspaces, as a terminal would, so memtester's progress counters disappear. */
function terminal(text: string): string {
  const out: string[] = [];
  for (const ch of String(text ?? '')) {
    if (ch === '\b') out.pop();
    else out.push(ch);
  }
  return out.join('').replace(/\r(?!\n)/g, '\n');
}

export function parseMemtester(text: string): MemtesterResult {
  const t = terminal(text);
  const want = /want\s+(\d+)MB/i.exec(t);
  const got = /got\s+(\d+)MB/i.exec(t);
  const locked = /trying mlock \.\.\.\s*locked/i.test(t) ? true : /Continuing with unlocked memory|insufficient permission|failed for unknown reason/i.test(t) ? false : null;
  const tests: { name: string; ok: boolean }[] = [];
  for (const line of t.split('\n')) {
    const m = /^\s{2}([A-Za-z0-9][A-Za-z0-9 -]*?)\s*:\s*(.*)$/.exec(line);
    if (!m || /^(Loop|pagesize)/i.test(m[1])) continue;
    const rest = m[2];
    tests.push({ name: m[1].trim(), ok: /\bok\b/.test(rest) && !/FAILURE/.test(rest) });
  }
  const failures = t.split('\n').filter((l) => /FAILURE/.test(l)).map((l) => l.trim().replace(/^.*?(FAILURE)/, '$1'));
  return { wantMb: want ? Number(want[1]) : null, gotMb: got ? Number(got[1]) : null, locked, tests, failures, done: /^Done\.?\s*$/m.test(t) };
}

/**
 * memtester on `mb` megabytes, one loop. Run as administrator so the memory is locked in place (without it
 * memtester tests unlocked memory, or shrinks the test to a few megabytes). Only reads and writes its own
 * memory: nothing on the computer changes.
 */
export function memtesterCommand(mb: number): CommandDef {
  const size = Math.max(64, Math.floor(mb));
  return {
    id: 'memtester-run',
    name: 'Memory test (memtester)',
    description: `Tests ${size} MB of free memory once with memtester.`,
    exec: 'memtester',
    args: [`${size}M`, '1'],
    admin: true,
    safety: { level: 'read' },
    typicalMinutes: Math.max(2, Math.round(size / 400)),
    timeoutMinutes: 360,
    friendly: { title: 'Memory test', ok: 'memtester finished.', problem: 'memtester reported a problem.' },
  };
}

export function memtesterResult(r: MemtesterResult): MemResult {
  if (r.failures.length || r.tests.some((x) => !x.ok && r.done)) {
    const bad = [...new Set(r.tests.filter((x) => !x.ok).map((x) => x.name))];
    return { level: 'problem', title: 'Memory errors found', message: `memtester found ${r.failures.length || bad.length} error${(r.failures.length || bad.length) === 1 ? '' : 's'}${bad.length ? ` (${bad.slice(0, 4).join(', ')})` : ''}. A memory module is faulty, or its speed setting is too high: run Memtest86+ from the ISO Library to see which module, then replace it. ${r.failures.slice(0, 2).join(' ')}`.trim() };
  }
  if (!r.done) return { level: 'attention', title: 'The memory test did not finish', message: 'memtester stopped before the end, so the result is not complete. Run it again and let it finish.' };
  const size = r.gotMb ? `${r.gotMb >= 1024 ? `${(r.gotMb / 1024).toFixed(1)} GB` : `${r.gotMb} MB`}` : 'the free memory';
  const notes = [r.locked === false ? 'The memory could not be locked in place, which makes the test less reliable.' : '', r.wantMb && r.gotMb && r.gotMb < r.wantMb * 0.9 ? `Only ${r.gotMb} of the ${r.wantMb} MB asked for could be tested.` : ''].filter(Boolean).join(' ');
  return { level: notes ? 'attention' : 'good', title: 'No memory errors', message: `memtester checked ${size} with ${r.tests.length} kinds of test and found no errors. The memory Linux itself is using was not tested: Memtest86+ from the ISO Library tests all of it. ${notes}`.trim() };
}

// ---------- Apple Diagnostics (Mac) ----------

export function appleDiagnosticsSteps(appleSilicon: boolean): string[] {
  return appleSilicon
    ? [
        'Save your work and shut the Mac down. Disconnect everything except the keyboard, mouse, display, Ethernet and power.',
        'Press and hold the power button (Touch ID on a laptop). Keep holding it as the Mac turns on, and let go when "Options" appears.',
        'Press and hold Command (⌘) and D until the Mac restarts into Apple Diagnostics.',
        'Follow the prompts. The test takes a few minutes and ends with a result and a reference code.',
      ]
    : [
        'Save your work and shut the Mac down. Disconnect everything except the keyboard, mouse, display, Ethernet and power.',
        'Turn the Mac on and straight away press and hold the D key. If that does not work, hold Option (⌥) and D instead (this loads Apple Diagnostics over the internet).',
        'Let go when a progress bar appears or you are asked to choose a language.',
        'The test takes a few minutes and ends with a result and a reference code.',
      ];
}

/** Apple's reference codes that concern memory, and the all-clear. */
export const APPLE_MEMORY_CODES: { code: string; meaning: string }[] = [
  { code: 'ADP000', meaning: 'No issues found.' },
  { code: 'PPM001', meaning: 'There may be an issue with a memory module. On a Mac with removable memory, reseat or replace the module; otherwise it needs Apple or an Apple Authorised Service Provider.' },
  { code: 'PPM002 to PPM016', meaning: 'There may be an issue with the onboard memory. It is part of the logic board, so it needs Apple or an Apple Authorised Service Provider.' },
];

// ---------- Memtest86+ (all systems) ----------

/** How to read Memtest86+, for the screen and the guide. */
export const MEMTEST86_READING: string[] = [
  'Pass: how many times the whole memory has been tested. Let it finish at least one full pass; four passes, or overnight, is better.',
  'Errors: must stay at 0. Any error means faulty memory (or a memory speed setting that is too high), and the screen turns red and lists each error.',
  'To find the faulty module, test one module at a time in the first slot, or put the speed profile (XMP, EXPO, DOCP) back to the default and test again.',
  'Press Esc to stop and restart the computer. Nothing on the drives is changed by the test.',
];
