import { app, BrowserWindow, ipcMain, net, shell } from 'electron';
import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { thisComputer } from '../engine/appsettings';
import { onPath } from '../engine/catalog';
import { ActionStep, Engine } from '../engine/runner';
import { requireConfirmed, SAFETY_NET } from '../engine/safety';
import { Catalog, CommandDef, Platform, RunSummary } from '../engine/types';
import { adwcleanerArgs, clamscanArgs, clamTargets, DEFENDER_FULL, ESET_SCANNER, Finding, freshclamConfig, newJob, OFFLINE_SCAN, Outcome, parseAdwLog, parseClamscan, parseRkhunter, recordStep, rkhunterAdvice, RKHUNTER_ARGS, runRefusal, skipStep, StepRecord, VirusJob, virusPlan, VirusStepId, virusSummary, xprotectVerdict } from '../engine/virus';
import { scriptsDir } from './paths';
import { resultSteps, saveResults, streamRun } from './seclib';
import { isElevated } from './system';
import { defenderHistory, downloadEset, findAdwcleaner, look, malwarebytesProgram, malwarebytesReports, newestAdwLog, offlineLog, xprotectFacts } from './virusprobe';

/**
 * Virus removal (Technician mode): the guided job. The plan and its rules are in src/engine/virus.ts; this runs
 * each step through the engine (so it is logged and shown in the bottom panel), keeps the job's record in MendKit's
 * data folder (it survives the offline scan's restart), and writes the before-and-after summary to Reports.
 *
 * Every step asks first on the screen, and the main process refuses without that confirmation. Removal of remote
 * access programs, hijacked settings and browser items goes through those screens' own handlers, with their own
 * questions; their results are recorded here.
 */
