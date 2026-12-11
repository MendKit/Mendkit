import { ChildProcess, spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { exitCodeLabel, explainFailure, withReason } from './failures';
import { Catalog, CommandDef, EngineEvent, PackageManager, RecipeStep, RunKind, RunOptions, RunSummary, StepResult, StepStatus, ToolDef } from './types';

function expandEnv(s: string): string {
  return s.replace(/%([^%]+)%/g, (whole, name: string) => process.env[name] ?? whole);
}

function stamp(d = new Date()): string {
  return d.toISOString().replace(/[:.]/g, '-');
}

/** Why an administrator step was skipped. Windows needs MendKit restarted as administrator; on a Mac or Linux
 * the step asks for the password each run, so skipped there means the password was not given (or, on Linux,
 * the system has no password prompt for programs). */
const NEEDS_ADMIN: Record<string, string> = {
  win32: 'Skipped. This step needs MendKit to be restarted as administrator.',
  darwin: 'Skipped. This step needs the Mac password, and it was not entered. Run it again and type the password when MendKit asks.',
  linux: 'Skipped. This step needs the administrator password, and it was not entered. Run it again and type the password when asked. If no password box appears, open Permissions to see what is missing.',
};

/** Turns a step's raw result into a plain-language line for the Simple mode results screen. */
export function friendlyFor(def: CommandDef, status: StepStatus, output: string, exitCode: number | null = null, note?: string): StepResult['friendly'] {
  const f = def.friendly;
  const title = f?.title ?? def.name;
  if (status === 'needs-admin') return { level: 'skipped', title, message: NEEDS_ADMIN[process.platform] ?? NEEDS_ADMIN.win32 };
  // A built-in step stopped part-way says what it left behind (an uninstaller still open, for example).
  if (status === 'cancelled') {
    const left = note && !/^cancel|aborted/i.test(note) ? note : '';
    return { level: left ? 'attention' : 'skipped', title, message: left ? `Cancelled before it finished. ${left}` : 'Cancelled before it finished.' };
  }
  if (status === 'error') return { level: 'skipped', title, message: 'This step is not available on this computer.' };
  for (const n of f?.notes ?? []) {
    const m = new RegExp(n.pattern, 'i').exec(output);
    if (m) return { level: n.level, title, message: n.message.replace(/\$(\d)/g, (_x, d) => (m[Number(d)] ?? '').trim()) };
  }
  if (status === 'ok') return { level: 'good', title, message: f?.ok ?? 'Completed.' };
  // No note of the step's own matched: look the exit code and output up among the well-known failures.
  const problem = f?.problem ?? 'This step reported a problem.';
  const why = explainFailure(output, exitCode, { exec: def.exec, args: def.args });
  return why ? { level: why.level, title, message: withReason(problem, why) } : { level: 'problem', title, message: problem };
}

/**
 * A built-in step. `signal` is aborted when the technician presses Cancel (or the run is stopped): a step that
 * loops or waits checks it and returns early. A step must not leave something half-done without saying so in
 * its note.
 */
export type StepAction = (write: (text: string) => void, signal: AbortSignal) => Promise<{ ok: boolean; note?: string }>;

interface Item {
  def: CommandDef;
  step: RecipeStep;
  /** When set, this function runs instead of the command line in def. */
  action?: StepAction;
}

/** A built-in step that is not a command line (a registry tweak, for example). */
export interface ActionStep {
  id: string;
  name: string;
  admin: boolean;
  ok: string;
  problem: string;
  action: StepAction;
  /** Plain-language results picked from what the step wrote, as for commands. */
  notes?: NonNullable<CommandDef['friendly']>['notes'];
}

/**
 * Runs commands from the catalog, one at a time, in order.
 * It only accepts command, recipe and tool ids, never free-form command lines.
 */
export class Engine extends EventEmitter {
  private child: ChildProcess | null = null;
  /** The root shell of the run in progress (macOS and Linux), so Cancel and time limits reach admin steps too. */
  private shell: PrivilegedShell | null = null;
  private cancelled = false;
  /** Tells the built-in step in progress that Cancel was pressed. */
  private abort: AbortController | null = null;
  private busy = false;

  /**
   * @param privSpawn On macOS and Linux, starts a root shell (pkexec or sudo) for steps that need administrator rights.
   */
  constructor(private catalog: Catalog, private logDir: string, private privSpawn?: () => ChildProcess) {
    super();
    fs.mkdirSync(logDir, { recursive: true });
  }

  isBusy(): boolean {
    return this.busy;
  }

  runRecipe(recipeId: string, opts: RunOptions): Promise<RunSummary> {
    const recipe = this.catalog.recipes.find((r) => r.id === recipeId);
    if (!recipe) throw new Error(`Unknown recipe "${recipeId}"`);
    const items = (recipe.steps[this.catalog.platform] ?? []).map((step) => ({ step, def: this.catalog.commands.get(step.command)! }));
    return this.run(recipe.id, recipe.name, 'recipe', items, opts);
  }

  /** Runs several existing catalog commands in order, carrying on past any that fail. */
  runCommands(id: string, title: string, commandIds: string[], opts: RunOptions): Promise<RunSummary> {
    const items: Item[] = commandIds.map((cid) => {
      const def = this.catalog.commands.get(cid);
      if (!def) throw new Error(`Unknown command "${cid}"`);
      return { def, step: { command: cid, onFail: 'continue' as const } };
    });
    return this.run(id, title, 'recipe', items, opts);
  }

  runCommand(commandId: string, opts: RunOptions): Promise<RunSummary> {
    const def = this.catalog.commands.get(commandId);
    if (!def) throw new Error(`Unknown command "${commandId}"`);
    return this.run(def.id, def.name, 'command', [{ def, step: { command: def.id } }], opts);
  }

  /**
   * Runs one catalog command with a safety net first: the restore point or snapshot must succeed, or the
   * command does not run (unless the technician chose to carry on without one).
   */
  runGuarded(netId: string, commandId: string, opts: RunOptions): Promise<RunSummary> {
    const net = this.catalog.commands.get(netId);
    const def = this.catalog.commands.get(commandId);
    if (!def) throw new Error(`Unknown command "${commandId}"`);
    if (!net) return this.runCommand(commandId, opts);
    return this.run(def.id, def.name, 'command', [{ def: net, step: { command: net.id, gate: true, overridable: true } }, { def, step: { command: def.id } }], opts);
  }

  /**
   * Like runSteps, with the restore point or snapshot first: if it cannot be saved, none of the steps run
   * (unless the technician chose to carry on without one). `netProblem` says what that means here.
   */
  runStepsGuarded(netId: string, id: string, title: string, steps: (CommandDef | ActionStep)[], opts: RunOptions, netProblem?: string): Promise<RunSummary> {
    const net = this.catalog.commands.get(netId);
    const items: Item[] = steps.map((s) => this.item(s));
    if (net) items.unshift({ def: netProblem ? { ...net, friendly: { title: net.name, ok: 'Completed.', ...net.friendly, problem: netProblem } } : net, step: { command: net.id, gate: true, overridable: true } });
    return this.run(id, title, 'command', items, opts);
  }

  /** Installs or removes a catalog tool through the system package manager. */
  runTool(toolId: string, action: 'install' | 'remove', opts: RunOptions): Promise<RunSummary> {
    const tool = this.catalog.tools.find((t) => t.id === toolId);
    if (!tool) throw new Error(`Unknown tool "${toolId}"`);
    const def = toolCommand(tool, action, this.catalog.manager);
    return this.run(def.id, def.name, 'tool', [{ def, step: { command: def.id } }], opts);
  }

  /** Reinstalls the apps listed in a winget export file that arrived from another computer. */
  runAppImport(file: string, opts: RunOptions): Promise<RunSummary> {
    const def: CommandDef = {
      id: 'reinstall-apps',
      name: 'Reinstall apps',
      description: 'Installs the apps from the other computer through winget.',
      exec: 'winget.exe',
      args: ['import', '-i', file, '--accept-package-agreements', '--accept-source-agreements', '--ignore-unavailable', '--disable-interactivity'],
      admin: false,
      typicalMinutes: 20,
      friendly: {
        title: 'Apps from the other computer',
        ok: 'The apps that winget knows were reinstalled. Apps it does not know need installing by hand.',
        problem: 'Some apps could not be reinstalled. The log lists which ones.',
      },
    };
    return this.run(def.id, def.name, 'tool', [{ def, step: { command: def.id } }], opts);
  }

  /** Runs a mixed list of command definitions and built-in steps as one job, carrying on past any that fail. */
  runSteps(id: string, title: string, kind: RunKind, steps: (CommandDef | ActionStep)[], opts: RunOptions): Promise<RunSummary> {
    return this.run(id, title, kind, steps.map((s) => this.item(s)), opts);
  }

  /** A command or a built-in step as one item of a run, carrying on past it if it fails. */
  private item(s: CommandDef | ActionStep): Item {
    return 'action' in s
      ? { def: { id: s.id, name: s.name, description: '', exec: '', args: [], admin: s.admin, friendly: { title: s.name, ok: s.ok, problem: s.problem, notes: s.notes } }, step: { command: s.id, onFail: 'continue' as const }, action: s.action }
      : { def: s, step: { command: s.id, onFail: 'continue' as const } };
  }

  /** Installs several catalog tools in one run, carrying on past any that fail. */
  runToolInstalls(toolIds: string[], opts: RunOptions): Promise<RunSummary> {
    const items: Item[] = toolIds.map((id) => {
      const tool = this.catalog.tools.find((t) => t.id === id);
      if (!tool) throw new Error(`Unknown tool "${id}"`);
      const def = toolCommand(tool, 'install', this.catalog.manager);
      return { def, step: { command: def.id, onFail: 'continue' as const } };
    });
    return this.run('install-tools', `Install ${items.length} tools`, 'tool', items, opts);
  }

  /** Installs a list of apps, one step each, carrying on past any that fail. */
  runAppInstalls(installs: { name: string; manager: PackageManager; pkg: string }[], opts: RunOptions): Promise<RunSummary> {
    const items: Item[] = installs.map((i, n) => {
      const def = toolCommand({ id: `app-${n}`, name: i.name, job: '', description: '', license: 'free', packages: { [i.manager]: i.pkg } }, 'install', i.manager);
      return { def, step: { command: def.id, onFail: 'continue' as const } };
    });
    return this.run('reinstall-apps', 'Reinstall apps', 'tool', items, opts);
  }

  /** Runs built-in steps through the same logging, progress and results path as commands. */
  runActions(id: string, title: string, kind: RunKind, steps: ActionStep[], opts: RunOptions): Promise<RunSummary> {
    const items: Item[] = steps.map((s) => ({
      def: { id: s.id, name: s.name, description: '', exec: '', args: [], admin: s.admin, friendly: { title: s.name, ok: s.ok, problem: s.problem, notes: s.notes } },
      step: { command: s.id },
      action: s.action,
    }));
    return this.run(id, title, kind, items, opts);
  }

  cancel(): void {
    this.cancelled = true;
    this.abort?.abort();
    this.shell?.stopCurrent();
    const child = this.child;
    if (!child || child.pid === undefined) return;
    if (process.platform === 'win32') {
      spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      child.kill('SIGTERM');
    }
  }

  private send(e: EngineEvent): void {
    this.emit('event', e);
  }

  private async run(id: string, title: string, kind: RunKind, items: Item[], opts: RunOptions): Promise<RunSummary> {
    if (this.busy) throw new Error('Another job is already running');
    this.busy = true;
    this.cancelled = false;
    const started = new Date();
    const base = path.join(this.logDir, `${stamp(started)}_${id}`);
    const logFile = `${base}.log`;
    const log = fs.createWriteStream(logFile, { encoding: 'utf8' });
    // A full or unwritable drive must not stop the job (freeing space is often the job): carry on without the log.
    let logBroken = false;
    log.on('error', () => (logBroken = true));
    let stepOutput = '';
    const write = (text: string) => {
      if (!logBroken) log.write(text);
      stepOutput = (stepOutput + text).slice(-40000);
      this.send({ type: 'output', text });
    };

    this.send({ type: 'run-start', title, steps: items.map((i) => ({ command: i.def.id, name: i.def.name, minutes: i.def.typicalMinutes ?? 1 })) });
    write(`MendKit ${kind}: ${title}\nStarted ${started.toLocaleString()}\n`);

    const results: StepResult[] = [];
    let shell: PrivilegedShell | null = null;
    let shellRefused = false;
    let outcome: RunSummary['outcome'] = 'completed';
    let stopReason: string | undefined;
    let needsRestart = false;

    try {
      for (let i = 0; i < items.length; i++) {
        const { def, step, action } = items[i];
        if (this.cancelled) {
          outcome = 'cancelled';
          break;
        }
        this.send({ type: 'step-start', index: i, command: def.id, name: def.name });
        write(`\n===== ${i + 1}/${items.length} ${def.name} =====\n`);
        stepOutput = '';

        let raw: Omit<StepResult, 'friendly'>;
        let viaShell: Omit<StepResult, 'friendly'> | null = null;
        if (def.admin && !opts.elevated && !action && this.privSpawn && !shellRefused && !opts.noPrompt) {
          // macOS and Linux: ask for the password once, then run this and later admin steps in one root shell.
          if (!shell) {
            write('Asking for administrator rights...\n');
            shell = new PrivilegedShell(this.privSpawn());
            if ((await shell.run(':', [], write)) !== 0) {
              shellRefused = true;
              shell = null;
            }
          }
          this.shell = shell;
          // Cancel pressed while the password prompt was open: do not start the step.
          if (shell && this.cancelled) {
            outcome = 'cancelled';
            break;
          }
          if (shell) viaShell = await this.execPrivileged(shell, def, write);
          if (viaShell === null && shell) {
            shellRefused = true;
            shell = null;
          }
        }
        if (viaShell) {
          raw = viaShell;
        } else if (def.admin && !opts.elevated) {
          raw = { command: def.id, name: def.name, status: 'needs-admin', exitCode: null, seconds: 0, note: 'Needs administrator rights' };
          write('Skipped: this step needs administrator rights.\n');
        } else {
          raw = action ? await this.act(def, action, write) : await this.exec(def, write);
        }
        const result: StepResult = { ...raw, friendly: friendlyFor(def, raw.status, stepOutput, raw.exitCode, raw.status === 'cancelled' ? raw.note : undefined) };
        results.push(result);
        this.send({ type: 'step-end', index: i, result });
        write(`Result: ${result.status}${result.exitCode !== null ? ` (exit code ${result.exitCode})` : ''}${result.note ? ` - ${result.note}` : ''}\n`);
        if (result.status === 'failed') write(`What this means: ${result.friendly.message}\n`);

        if (result.status === 'cancelled') {
          outcome = 'cancelled';
          break;
        }
        if (result.status === 'ok') {
          if (def.needsRestart) needsRestart = true;
          continue;
        }
        const overridden = step.gate && step.overridable && opts.overrideGates;
        if ((step.gate && !overridden) || (!step.gate && step.onFail !== 'continue' && kind === 'recipe')) {
          outcome = 'stopped';
          stopReason = `${def.name}: ${result.note ?? result.status}`;
          write(`\nStopped: ${stopReason}\n`);
          break;
        }
      }
    } finally {
      shell?.close();
      this.shell = null;
      this.busy = false;
      this.child = null;
    }

    const levels = results.map((r) => r.friendly.level);
    const overall: RunSummary['overall'] =
      outcome === 'stopped' || levels.includes('problem') ? 'problem' : levels.includes('attention') || levels.includes('skipped') ? 'attention' : 'good';
    const finished = new Date();
    const summary: RunSummary = {
      id,
      title,
      kind,
      startedAt: started.toISOString(),
      finishedAt: finished.toISOString(),
      outcome,
      overall,
      stopReason,
      needsRestart,
      steps: results,
      logFile,
    };
    write(`\nFinished ${finished.toLocaleString()} - ${outcome}${needsRestart ? ' - restart needed' : ''}\n`);
    await new Promise<void>((resolve) => {
      if (logBroken || log.destroyed) return resolve();
      log.once('error', () => resolve());
      log.end(resolve);
    });
    try {
      fs.writeFileSync(`${base}.json`, JSON.stringify(summary, null, 2));
    } catch {
      /* no room or no access for the report file: the results are still shown */
    }
    this.send({ type: 'run-end', summary });
    return summary;
  }

  private async execPrivileged(shell: PrivilegedShell, def: CommandDef, write: (t: string) => void): Promise<Omit<StepResult, 'friendly'> | null> {
    const t0 = Date.now();
    let timedOut = false;
    const timer = def.timeoutMinutes
      ? setTimeout(() => {
          timedOut = true;
          write(`\nStopped: no result after ${def.timeoutMinutes} minutes.\n`);
          shell.stopCurrent();
        }, def.timeoutMinutes * 60000)
      : null;
    const code = await shell.run(expandEnv(def.exec), def.literalArgs ? def.args : def.args.map(expandEnv), write);
    if (timer) clearTimeout(timer);
    if (code === null) return null;
    const seconds = Math.round((Date.now() - t0) / 1000);
    const base = { command: def.id, name: def.name, exitCode: code, seconds };
    if (this.cancelled) return { ...base, status: 'cancelled' };
    if (timedOut) return { ...base, status: 'failed', note: `Took longer than ${def.timeoutMinutes} minutes and was stopped` };
    if (code === 127) return { ...base, status: 'error', note: 'Program not found on this computer' };
    const ok = (def.okExitCodes ?? [0]).includes(code);
    return { ...base, status: ok ? 'ok' : 'failed', note: ok ? undefined : def.exitNotes?.[String(code)] ?? exitCodeLabel(code) };
  }

  private async act(def: CommandDef, action: StepAction, write: (t: string) => void): Promise<Omit<StepResult, 'friendly'>> {
    const t0 = Date.now();
    let ok = false;
    let note: string | undefined;
    const ctl = new AbortController();
    this.abort = ctl;
    if (this.cancelled) ctl.abort();
    try {
      ({ ok, note } = await action(write, ctl.signal));
    } catch (err) {
      note = (err as Error).message;
    } finally {
      this.abort = null;
    }
    if (!ok && note) write(`${note}\n`);
    // A step that finished its work despite Cancel counts as done; one that stopped part-way is cancelled.
    const status: StepStatus = ok ? 'ok' : this.cancelled ? 'cancelled' : 'failed';
    return { command: def.id, name: def.name, status, exitCode: null, note, seconds: Math.round((Date.now() - t0) / 1000) };
  }

  private exec(def: CommandDef, write: (t: string) => void): Promise<Omit<StepResult, 'friendly'>> {
    const t0 = Date.now();
    const done = (status: StepStatus, exitCode: number | null, note?: string) => ({
      command: def.id,
      name: def.name,
      status,
      exitCode,
      note,
      seconds: Math.round((Date.now() - t0) / 1000),
    });
    return new Promise((resolve) => {
      let child: ChildProcess;
      try {
        // No stdin: a tool that stops to ask a question gets end-of-file instead of waiting for ever.
        child = spawn(expandEnv(def.exec), def.literalArgs ? def.args : def.args.map(expandEnv), { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv(def.exec) });
      } catch (err) {
        resolve(done('error', null, (err as Error).message));
        return;
      }
      this.child = child;
      let timedOut = false;
      const timer = def.timeoutMinutes
        ? setTimeout(() => {
            timedOut = true;
            write(`\nStopped: no result after ${def.timeoutMinutes} minutes.\n`);
            if (process.platform === 'win32' && child.pid !== undefined) spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
            else child.kill('SIGKILL');
          }, def.timeoutMinutes * 60000)
        : null;
      // Some Windows tools (sfc) print UTF-16; dropping NUL bytes makes that readable.
      const onData = (buf: Buffer) => write(buf.toString('utf8').replace(/\u0000/g, ''));
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (timer) clearTimeout(timer);
        const note = err.code === 'ENOENT' ? 'Program not found on this computer' : err.message;
        write(`Could not start: ${note}\n`);
        resolve(done('error', null, note));
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        if (this.cancelled) return resolve(done('cancelled', code));
        if (timedOut) return resolve(done('failed', code, `Took longer than ${def.timeoutMinutes} minutes and was stopped`));
        const ok = (def.okExitCodes ?? [0]).includes(code ?? -1);
        resolve(done(ok ? 'ok' : 'failed', code, ok ? undefined : def.exitNotes?.[String(code)] ?? exitCodeLabel(code)));
      });
    });
  }
}

