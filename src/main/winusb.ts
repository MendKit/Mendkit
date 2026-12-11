import { app, BrowserWindow, dialog, ipcMain, net } from 'electron';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { DiskFacts, diskFingerprint, diskLine, gbs } from '../engine/disks';
import { ActionStep, Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { CommandDef, RunSummary } from '../engine/types';
import { buildUnattend, KEYBOARDS, optionProblems, redactUnattend, REGIONS, TIME_ZONES, UnattendOptions, validateUnattend } from '../engine/unattend';
import { checkIso, IsoCheck, isoLanguage, linuxWriteScript, macWriteScript, mergeVentoyJson, pickSetupDrivers, stickExtras, windowsWriteScript, writeProgress } from '../engine/winusb';
import { diskOfPath, listDisks, onPathPosix } from './diskprobe';
import { scriptsDir } from './paths';
import { isElevated } from './system';

/**
 * Windows install USB kit: a Windows 10 or 11 install stick from Microsoft's ISO with MendKit's answer file,
 * drivers from the old computer, and optionally the shop's setup profile run once at the first sign-in.
 * Erasing a stick follows the secure-erase pattern: removable drives only, never the system drive or a drive
 * MendKit needs, ERASE typed, and the drive checked again just before (in the main process and in the script).
 */

const run = (cmd: string, args: string[], timeout = 120000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}` })));
const sha256File = (f: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });

interface Profile {
  id: string;
  name: string;
  apps: string[];
  tools: string[];
  tweaks: string[];
  tweakPreset?: string;
}

/** Guesses the ISO's language from Microsoft's file names (Win11_24H2_English_x64.iso, Win11_24H2_EnglishInternational_x64.iso). */
export function languageFromIsoName(name: string): string {
  const n = name.toLowerCase();
  const table: [RegExp, string][] = [[/englishinternational/, 'en-GB'], [/english/, 'en-US'], [/frenchcanadian/, 'fr-CA'], [/french/, 'fr-FR'], [/german/, 'de-DE'], [/spanish.?mexico|spanish_mexico/, 'es-MX'], [/spanish/, 'es-ES'], [/italian/, 'it-IT'], [/brazilian/, 'pt-BR'], [/portuguese/, 'pt-PT'], [/dutch/, 'nl-NL'], [/swedish/, 'sv-SE'], [/norwegian/, 'nb-NO'], [/danish/, 'da-DK'], [/finnish/, 'fi-FI'], [/polish/, 'pl-PL']];
  return table.find(([re]) => re.test(n))?.[1] ?? '';
}

export function registerWinUsb(ctx: { engine: Engine; getWin: () => BrowserWindow | null; bucket: string; shop: () => string; keepPaths: () => string[] }): void {
  const { engine } = ctx;
  let iso: { path: string; name: string; size: number; check: IsoCheck | null; language: string } | null = null;
  let driverDir = '';
  let drivers: { folder: string; cls: string }[] = [];
  let ventoy: { dir: string; free: number } | null = null;
  let disks: DiskFacts[] = [];
  let shown = new Map<string, string>();
  const userData = app.getPath('userData');
  const defs = path.join(app.getAppPath(), 'definitions');

  const profiles = (): Profile[] => {
    const read = (f: string): Profile[] => {
      try {
        return JSON.parse(fs.readFileSync(f, 'utf8'));
      } catch {
        return [];
      }
    };
    return [...read(path.join(defs, 'profiles.json')), ...read(path.join(userData, 'profiles.json'))];
  };

  /** Lists the ISO's files and reads its language. Windows and macOS open it read-only themselves; on Linux the root script checks it at write time. */
  const inspect = async (file: string): Promise<{ check: IsoCheck | null; language: string }> => {
    if (process.platform === 'win32') {
      const ps = `$ErrorActionPreference='Stop'; $i=${`'${file.replace(/'/g, "''")}'`}; $m=Mount-DiskImage -ImagePath $i -Access ReadOnly -StorageType ISO -PassThru; try { Start-Sleep -Seconds 2; $l=(Get-DiskImage -ImagePath $i | Get-Volume).DriveLetter + ':\\'; $f=@(Get-ChildItem -LiteralPath $l -Recurse -File -Force | ForEach-Object { @{ path=$_.FullName.Substring($l.Length).Replace('\\','/'); size=$_.Length } }); $lang=''; if (Test-Path ($l+'sources\\lang.ini')) { $lang=Get-Content -Raw ($l+'sources\\lang.ini') }; @{ files=$f; lang=$lang } | ConvertTo-Json -Depth 4 -Compress } finally { Dismount-DiskImage -ImagePath $i | Out-Null }`;
      const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
      try {
        const j = JSON.parse(r.out.trim());
        return { check: checkIso((Array.isArray(j.files) ? j.files : [j.files]).map((x: any) => ({ path: String(x.path), size: Number(x.size) }))), language: isoLanguage(String(j.lang ?? '')) };
      } catch {
        return { check: null, language: '' };
      }
    }
    if (process.platform === 'darwin') {
      const mp = fs.mkdtempSync(path.join(os.tmpdir(), 'mendkit-iso-'));
      const a = await run('hdiutil', ['attach', '-readonly', '-nobrowse', '-mountpoint', mp, file]);
      if (!a.ok) return { check: null, language: '' };
      try {
        const files: { path: string; size: number }[] = [];
        const walk = (d: string) => {
          for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else files.push({ path: path.relative(mp, p).split(path.sep).join('/'), size: fs.statSync(p).size });
          }
        };
        walk(mp);
        let lang = '';
        try {
          lang = isoLanguage(fs.readFileSync(path.join(mp, 'sources', 'lang.ini'), 'utf8'));
        } catch {
          /* none */
        }
        return { check: checkIso(files), language: lang };
      } finally {
        await run('hdiutil', ['detach', mp, '-force']);
        fs.rmSync(mp, { recursive: true, force: true });
      }
    }
    return { check: null, language: '' };
  };

  ipcMain.handle('winusb-info', async () => {
    const isos: { path: string; name: string; size: number }[] = [];
    for (const d of [app.getPath('downloads'), path.join(os.homedir(), 'Downloads')]) {
      try {
        for (const n of fs.readdirSync(d)) if (/^win.*\.iso$/i.test(n) && !isos.some((x) => x.name === n)) isos.push({ path: path.join(d, n), name: n, size: fs.statSync(path.join(d, n)).size });
      } catch {
        /* none */
      }
    }
    const backup = process.platform === 'win32' ? path.join(process.env.PUBLIC ?? 'C:\\Users\\Public', 'Documents', 'MendKit Driver Backup') : '';
    return {
      platform: process.platform,
      elevated: isElevated(),
      isos,
      iso,
      regions: REGIONS,
      keyboards: KEYBOARDS,
      timeZones: TIME_ZONES.map(([t]) => t),
      profiles: profiles().map((p) => ({ id: p.id, name: p.name })),
      driverBackup: backup && fs.existsSync(backup) ? backup : '',
      wimlib: process.platform === 'win32' ? true : !!onPathPosix('wimlib-imagex'),
      shop: ctx.shop(),
    };
  });

  ipcMain.handle('winusb-pick-iso', async (_e, file?: string) => {
    let f = file && fs.existsSync(String(file)) ? String(file) : '';
    if (!f) {
      const r = await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose the Windows ISO from Microsoft', defaultPath: app.getPath('downloads'), properties: ['openFile'], filters: [{ name: 'Windows ISO', extensions: ['iso'] }] });
      if (r.canceled || !r.filePaths[0]) return iso;
      f = r.filePaths[0];
    }
    const { check, language } = await inspect(f);
    iso = { path: f, name: path.basename(f), size: fs.statSync(f).size, check, language: language || languageFromIsoName(path.basename(f)) };
    return iso;
  });

  ipcMain.handle('winusb-pick-drivers', async (_e, dir?: string) => {
    let d = dir && fs.existsSync(String(dir)) ? String(dir) : '';
    if (!d) {
      const r = await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose the driver backup from the old computer (MendKit Driver Backup)', properties: ['openDirectory'] });
      if (r.canceled || !r.filePaths[0]) return { dir: driverDir, drivers };
      d = r.filePaths[0];
    }
    const infs: { folder: string; text: string }[] = [];
    const walk = (p: string, depth: number) => {
      if (depth > 3) return;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(p, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const f = path.join(p, e.name);
        if (e.isDirectory()) walk(f, depth + 1);
        else if (/\.inf$/i.test(e.name)) {
          try {
            // INF files are often UTF-16; read either way.
            const buf = fs.readFileSync(f);
            const text = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('latin1');
            infs.push({ folder: p, text });
          } catch {
            /* unreadable */
          }
        }
      }
    };
    walk(d, 0);
    driverDir = d;
    drivers = pickSetupDrivers(infs);
    return { dir: d, drivers: drivers.map((x) => ({ folder: x.folder, name: path.basename(x.folder), cls: x.cls })), total: infs.length };
  });

  /** The answer file for these choices, with the password hidden, and the checks against Windows Setup's elements. */
  ipcMain.handle('winusb-preview', (_e, o: UnattendOptions) => {
    const opts = { ...o, uiLanguage: o.uiLanguage || iso?.language || 'en-US', arch: iso?.check?.arch === 'arm64' ? 'arm64' as const : 'amd64' as const };
    const problems = optionProblems(opts);
    if (problems.length) return { xml: '', problems };
    const xml = buildUnattend(opts);
    return { xml: redactUnattend(xml), problems: validateUnattend(xml) };
  });

  ipcMain.handle('winusb-save-answer', async (_e, o: UnattendOptions) => {
    const xml = buildUnattend({ ...o, uiLanguage: o.uiLanguage || iso?.language || 'en-US' });
    const bad = validateUnattend(xml);
    if (bad.length) throw new Error(bad.join(' '));
    const r = await dialog.showSaveDialog(ctx.getWin()!, { title: 'Save the answer file', defaultPath: 'autounattend.xml', filters: [{ name: 'Answer file', extensions: ['xml'] }] });
    if (r.canceled || !r.filePath) return null;
    // A new file only: an answer file already there is never replaced.
    fs.writeFileSync(r.filePath, xml, { flag: 'wx' });
    return r.filePath;
  });

  /** USB sticks and memory cards that may be erased: never the system drive, a drive MendKit or its files are on, or the drive holding the ISO. */
  const sticks = async () => {
    disks = await listDisks(scriptsDir());
    const keep = new Set<string>();
    for (const p of [...ctx.keepPaths(), iso?.path ?? '', driverDir].filter(Boolean)) {
      const d = await diskOfPath(p).catch(() => null);
      if (d) keep.add(d);
    }
    // A drive that holds a Windows installation, people's folders or a MendKit backup is never an install stick.
    const holdsData = (d: DiskFacts) => d.parts.some((p) => {
      const root = process.platform === 'win32' ? (p.mount ? `${p.mount}\\` : '') : p.mount;
      if (!root) return false;
      try {
        return fs.existsSync(path.join(root, 'Windows', 'System32')) || fs.existsSync(path.join(root, 'Users')) || fs.existsSync(path.join(root, 'home')) || fs.readdirSync(root).some((n) => /^MendKit-Backup/i.test(n));
      } catch {
        return false;
      }
    });
    const list = disks.filter((d) => d.removable && !d.system && !keep.has(d.id) && d.size >= 7.5e9 && d.size <= 2.2e12 && !holdsData(d));
    shown = new Map(list.map((d) => [d.id, diskFingerprint(d)]));
    return list;
  };
  ipcMain.handle('winusb-sticks', async () => (await sticks()).map((d) => ({ id: d.id, line: diskLine(d), size: gbs(d.size), fingerprint: diskFingerprint(d), holds: d.parts.map((p) => `${p.label || p.type || 'partition'}${p.mount ? ` (${p.mount})` : ''}`).join(', ') })));

  ipcMain.handle('winusb-pick-ventoy', async () => {
    const r = await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose the Technician USB (Ventoy)', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return ventoy;
    const dir = r.filePaths[0];
    if (!fs.existsSync(path.join(dir, 'ventoy')) && !/ventoy/i.test(path.basename(dir))) throw new Error('That does not look like a Ventoy stick (no ventoy folder). Choose the top of the stick, or install Ventoy on it first.');
    const st = fs.statfsSync(dir);
    ventoy = { dir, free: st.bavail * st.bsize };
    return ventoy;
  });

  /** The portable MendKit for the first sign-in: this copy if it is the single-file Windows portable, else the release, checked by SHA-256. */
  const portableExe = async (write: (t: string) => void): Promise<string> => {
    const self = process.env.PORTABLE_EXECUTABLE_FILE;
    if (process.platform === 'win32' && self && fs.existsSync(self)) return self;
    const cache = path.join(userData, 'winusb', 'MendKit-Portable.exe');
    const info = (await (await net.fetch(`${ctx.bucket}/version.json`, { cache: 'no-store' })).json()) as any;
    const f = info?.files?.portable;
    if (!f?.name || !/^MendKit-Portable-[\d.]+\.exe$/.test(f.name) || !/^[0-9a-f]{64}$/i.test(String(f.sha256))) throw new Error('The download information for the portable MendKit is incomplete. Try again later, or untick the setup profile.');
    if (fs.existsSync(cache) && (await sha256File(cache)) === String(f.sha256).toLowerCase()) return cache;
    write(`Downloading ${f.name} for the first sign-in...\n`);
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    const res = await net.fetch(`${ctx.bucket}/${f.name}`);
    if (!res.ok || !res.body) throw new Error(`The portable MendKit could not be downloaded (${res.status}).`);
    await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(`${cache}.part`));
    if ((await sha256File(`${cache}.part`)) !== String(f.sha256).toLowerCase()) {
      fs.rmSync(`${cache}.part`, { force: true });
      throw new Error('The downloaded portable MendKit did not match its published SHA-256, so it was deleted.');
    }
    fs.renameSync(`${cache}.part`, cache);
    return cache;
  };

  /** Fills a staging folder with the answer file, drivers and kit; returns its path and the kit id. */
  const stage = async (o: UnattendOptions & { profileId?: string; driverPicks?: string[] }, forVentoy: boolean, write: (t: string) => void) => {
    const kitId = `kit-${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(3).toString('hex')}`;
    const prof = o.profileId ? profiles().find((p) => p.id === o.profileId) : undefined;
    const opts: UnattendOptions = { ...o, uiLanguage: o.uiLanguage || iso?.language || 'en-US', arch: iso?.check?.arch === 'arm64' ? 'arm64' : 'amd64', setupKit: prof ? kitId : undefined };
    const xml = buildUnattend(opts);
    const bad = validateUnattend(xml);
    if (bad.length) throw new Error(`The answer file did not pass its check: ${bad.join(' ')}`);
    const picked = drivers.filter((d) => (o.driverPicks ?? []).includes(d.folder));
    const exe = prof ? await portableExe(write) : '';
    const answerName = `mendkit-${kitId}.xml`;
    const extras = stickExtras({ answerFile: xml, ventoy: forVentoy, answerName, drivers: picked, kit: prof ? { id: kitId, exe, profile: JSON.stringify({ mendkit: 'profile', version: 1, ...prof, id: undefined, builtin: undefined }, null, 2), profileName: prof.name, shop: ctx.shop() } : undefined });
    const dir = path.join(userData, 'winusb', 'staging', kitId);
    fs.mkdirSync(dir, { recursive: true });
    for (const x of extras) {
      const to = path.join(dir, ...x.path.split('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (x.text !== undefined) fs.writeFileSync(to, x.text);
      else if (x.from) fs.cpSync(x.from, to, { recursive: true });
    }
    return { dir, kitId, answerName, prof, drivers: picked.length };
  };

  ipcMain.handle('winusb-build', async (_e, o: UnattendOptions & { profileId?: string; driverPicks?: string[]; method: 'stick' | 'ventoy'; stick?: string; confirm?: string; fingerprint?: string; confirmed?: boolean }): Promise<RunSummary> => {
    if (!iso) throw new Error('Choose the Windows ISO first.');
    if (iso.check && !iso.check.ok) throw new Error(iso.check.problems.join(' '));
    if (o.win11Bypass === true) requireConfirmed(o.confirmed, 'Installing Windows 11 on unsupported hardware');
    const theIso = iso;
    if (o.method === 'ventoy') {
      if (!ventoy) throw new Error('Choose the Technician USB (Ventoy) first.');
      const vdir = ventoy.dir;
      const staged = await stage(o, true, (t) => engine.emit('event', { type: 'output', text: t }));
      const steps: ActionStep[] = [
        { id: 'winusb-stage', name: 'Make the answer file', admin: false, ok: 'The answer file passed its check.', problem: 'The answer file could not be made.', action: async () => ({ ok: true, note: `Answer file ${staged.answerName}${staged.prof ? `, setup profile "${staged.prof.name}"` : ''}${staged.drivers ? `, ${staged.drivers} driver folders` : ''}.` }) },
        { id: 'winusb-ventoy-iso', name: `Copy ${theIso.name} to the stick`, admin: false, ok: 'The ISO is on the stick.', problem: 'The ISO could not be copied.', action: async (write, signal) => {
          const to = path.join(vdir, theIso.name);
          if (fs.existsSync(to) && fs.statSync(to).size === theIso.size) return { ok: true, note: 'The ISO was already on the stick.' };
          if (fs.existsSync(to)) return { ok: false, note: `A different file named ${theIso.name} is already on the stick. Rename or remove it, then try again.` };
          if (ventoy!.free < theIso.size + 1e9) return { ok: false, note: 'The stick does not have room for the ISO.' };
          const rs = fs.createReadStream(theIso.path, { highWaterMark: 4 * 1024 * 1024 });
          let done = 0;
          let last = 0;
          rs.on('data', (d) => {
            done += d.length;
            if (signal.aborted) rs.destroy(new Error('Cancelled'));
            if (Date.now() - last > 1500) {
              last = Date.now();
              write(`${((done / theIso.size) * 100).toFixed(1)}%  copied\n`);
            }
          });
          try {
            await pipeline(rs, fs.createWriteStream(`${to}.mendkit-part`));
            fs.renameSync(`${to}.mendkit-part`, to);
          } catch (err) {
            fs.rmSync(`${to}.mendkit-part`, { force: true });
            throw err;
          }
          return { ok: true };
        } },
        { id: 'winusb-ventoy-files', name: 'Add the answer file and Ventoy settings', admin: false, ok: 'Ventoy will offer the answer file when this ISO starts.', problem: 'The files could not be added.', action: async () => {
          const s = staged;
          fs.cpSync(s.dir, vdir, { recursive: true, errorOnExist: false, force: false });
          const vj = path.join(vdir, 'ventoy', 'ventoy.json');
          let existing: string | null = null;
          try {
            existing = fs.readFileSync(vj, 'utf8');
          } catch {
            /* none */
          }
          const next = mergeVentoyJson(existing, { autoInstall: [{ image: `/${theIso.name}`, template: `/ventoy/script/${s.answerName}` }] });
          if (existing !== null && !fs.existsSync(`${vj}.mendkit-backup`)) fs.copyFileSync(vj, `${vj}.mendkit-backup`);
          fs.writeFileSync(vj, next);
          return { ok: true, note: `When ${theIso.name} starts from the stick, Ventoy uses the answer file after 10 seconds. Windows Setup still asks which drive to install on.${s.drivers ? ` If Setup shows no drive, click Load driver and open the stick's MendKit-Setup\\${s.kitId}\\drivers folder.` : ''}` };
        } },
      ];
      try {
        return await engine.runSteps('winusb', 'Windows install USB (Technician USB)', 'command', steps, { elevated: isElevated() });
      } finally {
        fs.rmSync(staged.dir, { recursive: true, force: true });
      }
    }

    // A dedicated stick: erased. Typed ERASE, and the drive checked again here and inside the script.
    if (String(o.confirm) !== 'ERASE') throw new Error('Type ERASE to confirm. Everything on the stick will be destroyed.');
    const before = new Map(shown);
    const list = await sticks();
    const d = list.find((x) => x.id === String(o.stick));
    if (!d || before.get(d.id) !== diskFingerprint(d) || String(o.fingerprint) !== diskFingerprint(d)) throw new Error('The drives have changed since the list was shown, so nothing was erased. Choose the stick again from the new list.');
    if (!theIso.check && process.platform !== 'linux') throw new Error('The ISO could not be opened to check it. Download it again from Microsoft.');
    if (process.platform !== 'win32' && !onPathPosix('wimlib-imagex') && (theIso.check?.split ?? true)) throw new Error('This ISO\'s install image is larger than 4 GB, and wimlib (which splits it for FAT32) is not installed. Install wimlib from Tools, or use the Technician USB (Ventoy) instead.');
    const staged = await stage(o, false, (t) => engine.emit('event', { type: 'output', text: t }));
    const stageStep: ActionStep = { id: 'winusb-stage', name: 'Make the answer file', admin: false, ok: 'The answer file passed its check.', problem: 'The answer file could not be made.', action: async () => ({ ok: true, note: `Answer file checked${staged.prof ? `, setup profile "${staged.prof.name}"` : ''}${staged.drivers ? `, ${staged.drivers} driver folders` : ''}.` }) };
    const w = { disk: d.id, expect: { size: d.size, model: d.name, serial: d.serial }, iso: theIso.path, staging: staged.dir, label: 'WININSTALL', uiLanguage: o.uiLanguage || theIso.language || 'en-US' };
    const scriptFile = path.join(app.getPath('temp'), `mendkit-winusb-${Date.now()}.ps1`);
    const common = { id: 'winusb-write', name: `Erase ${d.name} and make the install USB`, description: '', admin: true, heavy: true, literalArgs: true, typicalMinutes: 20, timeoutMinutes: 180, safety: { level: 'remove' as const, warn: `Erases everything on ${diskLine(d)}.`, undo: 'Cannot be undone: what was on the stick is gone.' }, friendly: { title: 'Windows install USB', ok: 'The install USB is ready and checked.', problem: 'The install USB could not be made.', notes: [{ pattern: '(Nothing was erased[^\\n]*)', level: 'problem' as const, message: '$1' }, { pattern: 'Checked: (.+)', level: 'good' as const, message: 'Install USB ready and checked: $1 Windows Setup will ask only which drive to install on.' }] } };
    let writeStep: CommandDef;
    if (process.platform === 'win32') {
      fs.writeFileSync(scriptFile, windowsWriteScript(w));
      writeStep = { ...common, exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile] };
    } else {
      const wim = onPathPosix('wimlib-imagex') ?? 'wimlib-imagex';
      writeStep = { ...common, exec: 'sh', args: ['-c', process.platform === 'darwin' ? macWriteScript(w, wim) : linuxWriteScript(w, wim)] };
    }
    try {
      return await engine.runSteps('winusb', `Windows install USB on ${d.name}`, 'command', [stageStep, writeStep], { elevated: isElevated() });
    } finally {
      fs.rmSync(staged.dir, { recursive: true, force: true });
      fs.rmSync(scriptFile, { force: true });
    }
  });

  // ---------- At the first sign-in on the new Windows (started by first-logon.cmd) ----------

  const firstArg = process.argv.find((a) => a.startsWith('--first-logon='));
  const firstDir = firstArg ? firstArg.slice('--first-logon='.length).replace(/^"|"$/g, '') : '';
  let firstProfile: Profile | null = null;
  if (firstDir) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(firstDir, 'profile.json'), 'utf8'));
      if (data.mendkit === 'profile' && !fs.existsSync(path.join(firstDir, 'done.txt'))) {
        firstProfile = { id: `firstlogon-${Date.now().toString(36)}`, name: String(data.name ?? 'Shop setup'), apps: Array.isArray(data.apps) ? data.apps.map(String) : [], tools: Array.isArray(data.tools) ? data.tools.map(String) : [], tweaks: Array.isArray(data.tweaks) ? data.tweaks.map(String) : [], tweakPreset: data.tweakPreset ? String(data.tweakPreset) : '' };
        // Added to this copy's saved profiles, so the Setup Profiles screen and its plan can show and run it.
        const f = path.join(userData, 'profiles.json');
        let saved: Profile[] = [];
        try {
          saved = JSON.parse(fs.readFileSync(f, 'utf8'));
        } catch {
          /* first start */
        }
        fs.writeFileSync(f, JSON.stringify([...saved.filter((p) => !String(p.id).startsWith('firstlogon-')), firstProfile], null, 2));
      }
    } catch {
      firstProfile = null;
    }
  }
  ipcMain.handle('firstlogon-info', () => (firstProfile ? { id: firstProfile.id, name: firstProfile.name, shop: ctx.shop() } : null));
  ipcMain.handle('firstlogon-done', () => {
    if (firstDir && firstProfile) fs.writeFileSync(path.join(firstDir, 'done.txt'), `Setup profile "${firstProfile.name}" was run by MendKit on ${new Date().toISOString()}.\r\n`);
    return true;
  });
}

export { writeProgress };
