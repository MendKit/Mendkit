import * as fs from 'fs';
import * as path from 'path';
import { ActionStep } from './runner';
import { PS_DELETE_NO_LINKS } from './safety';
import { CommandDef } from './types';

/** Windows tools: the parts that decide what to do, kept free of Electron so they can be tested anywhere. */

export interface WinStartupItem {
  id: string;
  kind: 'run' | 'folder' | 'task' | 'service';
  name: string;
  command: string;
  file: string;
  publisher: string;
  signer: string;
  signed: boolean | null;
  missing: boolean;
  scope: 'user' | 'all';
  enabled: boolean;
  approvedKey?: string;
  valueName?: string;
  taskPath?: string;
  taskName?: string;
  service?: string;
  delayed?: boolean;
  /** Needed by Windows itself: listed, never offered. */
  essential?: boolean;
  /** Belongs to a hardware maker (audio, touchpad, graphics). */
  hardware?: boolean;
}

export const ESSENTIAL = /^(SecurityHealth|WindowsDefender|Windows Security notification icon|ctfmon)$/i;
export const HARDWARE = /\b(Intel|Realtek|NVIDIA|AMD|Advanced Micro|Synaptics|ELAN|Dell|HP|Hewlett|Lenovo|ASUS|ASUSTeK|Acer|Logitech|Conexant|Dolby|Waves|Microchip|Qualcomm|MediaTek|Alps|Cirrus)\b/i;

/** "HKCU:\Software\..." to the form reg.exe takes. */
export const regPath = (psPath: string): string => psPath.replace(/^(HKCU|HKLM):\\/, '$1\\');

/** StartupApproved data: 02 = on; 03 plus the time it was turned off = off. */
export function approvedData(on: boolean, now = Date.now()): string {
  if (on) return '02' + '00'.repeat(11);
  let ft = BigInt(now) * 10000n + 116444736000000000n;
  let hex = '';
  for (let i = 0; i < 8; i++) {
    hex += Number(ft & 0xffn).toString(16).padStart(2, '0');
    ft >>= 8n;
  }
  return '03000000' + hex;
}

/** The command that turns one startup item off or back on. */
export function startupToggle(it: WinStartupItem, on: boolean, previousDelayed = false): CommandDef {
  const label = `${on ? 'Turn on' : 'Turn off'} ${it.name}`;
  // Value, task and service names come from the computer: run as written, so a name with %NAME% in it is not changed.
  const base = { id: `${on ? 'on' : 'off'}-${it.id}`, name: label, description: '', typicalMinutes: 1, admin: it.scope === 'all', literalArgs: true };
  const friendly = { title: it.name, ok: on ? `${it.name} will start again.` : `${it.name} will no longer start. It is not uninstalled, and Turn back on undoes this.`, problem: `${it.name} could not be changed.` };
  if (it.kind === 'run' || it.kind === 'folder')
    return { ...base, exec: 'reg.exe', args: ['add', regPath(it.approvedKey!), '/v', it.valueName!, '/t', 'REG_BINARY', '/d', approvedData(on), '/f'], friendly };
  if (it.kind === 'task') return { ...base, admin: true, exec: 'schtasks.exe', args: ['/Change', '/TN', `${it.taskPath}${it.taskName}`, on ? '/ENABLE' : '/DISABLE'], friendly };
  return { ...base, admin: true, exec: 'sc.exe', args: ['config', it.service!, 'start=', on ? (previousDelayed ? 'delayed-auto' : 'auto') : 'demand'], friendly: { ...friendly, ok: on ? `${it.name} starts with the computer again.` : `${it.name} no longer starts with the computer. It still starts when a program needs it.` } };
}