const NONINTERACTIVE = ['env', 'DEBIAN_FRONTEND=noninteractive'];

/**
 * The environment for a step. Windows PowerShell 5.1 cannot load its own modules (Get-AuthenticodeSignature
 * and others) when it inherits PowerShell 7's module path, as happens when MendKit is started from pwsh, so
 * it gets none and builds its own.
 */
export function childEnv(exec: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!/powershell(\.exe)?$/i.test(exec)) return env;
  const { PSModulePath: _drop, ...rest } = env;
  void _drop;
  return rest;
}

/** Where a tool installed from its publisher's zip lives: for all users when elevated, else for this user. */
export function directToolDirs(env: Record<string, string | undefined>): string[] {
  return [path.join(env.ProgramFiles ?? 'C:\\Program Files', 'Sysinternals'), path.join(env.LOCALAPPDATA ?? '', 'Programs', 'Sysinternals')];
}

/**
 * PowerShell lines that install a tool from its publisher's zip when winget failed: download, check the exe
 * is signed by Microsoft, unpack, and add a Start menu shortcut. Sets $code to 0 on success.
 */
function directInstallScript(tool: ToolDef): string[] {
  const z = tool.windowsZip!;
  const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
  return [
    'if ($code -ne 0) {',
    `  "MK_DIRECT: winget could not install it; downloading it from the publisher instead (${z.url})..."`,
    '  try {',
    "    $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators')",
    "    $dir = if ($admin) { Join-Path $env:ProgramFiles 'Sysinternals' } else { Join-Path $env:LOCALAPPDATA 'Programs\\Sysinternals' }",
    "    $tmp = Join-Path $env:TEMP ('mendkit-' + [guid]::NewGuid())",
    '    New-Item -ItemType Directory -Force -Path $tmp, $dir | Out-Null',
    "    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
    `    Invoke-WebRequest -UseBasicParsing -Uri ${q(z.url)} -OutFile (Join-Path $tmp 'tool.zip')`,
    "    Expand-Archive -Path (Join-Path $tmp 'tool.zip') -DestinationPath (Join-Path $tmp 'x') -Force",
    `    $exe = Join-Path $tmp ('x\\' + ${q(z.exe)})`,
    '    $sig = Get-AuthenticodeSignature -LiteralPath $exe',
    "    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { throw \"the download is not signed by Microsoft ($($sig.Status))\" }",
    "    Copy-Item -Path (Join-Path $tmp 'x\\*') -Destination $dir -Recurse -Force",
    "    $menu = if ($admin) { [Environment]::GetFolderPath('CommonPrograms') } else { [Environment]::GetFolderPath('Programs') }",
    '    $lnk = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $menu ' + q(`${tool.name}.lnk`) + '))',
    `    $lnk.TargetPath = Join-Path $dir ${q(z.exe)}; $lnk.Save()`,
    '    Remove-Item -Recurse -Force $tmp',
    `    "MK_DIRECT_OK: installed in $dir, signed by Microsoft, with a Start menu shortcut."`,
    '    $code = 0',
    '  } catch { "MK_DIRECT_FAILED: $($_.Exception.Message)" }',
    '}',
  ];
}

