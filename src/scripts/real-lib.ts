/**
 * Shared by the real-machine checks (mac-check, linux-check): runs catalog commands through the Engine the
 * way the app does and fails when a step does not give the result a technician would expect.
 */
import { spawnSync } from 'child_process';
import { Engine } from '../engine/runner';
import { CommandDef, Level, RunOptions, RunSummary, StepResult, StepStatus } from '../engine/types';
import { ActionStep } from '../engine/runner';

export const fail = (m: string) => {
  console.error(`FAIL: ${m}`);
  process.exitCode = 1;
};

/** A result other than "ok and not a problem" that is right on the CI machine, with the reason. */
export interface Allowed {
  status?: StepStatus[];
  level?: Level[];
  /** Only allowed when the step's output matches: MendKit recognised the situation and said so clearly. */
  output?: RegExp;
  why: string;
}

/**
 * The download speed test needs Cloudflare's speed server, which now and then stalls or turns away
 * GitHub's machines. That is allowed only when MendKit recognised it and told the technician why.
 */
export const SPEED_SERVER_ALLOWED: Allowed = { status: ['failed'], output: /SPEED_(UNREACHABLE|STALLED|SERVER_ERROR)/, why: 'Cloudflare\'s speed server did not serve this machine this time, and MendKit said so' };

/** What each step wrote, by command id, collected from the engine's events. */
export function recordOutput(eng: Engine): Map<string, string> {
  const out = new Map<string, string>();
  let current = '';
  eng.on('event', (e: { type: string; command?: string; text?: string }) => {
    if (e.type === 'step-start' && e.command) {
      current = e.command;
      out.set(current, '');
    } else if (e.type === 'output' && current) out.set(current, ((out.get(current) ?? '') + (e.text ?? '')).slice(-20000));
    else if (e.type === 'step-end') current = '';
  });
  return out;
}

/**
 * Checks every step of a run: it must have run (not "program not found", not skipped for want of
 * administrator rights), finished ok, and its plain-language result must not be a problem, unless the
 * step is listed in `allowed` with the reason that result is right here.
 */
export function checkSteps(what: string, s: RunSummary, output: Map<string, string>, allowed: Record<string, Allowed> = {}): void {
  for (const st of s.steps) {
    const a0 = allowed[st.command];
    const a = a0 && (!a0.output || a0.output.test(output.get(st.command) ?? '')) ? a0 : undefined;
    const statusOk = st.status === 'ok' || !!a?.status?.includes(st.status);
    const levelOk = !['problem', 'skipped'].includes(st.friendly.level) || !!a?.level?.includes(st.friendly.level) || (st.status !== 'ok' && !!a?.status?.includes(st.status));
    const good = statusOk && levelOk && !!st.friendly.message;
    console.log(`  ${st.status.padEnd(11)} ${st.friendly.level.padEnd(9)} ${String(st.seconds).padStart(4)}s  ${st.name}: ${st.friendly.message}${good && (st.status !== 'ok' || st.friendly.level === 'problem') ? `  [expected here: ${a?.why}]` : ''}`);
    if (!good) {
      fail(`${what}: ${st.command} gave ${st.status}/${st.friendly.level}${st.note ? ` (${st.note})` : ''}`);
      console.log(indent(tail(output.get(st.command) ?? '', 2500)));
    }
  }
}

export const tail = (t: string, n: number) => (t.length > n ? `...${t.slice(-n)}` : t);
export const indent = (t: string) => t.split('\n').map((l) => `      | ${l}`).join('\n');

export async function runIds(eng: Engine, output: Map<string, string>, what: string, ids: string[], opts: RunOptions, allowed: Record<string, Allowed> = {}): Promise<RunSummary> {
  const s = await eng.runCommands(what.replace(/\W+/g, '-').toLowerCase(), what, ids, opts);
  checkSteps(what, s, output, allowed);
  return s;
}

export async function runDefs(eng: Engine, output: Map<string, string>, what: string, defs: (CommandDef | ActionStep)[], opts: RunOptions, allowed: Record<string, Allowed> = {}): Promise<RunSummary> {
  const s = await eng.runSteps(what.replace(/\W+/g, '-').toLowerCase(), what, 'command', defs, opts);
  checkSteps(what, s, output, allowed);
  return s;
}

/** Runs a program and returns its exit code and output; never throws. */
export function sh(exec: string, args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv } = {}): { code: number | null; out: string; err: string } {
  const r = spawnSync(exec, args, { encoding: 'utf8', maxBuffer: 64 << 20, timeout: opts.timeout ?? 600000, env: opts.env ?? process.env });
  return { code: r.error ? null : r.status, out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? String(r.error) : '') };
}

export function step(s: RunSummary, id: string): StepResult | undefined {
  return s.steps.find((x) => x.command === id);
}

export function section(title: string): void {
  console.log(`\n== ${title}`);
}