export function registerVirus(ctx: { engine: Engine; catalog: Catalog; getWin: () => BrowserWindow | null; technician: () => boolean; noteToolRun: (s: RunSummary) => void }): void {
  const { engine, catalog } = ctx;
  const platform = process.platform as Platform;
  // One job per computer: MendKit from a USB stick must never carry one customer's job onto the next computer.
  const jobFile = () => path.join(app.getPath('userData'), `virus-job-${crypto.createHash('sha256').update(thisComputer()).digest('hex').slice(0, 16)}.json`);
  const quarantineFile = () => path.join(app.getPath('userData'), 'quarantine.json');
  const read = (): VirusJob | null => {
    try {
      const j = JSON.parse(fs.readFileSync(jobFile(), 'utf8')) as VirusJob;
      return j && j.platform === platform && Array.isArray(j.chosen) ? j : null;
    } catch {
      return null;
    }
  };
  const save = (j: VirusJob) => fs.writeFileSync(jobFile(), JSON.stringify(j, null, 2));
  const update = (fn: (j: VirusJob) => VirusJob): VirusJob => {
    const j = read();
    if (!j) throw new Error('There is no virus removal job. Start one first.');
    const n = fn(j);
    save(n);
    return n;
  };
  const techOnly = () => {
    if (!ctx.technician()) throw new Error('Virus removal is a technician job: turn on Technician mode first.');
  };
  const opts = () => ({ elevated: isElevated() });
  const toolInstalled = (id: string) => {
    if (platform === 'win32') return id === 'malwarebytes' ? !!malwarebytesProgram() : id === 'adwcleaner' ? !!findAdwcleaner() : false;
    return onPath(id === 'clamav' ? 'clamscan' : id);
  };
  /** Installs a catalog tool when it is missing, recorded so the Undo Center can remove it again. */
  const ensureTool = async (id: string): Promise<string | null> => {
    if (toolInstalled(id)) return null;
    if (!catalog.tools.some((t) => t.id === id) || !catalog.manager) return `${id} is not installed, and MendKit cannot install it on this computer. Install it by hand, then run this step again.`;
    const s = await engine.runTool(id, 'install', opts());
    ctx.noteToolRun(s);
    return s.steps[0]?.status === 'ok' || toolInstalled(id) ? null : `${catalog.tools.find((t) => t.id === id)!.name} could not be installed: ${s.steps[0]?.friendly.message ?? 'see the log'}`;
  };
  const done = (id: VirusStepId, patch: Partial<StepRecord>) => update((j) => recordStep(j, id, { state: 'done', ...patch }));

  ipcMain.handle('virus-plan', () => {
    const plan = virusPlan(platform);
    return {
      platform,
      elevated: isElevated(),
      steps: plan.map((s) => ({ id: s.id, title: s.title, about: s.about, preview: s.preview[platform] ?? '', minutes: s.minutes, defaultOn: s.defaultOn, how: s.how, restarts: !!s.restarts, homeUseOnly: !!s.homeUseOnly, tools: (s.tools?.[platform] ?? []).map((t) => ({ id: t, name: catalog.tools.find((x) => x.id === t)?.name ?? t, installed: toolInstalled(t) })) })),
      job: read(),
    };
  });

  ipcMain.handle('virus-start', (_e, chosen: string[], replace?: boolean) => {
    techOnly();
    const cur = read();
    if (cur && !cur.finished && replace !== true) throw new Error('A virus removal job is already under way. Continue it, or confirm starting a new one.');
    const j = newJob(platform, Array.isArray(chosen) ? chosen.map(String) : []);
    save(j);
    return j;
  });

  ipcMain.handle('virus-skip', (_e, id: VirusStepId, reason: string) => {
    techOnly();
    return update((j) => skipStep(j, id, String(reason ?? '')));
  });

  ipcMain.handle('virus-abandon', () => {
    // Only MendKit's own record: nothing on the computer changes.
    fs.rmSync(jobFile(), { force: true });
    return null;
  });

  ipcMain.handle('virus-run', async (_e, id: VirusStepId, confirmed?: boolean): Promise<{ summary: RunSummary | null; job: VirusJob }> => {
    requireConfirmed(confirmed, 'Running a virus removal step');
    techOnly();
    const job = read();
    if (!job) throw new Error('There is no virus removal job. Start one first.');
    const why = runRefusal(job, id);
    if (why) throw new Error(why);
    const since = job.started;
    let summary: RunSummary | null = null;
    switch (id) {
      case 'safety-net': {
        const net = catalog.commands.get(SAFETY_NET[platform]);
        if (!net) throw new Error('This computer has no way to save a safety point. Skip this step with a reason.');
        summary = await engine.runSteps('virus-safety-net', 'Virus removal: safety point', 'recipe', [net], opts());
        const ok = summary.steps[0]?.status === 'ok';
        // A safety point that failed is not passed over by itself: run it again, or skip it with a reason.
        return { summary, job: update((j) => recordStep(j, id, { state: ok ? 'done' : 'pending', notes: [summary!.steps[0]?.friendly.message ?? ''] })) };
      }
      case 'look': {
        let items: Awaited<ReturnType<typeof look>> = [];
        summary = await engine.runActions('virus-look', 'Virus removal: what is running and starting', 'recipe', [{ id: 'virus-look', name: 'Read what starts with the computer', admin: false, ok: 'The startup list was read.', problem: 'The startup list could not be read.', action: async (write) => {
          items = await look(platform, scriptsDir());
          for (const i of items) write(`${i.kind}: ${i.name} -> ${i.command}${i.suspicious ? `  [SUSPICIOUS: ${i.suspicious}]` : ''}\n`);
          const n = items.filter((i) => i.suspicious).length;
          write(n ? `MK_LOOK_SUSPICIOUS ${n}\n` : 'MK_LOOK_CLEAN\n');
          return { ok: true };
        }, notes: [{ pattern: 'MK_LOOK_SUSPICIOUS (\\d+)', level: 'attention', message: '$1 startup entries look suspicious. They are listed in the summary; the scans that follow may remove them.' }] }], opts());
        return { summary, job: update((j) => ({ ...recordStep(j, id, { state: 'done' }), before: items })) };
      }
      case 'defender': {
        const upd = catalog.commands.get('defender-update');
        let found: Finding[] = [];
        let off = false;
        const history: ActionStep = { id: 'virus-defender-history', name: 'Read what Defender found', admin: true, ok: 'Defender\'s history was read.', problem: 'Defender\'s history could not be read.', notes: [{ pattern: 'MK_DEFENDER_FOUND (\\d+)', level: 'attention', message: 'Defender found $1 item(s) during this job. The summary lists each one and what Defender did with it.' }, { pattern: 'MK_DEFENDER_OFF', level: 'attention', message: 'Microsoft Defender is not the active antivirus. Run a full scan from the antivirus that is, and note what it found.' }, { pattern: 'MK_DEFENDER_NONE', level: 'good', message: 'Defender found nothing during this job.' }], action: async (write) => {
          const h = await defenderHistory(since);
          if (!h.readable) return { ok: false, note: 'Defender did not answer. Open Windows Security, Protection history.' };
          found = h.findings;
          off = h.enabled === false;
          for (const f of found) write(`${f.name} (${f.severity ?? 'unknown'}): ${f.where} -> ${f.outcome}\n`);
          write(off ? 'MK_DEFENDER_OFF\n' : found.length ? `MK_DEFENDER_FOUND ${found.length}\n` : 'MK_DEFENDER_NONE\n');
          return { ok: true };
        } };
        summary = await engine.runSteps('virus-defender', 'Virus removal: Microsoft Defender', 'recipe', [...(upd ? [upd] : []), DEFENDER_FULL, history], opts());
        const scanOk = summary.steps.find((s) => s.command === DEFENDER_FULL.id)?.status === 'ok';
        return { summary, job: update((j) => recordStep(j, id, { state: scanOk || found.length ? 'done' : 'failed', found, notes: [off ? 'Defender is not the active antivirus.' : scanOk ? 'Full scan finished.' : 'The full scan did not finish.'] })) };
      }
      case 'xprotect': {
        let found: Finding[] = [];
        summary = await engine.runActions('virus-xprotect', 'Virus removal: XProtect and Gatekeeper', 'recipe', [{ id: 'virus-xprotect', name: 'XProtect and Gatekeeper', admin: false, ok: 'XProtect is up to date and Gatekeeper is on.', problem: 'XProtect could not be read.', notes: [{ pattern: 'MK_XPROTECT_ISSUES', level: 'attention', message: 'XProtect or Gatekeeper needs attention; the summary says what to change.' }], action: async (write) => {
          const f = await xprotectFacts();
          write(`XProtect ${f.version || 'unknown'}, last updated ${f.lastUpdate ?? 'unknown'}; Gatekeeper ${f.gatekeeper === null ? 'unknown' : f.gatekeeper ? 'on' : 'off'}; security responses ${f.autoSecurity === null ? 'unknown' : f.autoSecurity ? 'on' : 'off'}\n`);
          found = xprotectVerdict(f);
          if (found.length) write('MK_XPROTECT_ISSUES\n');
          return { ok: true };
        } }], opts());
        return { summary, job: update((j) => recordStep(j, id, { state: 'done', found })) };
      }
      case 'clamav': {
        const missing = await ensureTool('clamav');
        if (missing) return { summary: null, job: update((j) => recordStep(j, id, { state: 'pending', notes: [missing] })) };
        const dir = path.join(app.getPath('userData'), 'clamav');
        const db = path.join(dir, 'db');
        fs.mkdirSync(db, { recursive: true });
        fs.writeFileSync(path.join(dir, 'freshclam.conf'), freshclamConfig(db));
        const fresh: CommandDef = { id: 'virus-freshclam', name: 'Download ClamAV\'s virus definitions', description: '', exec: 'freshclam', args: [`--config-file=${path.join(dir, 'freshclam.conf')}`, `--datadir=${db}`], admin: false, literalArgs: true, typicalMinutes: 5, timeoutMinutes: 30, okExitCodes: [0, 1], safety: { level: 'routine' }, friendly: { title: 'ClamAV definitions', ok: 'ClamAV\'s virus definitions are up to date.', problem: 'ClamAV\'s definitions could not be downloaded. Check the internet connection; ClamAV\'s servers also refuse very old ClamAV versions, so update the system first.' } };
        let found: Finding[] = [];
        const scan: ActionStep = { id: 'virus-clamscan', name: 'Scan with ClamAV', admin: false, ok: 'ClamAV found nothing.', problem: 'ClamAV could not finish its scan.', notes: [{ pattern: 'MK_CLAM_FOUND (\\d+)', level: 'attention', message: 'ClamAV found $1 file(s). Tick the ones to quarantine on the virus removal screen.' }], action: async (write, signal) => {
          const targets = clamTargets(platform, os.homedir(), (x) => fs.existsSync(x));
          const r = await streamRun('clamscan', clamscanArgs(db, targets), write, signal, 4 * 3600 * 1000);
          if (r.code === null) return { ok: false, note: r.timedOut ? 'The scan took more than four hours and was stopped.' : 'The scan was stopped.' };
          const p = parseClamscan(r.out);
          found = p.findings;
          if (r.code === 2 && !found.length) return { ok: false, note: 'ClamAV reported an error. The log says which.' };
          if (found.length) write(`MK_CLAM_FOUND ${found.length}\n`);
          return { ok: true };
        } };
        summary = await engine.runSteps('virus-clamav', 'Virus removal: ClamAV', 'recipe', [fresh, scan], opts());
        const ok = summary.steps.find((s) => s.command === 'virus-clamscan')?.status === 'ok';
        return { summary, job: update((j) => recordStep(j, id, { state: !ok ? 'failed' : found.length ? 'waiting' : 'done', found, notes: [ok ? `${found.length} found` : 'The scan did not finish.'] })) };
      }
      case 'rkhunter': {
        const missing = await ensureTool('rkhunter');
        if (missing) return { summary: null, job: update((j) => recordStep(j, id, { state: 'pending', notes: [missing] })) };
        const cmd: CommandDef = { id: 'virus-rkhunter', name: 'rkhunter check', description: '', exec: 'rkhunter', args: RKHUNTER_ARGS, admin: true, typicalMinutes: 5, timeoutMinutes: 60, okExitCodes: [0, 1], safety: { level: 'read' }, friendly: { title: 'rkhunter', ok: 'rkhunter finished. Any warnings are in the summary.', problem: 'rkhunter could not finish.' } };
        summary = await engine.runSteps('virus-rkhunter', 'Virus removal: rkhunter', 'recipe', [cmd], opts());
        let log = '';
        try {
          log = fs.readFileSync(summary.logFile, 'utf8');
        } catch {
          /* no log */
        }
        const w = parseRkhunter(log).warnings;
        const found: Finding[] = w.map((x) => ({ source: 'rkhunter', name: x.slice(0, 120), where: '', outcome: 'reported' as Outcome, why: rkhunterAdvice(x) }));
        return { summary, job: update((j) => recordStep(j, id, { state: summary!.steps[0]?.status === 'ok' ? 'done' : 'failed', found })) };
      }
      case 'malwarebytes': {
        if (platform !== 'win32') throw new Error('Malwarebytes is used on Windows only in this job.');
        const missing = await ensureTool('malwarebytes');
        if (missing) return { summary: null, job: update((j) => recordStep(j, id, { state: 'pending', notes: [missing] })) };
        const exe = malwarebytesProgram();
        if (!exe) throw new Error('Malwarebytes was installed, but its program was not found. Open it from the Start menu.');
        spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
        return { summary: null, job: update((j) => recordStep(j, id, { state: 'waiting', notes: ['Malwarebytes is open. Click Scan there, then Quarantine, then read its report here.'] })) };
      }
      case 'adwcleaner': {
        if (platform !== 'win32') throw new Error('AdwCleaner is for Windows.');
        const missing = await ensureTool('adwcleaner');
        if (missing) return { summary: null, job: update((j) => recordStep(j, id, { state: 'pending', notes: [missing] })) };
        let found: Finding[] = [];
        summary = await engine.runActions('virus-adwcleaner', 'Virus removal: AdwCleaner scan', 'recipe', [adwStep('scan', (f) => (found = f))], opts());
        const ok = summary.steps[0]?.status === 'ok';
        return { summary, job: update((j) => recordStep(j, id, { state: !ok ? 'failed' : found.length ? 'waiting' : 'done', found })) };
      }
      case 'eset': {
        if (platform !== 'win32') throw new Error('ESET Online Scanner is for Windows.');
        summary = await engine.runActions('virus-eset', 'Virus removal: ESET Online Scanner', 'recipe', [{ id: 'virus-eset', name: 'Download and open ESET Online Scanner', admin: false, ok: 'ESET Online Scanner is open. Choose Full scan; when it finishes, type its results into MendKit.', problem: 'ESET Online Scanner could not be downloaded.', action: async (write) => {
          const dir = path.join(app.getPath('temp'), 'mendkit-eset');
          const d = await downloadEset(dir, (u) => net.fetch(u));
          write(`Downloaded from ${ESET_SCANNER.url}, signed by ${d.signer}.\n`);
          spawn(d.file, [], { detached: true, stdio: 'ignore' }).unref();
          return { ok: true };
        } }], opts());
        const ok = summary.steps[0]?.status === 'ok';
        if (!ok) shell.openExternal(ESET_SCANNER.page);
        return { summary, job: update((j) => recordStep(j, id, { state: ok ? 'waiting' : 'pending', notes: [ok ? 'ESET Online Scanner is open.' : `It could not be downloaded; ESET's page (${ESET_SCANNER.page}) was opened instead.`] })) };
      }
      case 'remote':
      case 'hijack':
      case 'browser':
        throw new Error('Scan from the job screen: these use their own screens\' scans and questions, and the results are recorded here.');
      case 'offline':
        throw new Error('Start the offline scan with its own button: it restarts the computer.');
      case 'summary':
        throw new Error('Use "Write the before-and-after summary".');
    }
    throw new Error('Unknown step');
  });

  /** AdwCleaner's scan or clean as one built-in step, reading the log it writes. */
  function adwStep(mode: 'scan' | 'clean', got: (f: Finding[]) => void): ActionStep {
    return {
      id: `virus-adwcleaner-${mode}`,
      name: mode === 'scan' ? 'AdwCleaner scan' : 'AdwCleaner: quarantine what it found',
      admin: true,
      ok: mode === 'scan' ? 'AdwCleaner\'s scan finished.' : 'AdwCleaner moved what it found to its quarantine.',
      problem: mode === 'scan' ? 'AdwCleaner\'s scan did not finish.' : 'AdwCleaner\'s clean did not finish.',
      notes: [{ pattern: 'MK_ADW_FOUND (\\d+)', level: 'attention', message: 'AdwCleaner found $1 item(s). Review them on the virus removal screen.' }, { pattern: 'MK_ADW_REBOOT', level: 'attention', message: 'AdwCleaner finishes some items at the next restart. Restart the computer before handing it back.' }],
      action: async (write, signal) => {
        const exe = findAdwcleaner();
        if (!exe) return { ok: false, note: 'AdwCleaner was not found. Install it from Tools.' };
        const t0 = Date.now();
        const r = await streamRun(exe, adwcleanerArgs(mode), write, signal, 45 * 60 * 1000);
        const log = newestAdwLog(t0, 'C:\\AdwCleaner\\Logs', mode === 'scan' ? 'S' : 'C');
        if (!log) return { ok: false, note: r.code === null ? 'AdwCleaner was stopped before it wrote its report.' : 'AdwCleaner wrote no report. Open it from the Start menu to see why.' };
        const p = parseAdwLog(log.text);
        write(`Report: ${log.file}\n`);
        got(p.findings);
        if (p.findings.length && mode === 'scan') write(`MK_ADW_FOUND ${p.findings.length}\n`);
        if (p.rebootNeeded) write('MK_ADW_REBOOT\n');
        return { ok: true };
      },
    };
  }

  ipcMain.handle('virus-adw-clean', async (_e, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Quarantining what AdwCleaner found');
    techOnly();
    const j = read();
    if (j?.steps.adwcleaner?.state !== 'waiting') throw new Error('Run AdwCleaner\'s scan first.');
    let found: Finding[] = [];
    const summary = await engine.runActions('virus-adwcleaner', 'Virus removal: AdwCleaner quarantine', 'recipe', [adwStep('clean', (f) => (found = f))], opts());
    const ok = summary.steps[0]?.status === 'ok';
    return { summary, job: update((x) => recordStep(x, 'adwcleaner', ok ? { state: 'done', found } : { state: 'waiting', notes: ['The clean did not finish.'] })) };
  });

  ipcMain.handle('virus-mbam-read', () => {
    techOnly();
    const j = read();
    if (!j || j.steps.malwarebytes?.state !== 'waiting') throw new Error('Open Malwarebytes from this job first.');
    const r = malwarebytesReports(new Date(j.started).getTime());
    const notes = [r.files ? `${r.files} Malwarebytes report(s) since the job started${r.unreadable ? `, ${r.unreadable} not readable by MendKit (open them in Malwarebytes, Reports)` : ''}.` : 'Malwarebytes has written no report since the job started. Run its scan first, or skip this step with a reason.'];
    if (!r.files) return update((x) => recordStep(x, 'malwarebytes', { state: 'waiting', notes }));
    return done('malwarebytes', { found: r.findings, notes });
  });

  /** Quarantines ClamAV's findings that were ticked: moved into MendKit's quarantine, listed in the Undo Center. */
  ipcMain.handle('virus-clam-quarantine', async (_e, files: string[], confirmed?: boolean): Promise<{ summary: RunSummary; job: VirusJob }> => {
    requireConfirmed(confirmed, 'Quarantining files');
    techOnly();
    const j = read();
    const rec = j?.steps.clamav;
    if (!j || rec?.state !== 'waiting') throw new Error('Run the ClamAV scan first.');
    const want = new Set((Array.isArray(files) ? files : []).map(String));
    const pick = rec.found.filter((f) => want.has(f.where));
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // On this computer, in MendKit's usual folder in the account's settings folder: never in a portable copy's data
    // folder on the technician's USB stick (an infected file must not travel to the next customer).
    const dir = path.join(app.getPath('appData'), 'MendKit', 'Quarantine', `virus-${stamp}`);
    const moved = new Map<string, string>();
    const step: ActionStep = { id: 'virus-clam-quarantine', name: `Quarantine ${pick.length} file(s)`, admin: false, ok: 'The files are in MendKit\'s quarantine. The Undo Center can put each one back.', problem: 'Some files could not be moved. The log names them.', action: async (write) => {
      fs.mkdirSync(dir, { recursive: true });
      const list: { id: string; tool: string; from: string; to: string; when: string; computer: string }[] = [];
      let failed = 0;
      for (const [i, f] of pick.entries()) {
        const to = path.join(dir, `${i}-${path.basename(f.where)}.quarantined`);
        try {
          if (!fs.lstatSync(f.where).isFile()) throw new Error('not a file');
          fs.renameSync(f.where, to);
          fs.chmodSync(to, 0o600);
          moved.set(f.where, to);
          list.push({ id: `${stamp}-${path.basename(to)}`, tool: `ClamAV: ${f.name}`, from: f.where, to, when: new Date().toISOString(), computer: thisComputer() });
          write(`Quarantined ${f.where}\n`);
        } catch (e) {
          failed++;
          write(`COULD_NOT_MOVE ${f.where}: ${(e as Error).message}\n`);
        }
      }
      let q: unknown[] = [];
      try {
        q = JSON.parse(fs.readFileSync(quarantineFile(), 'utf8'));
      } catch {
        /* first one */
      }
      if (list.length) fs.writeFileSync(quarantineFile(), JSON.stringify([...(Array.isArray(q) ? q : []), ...list], null, 2));
      return failed ? { ok: false, note: `${failed} file(s) could not be moved (they need administrator rights, or are in use).` } : { ok: true };
    } };
    const summary = await engine.runActions('virus-clam-quarantine', 'Virus removal: quarantine ClamAV findings', 'recipe', [step], opts());
    const found = rec.found.map((f) => (moved.has(f.where) ? { ...f, outcome: 'quarantined' as Outcome, why: `In MendKit's quarantine (${moved.get(f.where)}); the Undo Center can put it back.` } : want.has(f.where) ? { ...f, outcome: 'failed' as Outcome, why: 'Could not be moved: it needs administrator rights or is in use. Move or delete it by hand.' } : { ...f, why: 'Not ticked: the technician kept it (check it is a false alarm).' }));
    return { summary, job: update((x) => recordStep(x, 'clamav', { state: 'done', found })) };
  });

  /** Results from the remote access, hijacked settings and browser screens, and what the technician read from ESET. */
  ipcMain.handle('virus-record', (_e, id: VirusStepId, data: { found?: { name: string; where?: string }[]; acted?: { name: string; where?: string; outcome: string; why?: string }[]; eset?: { found: number; cleaned: boolean; names: string } }) => {
    techOnly();
    const j = read();
    if (!j || !['remote', 'hijack', 'browser', 'eset'].includes(id) || !j.chosen.includes(id)) throw new Error('That step is not part of this job.');
    const order = runRefusal(j, id);
    if (order) throw new Error(order);
    if (id === 'eset' && j.steps.eset?.state !== 'waiting') throw new Error('Open ESET Online Scanner from this job first.');
    const s = (v: unknown, n = 300) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
    const source = id === 'remote' ? 'Remote access audit' : id === 'hijack' ? 'Hijacked settings' : id === 'browser' ? 'Browser cleanup' : 'ESET Online Scanner';
    let found: Finding[] = [];
    if (id === 'eset') {
      const n = Math.max(0, Math.min(10000, Math.floor(Number(data?.eset?.found) || 0)));
      const names = s(data?.eset?.names, 600);
      found = n ? [{ source, name: `${n} detection${n === 1 ? '' : 's'}${names ? `: ${names}` : ''}`, where: 'as read from ESET\'s results by the technician', outcome: data?.eset?.cleaned ? 'quarantined' : 'left', why: data?.eset?.cleaned ? undefined : 'ESET did not clean them all; open its results and choose what to do with each.' }] : [];
    } else {
      const acted = (Array.isArray(data?.acted) ? data.acted : []).slice(0, 500).map((a) => ({ source, name: s(a.name, 200), where: s(a.where), outcome: (['removed', 'cleaned', 'quarantined', 'failed'].includes(a.outcome) ? a.outcome : 'reported') as Outcome, why: a.why ? s(a.why) : undefined }));
      const key = (x: { name: string; where?: string }) => `${s(x.name, 200)}|${s(x.where)}`;
      const actedKeys = new Set(acted.map(key));
      const kept = (Array.isArray(data?.found) ? data.found : []).slice(0, 500).filter((f) => !actedKeys.has(key(f))).map((f) => ({ source, name: s(f.name, 200), where: s(f.where), outcome: 'left' as Outcome, why: 'Not ticked: the technician kept it (for example, something the owner uses).' }));
      found = [...acted, ...kept];
    }
    return done(id, { found });
  });

  ipcMain.handle('virus-finish-step', (_e, id: VirusStepId) => {
    techOnly();
    const j = read();
    if (!j || !['malwarebytes', 'adwcleaner', 'clamav'].includes(id) || j.steps[id]?.state !== 'waiting') throw new Error('That step is not waiting for you.');
    // Leaving what a scan found: each item stays listed as found and not removed, with the reason.
    return done(id, { found: (j.steps[id]?.found ?? []).map((f) => (f.outcome === 'left' ? { ...f, why: 'The technician chose to leave it (checked with the owner).' } : f)) });
  });

  ipcMain.handle('virus-offline-start', async (_e, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Restarting into the offline scan');
    techOnly();
    if (platform !== 'win32') throw new Error('The offline scan is part of Microsoft Defender on Windows.');
    const j = read();
    if (!j) throw new Error('There is no virus removal job. Start one first.');
    const why = runRefusal(j, 'offline');
    if (why) throw new Error(why);
    // Saved before Windows restarts, so the job carries on afterwards.
    save({ ...recordStep(j, 'offline', { state: 'waiting', notes: ['Restarted into the offline scan.'] }), offline: { startedAt: new Date().toISOString() } });
    const summary = await engine.runSteps('virus-offline', 'Virus removal: offline scan', 'recipe', [OFFLINE_SCAN], opts());
    if (summary.steps[0]?.status !== 'ok') save({ ...recordStep(read()!, 'offline', { state: 'pending', notes: [summary.steps[0]?.friendly.message ?? ''] }), offline: undefined });
    return { summary, job: read() };
  });

  ipcMain.handle('virus-offline-result', async () => {
    techOnly();
    const j = read();
    if (!j?.offline) throw new Error('The offline scan has not been started in this job.');
    const h = await defenderHistory(j.offline.startedAt.replace(/\.\d+Z$/, 'Z'));
    const log = offlineLog();
    const lines = [{ id: 'virus-offline-result', title: 'Microsoft Defender offline scan', level: (h.findings.length ? 'attention' : log.ran && !log.ok ? 'attention' : 'good') as 'attention' | 'good', message: h.findings.length ? `The offline scan (or Defender since then) found ${h.findings.length} item(s); the summary lists each and what Defender did.` : log.ok ? 'The offline scan finished and found nothing.' : log.readable && log.ran ? `The offline scan ended with code ${log.code || 'unknown'}. Run it again, or check Windows Security, Protection history.` : 'Defender has no new findings since the offline scan started. (Windows keeps no other record of a clean offline scan.)' }];
    const summary = await engine.runActions('virus-offline-result', 'Virus removal: offline scan result', 'recipe', resultSteps(lines), opts());
    const n = { ...recordStep(j, 'offline', { state: 'done', found: h.findings, notes: [lines[0].message] }), offline: { ...j.offline, read: true } };
    save(n);
    return { summary, job: n };
  });

  ipcMain.handle('virus-summary', async (): Promise<{ summary: RunSummary; job: VirusJob }> => {
    techOnly();
    const j = read();
    if (!j) throw new Error('There is no virus removal job.');
    const why = runRefusal(j, 'summary');
    if (why) throw new Error(why);
    const after = j.before ? await look(platform, scriptsDir()) : undefined;
    const withAfter: VirusJob = { ...j, after };
    const lines = virusSummary(withAfter);
    const summary = await saveResults(engine, 'virus-removal', 'Virus removal: before and after', 'recipe', lines.map((l) => ({ ...l, detail: l.detail })));
    const fin: VirusJob = { ...recordStep(withAfter, 'summary', { state: 'done' }), finished: new Date().toISOString(), summaryLog: summary.logFile };
    save(fin);
    return { summary, job: fin };
  });

}