/** Builds the package-manager command for a tool. The package name comes only from the catalog file. */
export function toolCommand(tool: ToolDef, action: 'install' | 'remove', manager: PackageManager | null = 'winget'): CommandDef {
  const pkg = manager ? tool.packages[manager] : undefined;
  if (!manager || !pkg) throw new Error(`Tool "${tool.id}" has no package for this system`);
  const install = action === 'install';
  const cask = pkg.startsWith('cask:');
  const name = cask ? pkg.slice(5) : pkg;
  const lines: Record<PackageManager, string[]> = {
    winget: install
      ? ['winget.exe', 'install', '--id', name, '-e', '--silent', '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity']
      : ['winget.exe', 'uninstall', '--id', name, '-e', '--silent', '--disable-interactivity'],
    brew: ['brew', install ? 'install' : 'uninstall', ...(cask ? ['--cask'] : []), name],
    apt: [...NONINTERACTIVE, 'apt-get', '-y', install ? 'install' : 'remove', name],
    dnf: ['dnf', '-y', install ? 'install' : 'remove', name],
    pacman: ['pacman', install ? '-S' : '-R', '--noconfirm', name],
    zypper: ['zypper', '--non-interactive', install ? 'install' : 'remove', name],
    flatpak: install ? ['flatpak', 'install', '-y', '--noninteractive', 'flathub', name] : ['flatpak', 'uninstall', '-y', '--noninteractive', name],
  };
  let [exec, ...args] = lines[manager];
  if (manager === 'winget' && install) {
    // winget fails in two common ways that a retry fixes: a package that only installs per user refuses an
    // elevated MendKit (install it for all users instead), and a stale catalog points at a download the
    // publisher has replaced (refresh the catalog, then try again).
    const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
    const script = [
      `$a = @(${args.map(q).join(', ')})`,
      '$out = & winget.exe @a 2>&1 | Out-String; $code = $LASTEXITCODE; $out',
      "if ($code -ne 0 -and $out -match 'administrator context|user scope|0x8A15007D|0x8A150056') {",
      "  'MK_RETRY_MACHINE: installing it for all users instead...'",
      "  $out = & winget.exe @a --scope machine 2>&1 | Out-String; $code = $LASTEXITCODE; $out",
      '}',
      // A dropped download (the publisher's server cut the connection) is tried once more.
      "if ($code -ne 0 -and ('0x{0:X8}' -f $code) -match '80004004|80072EFE|80072EE2|8A150008') { 'MK_RETRY_DOWNLOAD'; Start-Sleep 10; $out = & winget.exe @a 2>&1 | Out-String; $code = $LASTEXITCODE; $out }",
      "if ($code -ne 0 -and $out -match '404|Not found|0x80190194|hash does not match|0x8A150011') {",
      "  'MK_RETRY_SOURCE: refreshing the winget catalog and trying again...'",
      '  winget.exe source update --disable-interactivity 2>&1 | Out-String',
      '  $out = & winget.exe @a 2>&1 | Out-String; $code = $LASTEXITCODE; $out',
      "  if ($code -ne 0 -and $out -match '404|Not found|0x80190194') { 'MK_GONE' }",
      '}',
      ...(tool.windowsZip ? directInstallScript(tool) : []),
      'exit $code',
    ].join('\n');
    exec = 'powershell.exe';
    args = ['-NoProfile', '-NonInteractive', '-Command', script];
  }
  if (!install && (manager === 'apt' || manager === 'dnf' || manager === 'zypper')) {
    // apt, dnf and zypper also remove every package that depends on the one removed, without asking. Removing a
    // tool must never take anything else with it (a desktop meta-package, which a later autoremove would follow):
    // if it would, nothing is removed and the log names what depends on it. rpm's own test removal is asked on
    // dnf and zypper: it counts packages that need the tool's files and libraries, not only its name.
    const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
    const others = manager === 'apt' ? `LC_ALL=C apt-get -s remove ${sq(name)} | awk '/^Remv /{print $2}' | grep -vx ${sq(name)}` : `LC_ALL=C rpm -e --test ${sq(name)} 2>&1 | sed -n 's/.* is needed by (installed) //p' | sort -u`;
    args = ['-c', `others=$(${others}); [ -z "$others" ] || { echo "MK_NEEDED_BY: Not removed, because removing it would also remove: $(echo $others). Remove it by hand if that is intended."; exit 1; }; exec ${[exec, ...args].map(sq).join(' ')}`];
    exec = 'sh';
  }
  return {
    id: `${action}-${tool.id}`,
    name: `${install ? 'Install' : 'Remove'} ${tool.name}`,
    description: tool.description,
    exec,
    args,
    // winget and brew ask for rights themselves; the Linux package managers must run as root.
    admin: manager !== 'winget' && manager !== 'brew' && manager !== 'flatpak',
    typicalMinutes: 3,
    friendly: {
      title: tool.name,
      ok: install ? `${tool.name} was installed.` : `${tool.name} was removed.`,
      problem: install ? `${tool.name} could not be installed.` : `${tool.name} could not be removed. The log says why. If other programs need it, MendKit left everything as it was.`,
      notes: install
        ? [
            { pattern: 'already installed|is already the newest|No newer package versions', level: 'good', message: `${tool.name} is already installed.` },
            { pattern: 'MK_DIRECT_OK', level: 'good', message: `${tool.name} was installed from the publisher's own download (winget's copy was out of date). It is in the Start menu.` },
            { pattern: 'MK_GONE', level: 'problem', message: `The publisher has removed the download that winget's catalog lists for ${tool.name}, and the catalog has not caught up yet. Try again in a day or two, or download it from the publisher's website${tool.windowsDownload ? ` (${tool.windowsDownload.sources[0].page})` : ''}.` },
          ]
        : [{ pattern: 'No installed package found|is not installed|not installed, so not removed|target not found|No such keg|No packages? (marked for removal|to remove)', level: 'good', message: `${tool.name} was not installed, so there was nothing to remove.` }],
    },
  };
}

