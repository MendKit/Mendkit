import { app, ipcMain } from 'electron';
import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { DiskFacts, diskFingerprint, diskLine, gbs } from '../engine/disks';
import { ActionStep, Engine } from '../engine/runner';
import { AfterFacts, afterChecks, CheckLine, planUpgrade } from '../engine/ssdupgrade';
import { listDisks, systemDiskId } from './diskprobe';
import { scriptsDir } from './paths';
import { isElevated, powershellScript } from './system';

/**
 * SSD upgrade assistant (HDD to SSD): checks both drives, chooses between a Rescuezilla clone and a fresh
 * install plus migration, guides it, and checks the result on the new drive. MendKit itself writes nothing to
 * either drive here; the clone is Rescuezilla's, from the Technician USB, with its own confirmation.
 */

const run = (cmd: string, args: string[], timeout = 30000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}` })));

const planFile = () => path.join(app.getPath('userData'), 'ssd-upgrade.json');

/** The checks as steps, one per line, so each lands in the results screen and the reports with its level. */
export function checkSteps(id: string, checks: CheckLine[]): ActionStep[] {
  return checks.map((c, i) => ({
    id: `${id}-${i + 1}`,
    name: c.text.length > 70 ? `${c.text.slice(0, 67)}...` : c.text,
    admin: false,
    ok: c.text,
    problem: c.text,
    notes: [{ pattern: '^CHECK (good|info|attention|problem): (.+)', level: c.level === 'info' ? 'info' : c.level, message: '$2' }],
    action: async (write) => {
      write(`CHECK ${c.level}: ${c.text}\n`);
      return { ok: true };
    },
  }));
}

export function registerSsd(ctx: { engine: Engine }): void {
  let disks: DiskFacts[] = [];
  let source: DiskFacts | null = null;

  ipcMain.handle('ssd-scan', async () => {
    disks = await listDisks(scriptsDir());
    const sys = await systemDiskId(scriptsDir()).catch(() => null);
    source = disks.find((d) => d.id === sys) ?? disks.find((d) => d.system) ?? null;
    let saved: any = null;
    try {
      saved = JSON.parse(fs.readFileSync(planFile(), 'utf8'));
    } catch {
      /* none */
    }
    return {
      platform: process.platform,
      elevated: isElevated(),
      source: source ? { id: source.id, line: diskLine(source), media: source.media } : null,
      candidates: disks.filter((d) => d.id !== source?.id && !d.system).map((d) => ({ id: d.id, line: diskLine(d), size: gbs(d.size), media: d.media, empty: !d.parts.length })),
      saved,
    };
  });

  ipcMain.handle('ssd-plan', async (_e, targetId: string | null, messy: boolean) => {
    if (!source) throw new Error('Check the drives first.');
    const target = targetId ? disks.find((d) => d.id === String(targetId)) ?? null : null;
    const p = planUpgrade(source, target, { messy: messy === true });
    if (target && p.method !== 'stop') {
      // Remembered for the checks afterwards: which drive the computer should then start from.
      fs.writeFileSync(planFile(), JSON.stringify({ at: new Date().toISOString(), method: p.method, target: { name: target.name, serial: target.serial, size: target.size, fingerprint: diskFingerprint(target) }, source: { name: source.name, serial: source.serial, size: source.size }, bitlockerBefore: source.parts.find((x) => x.mount === 'C:' || x.mount === '/')?.bitlocker ?? '' }, null, 2));
    }
    return p;
  });

  /** Reads the facts after the move. Read-only. */
  const after = async (): Promise<AfterFacts> => {
    let saved: any = null;
    try {
      saved = JSON.parse(fs.readFileSync(planFile(), 'utf8'));
    } catch {
      /* no plan: the checks still run */
    }
    const planned = saved?.target ?? null;
    if (process.platform === 'win32') {
      const r = await powershellScript(`
