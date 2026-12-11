import { spawn } from 'child_process';
import { ActionStep, Engine } from '../engine/runner';
import { Level, RunKind, RunSummary } from '../engine/types';
import { isElevated } from './system';

/**
 * Shared by the security, sign-in, network and uninstaller screens: writes a set of results as a MendKit run, so
 * they are logged, listed in Reports and the job history, and can be saved as the customer report.
 *
 * Steps whose id starts with "record-" are always copied into the check-in's job report (src/main/job.ts), whatever
 * their level, so a before-and-after summary or an owner's authorisation is never left out.
 */
export interface ResultLine {
  id: string;
  title: string;
  level: Exclude<Level, 'skipped'> | 'skipped';
  message: string;
  /** Extra lines for the log only (paths, technical names). Never a password. */
  detail?: string[];
}

/** One step per line; each step's level and words come from the line, through the same results path as commands. */
export function resultSteps(lines: ResultLine[]): ActionStep[] {
  return lines.map((l, i) => {
    const marker = `MK_RESULT_${i}_${l.level}`;
    return {
      id: l.id,
      name: l.title,
      admin: false,
      ok: l.message,
      problem: l.message,
      notes: l.level === 'good' ? [] : [{ pattern: marker, level: l.level === 'skipped' ? 'skipped' : l.level, message: l.message }],
      action: async (write) => {
        write(`${l.title}: ${l.message}\n`);
        for (const d of l.detail ?? []) write(`  ${d}\n`);
        write(`${marker}\n`);
        return { ok: true };
      },
    };
  });
}

export function saveResults(engine: Engine, id: string, title: string, kind: RunKind, lines: ResultLine[]): Promise<RunSummary> {
  return engine.runActions(id, title, kind, resultSteps(lines), { elevated: isElevated() });
}

/**
 * Runs one program for a built-in step, passing its output to the log as it comes, within a time limit. Cancel
 * (the step's signal) stops it. Resolves to the exit code (null when it could not start or was stopped) and the output.
 */
export function streamRun(exec: string, args: string[], write: (t: string) => void, signal: AbortSignal, timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string; timedOut: boolean; missing: boolean }> {
  return new Promise((resolve) => {
    let out = '';
    let timedOut = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(exec, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: env ?? process.env });
    } catch (e) {
      return resolve({ code: null, out: (e as Error).message, timedOut: false, missing: false });
    }
    const stop = () => {
      if (process.platform === 'win32' && child.pid !== undefined) spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGTERM');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    signal.addEventListener('abort', stop);
    const on = (b: Buffer) => {
      const t = b.toString('utf8').replace(/\u0000/g, '');
      out = (out + t).slice(-2_000_000);
      write(t);
    };
    child.stdout?.on('data', on);
    child.stderr?.on('data', on);
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve({ code: null, out: `${out}${e.message}`, timedOut, missing: e.code === 'ENOENT' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve({ code: signal.aborted || timedOut ? null : code, out, timedOut, missing: false });
    });
  });
}