/** The command that exits 0 when a tool is installed. */
export function toolCheckCommand(tool: ToolDef, manager: PackageManager): string[] {
  const pkg = tool.packages[manager]!;
  const cask = pkg.startsWith('cask:');
  const name = cask ? pkg.slice(5) : pkg;
  switch (manager) {
    case 'winget':
      return ['winget.exe', 'list', '--id', name, '-e', '--accept-source-agreements', '--disable-interactivity'];
    case 'brew':
      return ['brew', 'list', ...(cask ? ['--cask'] : ['--formula']), name];
    case 'apt':
      // Not "dpkg -s": that also succeeds for a removed package whose settings files were left behind.
      return ['sh', '-c', `dpkg-query -W -f='\${db:Status-Status}' '${name}' 2>/dev/null | grep -qx installed`];
    case 'pacman':
      return ['pacman', '-Q', name];
    case 'flatpak':
      return ['flatpak', 'info', name];
    default:
      return ['rpm', '-q', name];
  }
}

/** Commands that together list every installed package for a package manager (winget is handled by an export file instead). */
export function installedListCommands(manager: PackageManager): string[][] {
  switch (manager) {
    case 'brew':
      return [['brew', 'list', '--formula', '-1'], ['brew', 'list', '--cask', '-1']];
    case 'apt':
      return [['dpkg-query', '-W', '-f=${Package} ${db:Status-Status}\n']];
    case 'pacman':
      return [['pacman', '-Qq']];
    case 'flatpak':
      return [['flatpak', 'list', '--app', '--columns=application']];
    case 'dnf':
    case 'zypper':
      return [['rpm', '-qa', '--qf', '%{NAME}\n']];
    default:
      return [];
  }
}