$ErrorActionPreference='SilentlyContinue'
$p = Get-Partition -DriveLetter $env:SystemDrive.Substring(0,1)
$d = Get-Disk -Number $p.DiskNumber
$pd = Get-PhysicalDisk | Where-Object { $_.DeviceId -eq [string]$d.Number } | Select-Object -First 1
$parts = @(Get-Partition -DiskNumber $d.Number)
$end = ($parts | ForEach-Object { $_.Offset + $_.Size } | Measure-Object -Maximum).Maximum
$bl = Get-BitLockerVolume -MountPoint $env:SystemDrive
@{ id=[string]$d.Number; name=$d.FriendlyName; serial=([string]$d.SerialNumber).Trim(); size=$d.Size; media=[string]$pd.MediaType;
   trim=((fsutil behavior query DisableDeleteNotify) -join "\`n"); offsets=@($parts | ForEach-Object { $_.Offset });
   reagentc=((reagentc /info) -join "\`n"); bitlocker=$(if ($bl) { if ([string]$bl.VolumeStatus -eq 'FullyDecrypted') { 'off' } elseif ([string]$bl.ProtectionStatus -eq 'On') { 'on' } else { 'suspended' } } else { '' });
   unallocated=[int64]($d.Size - $end - 1MB) } | ConvertTo-Json -Compress -Depth 3`, 60000);
      return { platform: 'win32', systemDisk: r ? { id: String(r.id), name: String(r.name ?? ''), serial: String(r.serial ?? ''), size: Number(r.size) || 0, media: String(r.media ?? '') } : null, planned, trimText: String(r?.trim ?? ''), offsets: (Array.isArray(r?.offsets) ? r.offsets : [r?.offsets]).map(Number).filter((x: number) => Number.isFinite(x)), reagentc: String(r?.reagentc ?? ''), bitlocker: String(r?.bitlocker ?? ''), bitlockerBefore: String(saved?.bitlockerBefore ?? ''), unallocated: Math.max(0, Number(r?.unallocated) || 0) };
    }
    const list = await listDisks(scriptsDir());
    const sys = await systemDiskId(scriptsDir()).catch(() => null);
    const d = list.find((x) => x.id === sys) ?? null;
    let trimText = '';
    if (process.platform === 'linux' && d) {
      const disc = await run('lsblk', ['-bnrdo', 'DISC-GRAN', d.id]);
      const timer = await run('systemctl', ['is-enabled', 'fstrim.timer']);
      trimText = `discard:${Number(disc.out.trim()) || 0} fstrim:${/enabled/.test(timer.out) ? 'enabled' : 'disabled'}`;
    } else if (process.platform === 'darwin') {
      const sp = await run('system_profiler', ['SPNVMeDataType', 'SPSerialATADataType'], 60000);
      trimText = /TRIM Support:\s*Yes/.test(sp.out) ? 'discard:1' : /TRIM Support:\s*No/.test(sp.out) ? 'discard:0' : '';
    }
    const end = d ? d.parts.reduce((m, p) => Math.max(m, p.offset >= 0 ? p.offset + p.size : 0), 0) : 0;
    return { platform: process.platform, systemDisk: d ? { id: d.id, name: d.name, serial: d.serial, size: d.size, media: d.media } : null, planned, trimText, offsets: d ? d.parts.map((p) => p.offset) : [], unallocated: d && end ? Math.max(0, d.size - end - 1024 * 1024) : 0 };
  };

  ipcMain.handle('ssd-after', async () => {
    const f = await after();
    const checks = afterChecks(f);
    return ctx.engine.runSteps('ssd-after', 'SSD upgrade: checks on the new drive', 'command', checkSteps('ssd-check', checks), { elevated: isElevated() });
  });

  ipcMain.handle('ssd-open', (_e, what: string) => {
    if (process.platform === 'win32' && what === 'disk-management') spawn('mmc.exe', ['diskmgmt.msc'], { detached: true, stdio: 'ignore' }).on('error', () => undefined).unref();
    return true;
  });
}