export const human = (b: number): string => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b >= 1024 ** 2 ? `${Math.round(b / 1024 ** 2)} MB` : `${Math.max(0, Math.round(b / 1024))} KB`);
const ps = (id: string, name: string, script: string, ok: string, minutes = 2, admin = true): CommandDef => ({
  id, name, description: '', exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='SilentlyContinue'; ${script}`], admin, typicalMinutes: minutes,
  friendly: { title: name, ok, problem: `${name} could not be fully cleared. Files in use are skipped; close open programs and try again.` },
});
/** Windows' own Disk Cleanup, for folders that plain deletion cannot touch (Windows.old, upgrade leftovers). */
const cleanmgr = (id: string, name: string, handlers: string[], ok: string): CommandDef =>
  ps(id, name, `$k='HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\VolumeCaches'; Get-ChildItem $k | ForEach-Object { Remove-ItemProperty -Path $_.PSPath -Name StateFlags6501 -ErrorAction SilentlyContinue }; foreach ($h in @(${handlers.map((h) => `'${h}'`).join(',')})) { if (Test-Path "$k\\$h") { New-ItemProperty -Path "$k\\$h" -Name StateFlags6501 -Value 2 -PropertyType DWord -Force | Out-Null } }; Start-Process cleanmgr.exe -ArgumentList '/sagerun:6501' -Wait; 'done'`, ok, 15);

export interface SpaceCategory {
  id: string;
  name: string;
  detail: string;
  preset: boolean;
  /** Deleting it needs the step below; null means report only (Downloads). */
  step: CommandDef | ActionStep | null;
  /** Set when deleting it loses something that cannot be made again: the screen asks first, with these words. */
  confirm?: string;
}

/**
 * The folder straight under the temporary folder that holds the running program, or '' when it runs from
 * somewhere else. The single-file portable MendKit unpacks itself into the temporary folder each time it
 * starts, so clearing temporary files must leave that one folder alone or MendKit deletes parts of itself.
 */
export function selfTempFolder(execPath: string, temp: string, p: path.PlatformPath = path, real: (x: string) => string = realPath): string {
  if (!execPath || !temp) return '';
  // Windows hands out the temporary folder in its short form for some accounts (C:\Users\ADMINU~1\...) while
  // the program's own path is in the long form: both are brought to their real form before comparing.
  const t = real(p.resolve(temp));
  const rel = p.relative(t, real(p.resolve(execPath)));
  if (!rel || rel.startsWith('..') || p.isAbsolute(rel)) return '';
  const first = rel.split(p.sep)[0];
  return first && first !== p.basename(execPath) ? p.join(t, first) : '';
}
function realPath(x: string): string {
  try {
    return fs.realpathSync.native(x);
  } catch {
    return x;
  }
}

/** What can be cleared on Windows, and how. Sizes come from definitions/scripts/windows-space.ps1. */
export function winSpaceCategories(env: { local: string; temp: string; keep?: string }): SpaceCategory[] {
  // Compared by folder name inside the temporary folder, so short and long forms of the path above it do not matter.
  const keep = path.basename(env.keep ?? selfTempFolder(process.execPath, env.temp)).toLowerCase();
  const tempDir = env.temp ? path.resolve(env.temp).toLowerCase() : '';
  const DAY = 24 * 60 * 60 * 1000;
  /** Newest change anywhere inside a file or folder, so a folder an installer is still using is left alone. */
  const newest = (p: string): number => {
    try {
      const st = fs.lstatSync(p);
      if (!st.isDirectory()) return st.mtimeMs;
      return Math.max(st.mtimeMs, ...fs.readdirSync(p).map((n) => newest(path.join(p, n))));
    } catch {
      return Date.now(); // unreadable: treat as in use
    }
  };
  const emptyIn = (id: string, name: string, dirs: string[], match?: RegExp, olderThanMs = 0): ActionStep => ({
    id, name: `Delete ${name.toLowerCase()}`, admin: false, ok: `${name}: deleted. Files in use were skipped.`, problem: `${name} could not be deleted.`,
    action: async (write, signal) => {
      let skipped = 0;
      for (const d of dirs) {
        if (signal?.aborted) break;
        let names: string[] = [];
        try {
          names = fs.readdirSync(d);
        } catch {
          continue;
        }
        for (const n of names) {
          if (signal?.aborted) break;
          if (match && !match.test(n)) continue;
          if (keep && n.toLowerCase() === keep && path.resolve(d).toLowerCase() === tempDir) continue; // MendKit's own unpacked files
          if (olderThanMs && Date.now() - newest(path.join(d, n)) < olderThanMs) continue;
          try {
            fs.rmSync(path.join(d, n), { recursive: true, force: true });
          } catch {
            skipped++;
          }
        }
      }
      if (signal?.aborted) return { ok: false, note: 'Stopped part-way: what was deleted so far stays deleted, the rest is still there.' };
      write(skipped ? `${skipped} items were in use and skipped\n` : 'cleared\n');
      return { ok: true };
    },
  });
  const browsers: string[] = [];
  for (const b of ['Google\\Chrome', 'Microsoft\\Edge', 'BraveSoftware\\Brave-Browser', 'Vivaldi']) {
    const root = path.join(env.local, b, 'User Data');
    let profiles: string[] = [];
    try {
      profiles = fs.readdirSync(root).filter((n) => /^(Default|Profile \d+|Guest Profile)$/.test(n));
    } catch {
      /* not installed */
    }
    for (const p of profiles) for (const c of ['Cache', 'Code Cache', 'GPUCache']) browsers.push(path.join(root, p, c));
  }
  try {
    const ff = path.join(env.local, 'Mozilla', 'Firefox', 'Profiles');
    for (const p of fs.readdirSync(ff)) browsers.push(path.join(ff, p, 'cache2'));
  } catch {
    /* no Firefox */
  }
  return [
    { id: 'user-temp', name: 'Temporary files (yours)', detail: 'Files programs left in your temporary folder. Files changed in the last day are kept, in case an installer still needs them.', preset: true, step: emptyIn('space-user-temp', 'Temporary files', [env.temp], undefined, DAY) },
    { id: 'win-temp', name: 'Temporary files (Windows)', detail: 'Files Windows and installers left in its temporary folder. Files changed in the last day are kept.', preset: true, step: ps('space-win-temp', 'Windows temporary files', `${PS_DELETE_NO_LINKS}; $cut = (Get-Date).AddDays(-1); Get-ChildItem "$env:WINDIR\\Temp" -Force | Where-Object { $_.LastWriteTime -lt $cut -and -not ($_.PSIsContainer -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and (Get-ChildItem -LiteralPath $_.FullName -Recurse -Force -File | Where-Object { $_.LastWriteTime -ge $cut } | Select-Object -First 1)) } | ForEach-Object { [void](MkDel $_) }; 'done'`, 'Windows temporary files older than a day were deleted.') },
    { id: 'wu-cache', name: 'Downloaded Windows updates', detail: 'Update files already installed. Windows downloads again anything it still needs.', preset: true, step: ps('space-wu', 'Downloaded Windows updates', "Stop-Service wuauserv,bits -Force; Get-ChildItem \"$env:WINDIR\\SoftwareDistribution\\Download\" -Force | Remove-Item -Recurse -Force; Start-Service bits,wuauserv; 'done'", 'Downloaded update files were deleted.', 3) },
    { id: 'do-cache', name: 'Delivery Optimization files', detail: 'Copies of updates Windows keeps to share with other computers.', preset: true, step: ps('space-do', 'Delivery Optimization files', "Delete-DeliveryOptimizationCache -Force; 'done'", 'Delivery Optimization files were deleted.') },
    { id: 'upgrade', name: 'Windows upgrade leftovers', detail: 'Setup files and logs left from Windows feature updates.', preset: true, step: cleanmgr('space-upgrade', 'Windows upgrade leftovers', ['Temporary Setup Files', 'Windows Upgrade Log Files', 'Setup Log Files'], 'Windows upgrade leftovers were deleted.') },
    { id: 'wer', name: 'Error reports', detail: 'Crash reports Windows saved to send to Microsoft.', preset: true, step: ps('space-wer', 'Error reports', `${PS_DELETE_NO_LINKS}; Get-ChildItem "$env:ProgramData\\Microsoft\\Windows\\WER\\ReportArchive","$env:ProgramData\\Microsoft\\Windows\\WER\\ReportQueue","$env:LOCALAPPDATA\\Microsoft\\Windows\\WER" -Force | ForEach-Object { [void](MkDel $_) }; 'done'`, 'Error reports were deleted.') },
    { id: 'thumbs', name: 'Picture thumbnails', detail: 'Small previews of pictures and videos. File Explorer makes them again when needed.', preset: true, step: emptyIn('space-thumbs', 'Picture thumbnails', [path.join(env.local, 'Microsoft', 'Windows', 'Explorer')], /^thumbcache_.*\.db$/i) },
    { id: 'browser', name: 'Browser caches', detail: 'Copies of web pages and images browsers keep. Close the browsers first; signed-in websites and passwords are not touched.', preset: true, step: emptyIn('space-browser', 'Browser caches', browsers) },
    { id: 'recycle', name: 'Recycle Bin', detail: 'Files already in the Recycle Bin.', preset: false, confirm: 'Empties the Recycle Bin for good. Files in it can no longer be brought back.', step: ps('space-recycle', 'Recycle Bin', "Clear-RecycleBin -Force; 'done'", 'The Recycle Bin was emptied.', 1, false) },
    { id: 'dumps', name: 'Crash dump files', detail: 'Memory copies saved after blue screens. Run the Crash Analyzer first: it reads these.', preset: false, confirm: 'Deletes the records Windows saved after blue screens. The Crash Analyzer can no longer read them.', step: ps('space-dumps', 'Crash dump files', `${PS_DELETE_NO_LINKS}; Remove-Item "$env:WINDIR\\MEMORY.DMP" -Force; Get-ChildItem "$env:WINDIR\\Minidump","$env:LOCALAPPDATA\\CrashDumps" -Force | ForEach-Object { [void](MkDel $_) }; 'done'`, 'Crash dump files were deleted.') },
    { id: 'win-old', name: 'Previous version of Windows (Windows.old)', detail: 'Kept after a Windows upgrade so it can be undone. Deleting it means you can no longer go back.', preset: false, confirm: 'Deletes the previous version of Windows. Going back to it is no longer possible.', step: cleanmgr('space-win-old', 'Previous version of Windows', ['Previous Installations'], 'The previous version of Windows was deleted.') },
    { id: 'component', name: 'Superseded Windows components', detail: 'Old copies of Windows parts replaced by updates. Size is only known after cleaning; it can take 15 minutes.', preset: false, confirm: 'Deletes the old copies of Windows parts that updates replaced, straight away instead of after Windows\' usual 30 days. Installed updates can still be uninstalled.', step: { ...ps('space-component', 'Superseded Windows components', "dism.exe /Online /Cleanup-Image /StartComponentCleanup; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", 'Superseded Windows components were removed.', 15), heavy: true } },
    { id: 'hiber', name: 'Hibernation file', detail: 'As large as the memory. Removing it turns off hibernation and Fast Startup; startup may take a few seconds longer.', preset: false, confirm: 'Turns hibernation and Fast Startup off. To turn them back on, run: powercfg /hibernate on', step: ps('space-hiber', 'Hibernation file', "powercfg.exe /hibernate off; 'done'", 'Hibernation is off and its file was removed. Turn it back on with: powercfg /hibernate on', 1) },
    { id: 'downloads', name: 'Downloads folder', detail: 'Look through it yourself: MendKit will not delete your downloads.', preset: false, step: null },
  ];
}