/** Which catalog tools are installed, given the output of each command from installedListCommands (or winget package ids). */
export function installedTools(tools: ToolDef[], manager: PackageManager, outputs: string[]): string[] {
  const names = new Set<string>();
  outputs.forEach((out, i) => {
    for (const raw of out.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      if (manager === 'apt') {
        const [name, status] = line.split(' ');
        if (status === 'installed') names.add(name.toLowerCase());
      } else names.add((manager === 'brew' && i === 1 ? 'cask:' : '') + line.toLowerCase());
    }
  });
  return tools
    .filter((t) => {
      const pkg = t.packages[manager]?.toLowerCase();
      if (!pkg) return false;
      // "GIMP.GIMP.3" still means GIMP: a winget id matches exactly or as a dotted prefix.
      return names.has(pkg) || (manager === 'winget' && [...names].some((n) => n.startsWith(pkg + '.')));
    })
    .map((t) => t.id);
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Shell functions for the root shell's watcher: `__mk_tree PID` prints every program PID started, and the ones
 * those started, found with pgrep or, where pgrep is not installed, from /proc.
 */
export const CHILD_TREE_SH = `__mk_proc() { w=$1; for s in /proc/[0-9]*/stat; do l=$(cat "$s" 2>/dev/null) || continue; r=\${l##*") "}; set -- $r; [ "$2" = "$w" ] && { s=\${s#/proc/}; echo "\${s%/stat}"; }; done; }; __mk_tree() { for p in $(pgrep -P "$1" 2>/dev/null || __mk_proc "$1"); do echo "$p"; __mk_tree "$p"; done; }`;

/**
 * One root shell for the length of a run on macOS and Linux, so the user is asked for their
 * password once instead of once per step. Only catalog command lines are ever written to it.
 */
export class PrivilegedShell {
  private buf = '';
  private dead = false;
  private wake: (() => void) | null = null;
  private readonly marker = `__MENDKIT_${Math.random().toString(36).slice(2)}__`;
  private stopDir: string | null = null;
  private stopFile: string | null = null;
  private steps = 0;

  /** A fresh file name for "stop this command", in a folder only this account can write to. */
  private newStopFile(): string | null {
    try {
      this.stopDir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'mendkit-stop-'));
      this.stopFile = path.join(this.stopDir, `stop-${++this.steps}`);
      return this.stopFile;
    } catch {
      this.stopFile = null;
      return null;
    }
  }
  private clearStopFile(): void {
    if (this.stopFile) fs.rmSync(this.stopFile, { force: true });
    this.stopFile = null;
  }

  constructor(private child: ChildProcess) {
    const onData = (d: Buffer) => {
      this.buf += d.toString('utf8');
      this.wake?.();
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const end = () => {
      this.dead = true;
      this.wake?.();
    };
    child.on('close', end);
    child.on('error', end);
    child.stdin?.on('error', end);
  }

  /**
   * Asks the root shell to stop the command it is running. The shell and what it runs belong to root, so a
   * signal from this account cannot reach them; instead a watcher inside the shell looks for this file once
   * a second and stops the command itself.
   */
  stopCurrent(): void {
    if (this.dead || !this.stopFile) return;
    try {
      fs.writeFileSync(this.stopFile, '');
    } catch {
      /* the run ends on its own */
    }
  }

  /** Runs one command line as root. Resolves to its exit code, or null if the shell is gone (password refused). */
  async run(exec: string, args: string[], write: (t: string) => void): Promise<number | null> {
    if (this.dead) return null;
    const line = [exec, ...args].map(shq).join(' ');
    const stop = this.newStopFile();
    if (!stop) {
      this.child.stdin?.write(`${line} </dev/null 2>&1; printf '\\n${this.marker} %d\\n' $?\n`);
    } else {
      // The command runs in the background of the root shell with a watcher beside it. When the stop file
      // appears, the watcher asks the command to stop, then every program it started (and those started by
      // them), and gives them ten seconds to tidy up before ending them for good. The programs are found with
      // pgrep, or from /proc where pgrep is not installed (minimal Linux systems without procps).
      const f = shq(stop);
      const watcher = `( ${CHILD_TREE_SH}; while kill -0 $__mk 2>/dev/null; do if [ -e ${f} ]; then c=$(__mk_tree $__mk); kill -TERM $__mk 2>/dev/null; sleep 1; [ -n "$c" ] && kill -TERM $c 2>/dev/null; n=0; while kill -0 $__mk 2>/dev/null && [ $n -lt 10 ]; do sleep 1; n=$((n+1)); done; [ -n "$c" ] && kill -KILL $c 2>/dev/null; kill -KILL $__mk 2>/dev/null; break; fi; sleep 1; done ) </dev/null >/dev/null 2>&1 &`;
      this.child.stdin?.write(`${line} </dev/null 2>&1 &\n__mk=$!\n${watcher}\nwait $__mk; printf '\\n${this.marker} %d\\n' $?\n`);
    }
    const re = new RegExp(`\\n?${this.marker} (\\d+)\\n`);
    for (;;) {
      const m = re.exec(this.buf);
      if (m) {
        if (m.index > 0) write(this.buf.slice(0, m.index) + '\n');
        this.buf = this.buf.slice(m.index + m[0].length);
        this.clearStopFile();
        return Number(m[1]);
      }
      // Pass output along as it arrives, keeping back enough to recognise the marker.
      const keep = this.marker.length + 8;
      if (this.buf.length > keep) {
        write(this.buf.slice(0, this.buf.length - keep));
        this.buf = this.buf.slice(this.buf.length - keep);
      }
      if (this.dead) {
        if (this.buf.trim()) write(this.buf);
        this.buf = '';
        this.clearStopFile();
        return null;
      }
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }

  close(): void {
    try {
      this.child.stdin?.end();
    } catch {
      /* already closed */
    }
    if (this.stopDir) fs.rmSync(this.stopDir, { recursive: true, force: true });
    this.stopDir = null;
    this.stopFile = null;
  }
}
