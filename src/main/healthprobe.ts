/**
 * What the health check-in reads each month (no Electron, so the real-machine checks can do a dry run):
 * drive health, free space, the system's backup and MendKit's weekly backup, updates, and on Windows the
 * antivirus and firewall, on a Mac Gatekeeper. Most of it comes from the light maintenance run that has just
 * finished; the rest is read here. Nothing is changed.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HealthFacts } from '../engine/healthcheckin';
import { Engine } from '../engine/runner';
import { Catalog, RunSummary } from '../engine/types';
import { freePercent } from './jobprobe';
import { getDrives, powershellScript } from './system';

const run = (cmd: string, args: string[]): Promise<{ ok: boolean; out: string }> => new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout: 20000 }, (err, out) => resolve({ ok: !err, out: String(out ?? '') })));

const WIN_HEALTH = `
$ErrorActionPreference='SilentlyContinue'; $av=$null; $fw=$null; $lu=$null
try { $m=Get-MpComputerStatus -ErrorAction Stop; $av=[bool]($m.AntivirusEnabled -and $m.RealTimeProtectionEnabled) } catch {}
$p=@(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct)
if($p.Count -and $av -ne $true){ $av=@($p | Where-Object { (($_.productState -shr 12) -band 0xF) -eq 1 }).Count -gt 0 }
$f=@(Get-NetFirewallProfile); if($f.Count){ $fw=-not (@($f | Where-Object { -not $_.Enabled }).Count) }
try { $d=(New-Object -ComObject Microsoft.Update.AutoUpdate).Results.LastInstallationSuccessDate; if($d -and $d.Year -gt 2000){ $lu=$d.ToUniversalTime().ToString('o') } } catch {}
[pscustomobject]@{ av=$av; fw=$fw; lastUpdate=$lu } | ConvertTo-Json -Compress
`;

/** The read-only steps of the monthly light maintenance, for a check-in run on its own ("Check now", a dry run). */
export function probeSteps(catalog: Catalog): string[] {
  const r = catalog.recipes.find((x) => x.id === 'light-maintenance');
  return (r?.steps[catalog.platform] ?? []).map((s) => s.command).filter((id) => catalog.commands.get(id)?.safety?.level === 'read');
}

export async function probeRun(engine: Engine, catalog: Catalog): Promise<RunSummary> {
  return engine.runCommands('health-checkin-probe', 'Health check-in', probeSteps(catalog), { elevated: false, noPrompt: true });
}

const stepLevel = (s: RunSummary | null, re: RegExp) => s?.steps.find((x) => re.test(x.command))?.friendly ?? null;

/** The facts, from the maintenance run (or a probe run) and a few readings of its own. */
export async function healthFacts(o: { userData: string; summary: RunSummary | null }): Promise<HealthFacts> {
  const s = o.summary;
  const drives = (await getDrives().catch(() => [])).map((d) => ({ name: d.name, healthy: d.health === 'Healthy' ? true : /unhealthy|warning/i.test(d.health) ? false : null }));
  const dc = stepLevel(s, /^(drive-health|smart-health)$/);
  let freeGb: number | null = null;
  try {
    const st = fs.statfsSync(process.platform === 'win32' ? `${process.env.SystemDrive || 'C:'}\\` : '/');
    freeGb = Math.round((st.bavail * st.bsize) / 1024 ** 3);
  } catch {
    /* unknown */
  }
  const bk = stepLevel(s, /^backup-check$/);
  const date = bk ? /(\d{4}-\d{2}-\d{2})/.exec(bk.message)?.[1] ?? null : null;
  const what = bk && bk.level === 'good' ? (/(File History|OneDrive|Time Machine|Timeshift|Deja Dup)/.exec(bk.message)?.[1] ?? '') : '';
  let weekly: HealthFacts['weekly'] = null;
  try {
    const p = JSON.parse(fs.readFileSync(path.join(o.userData, 'backup-plan.json'), 'utf8'));
    const enabled = process.platform === 'win32' ? (await run('schtasks.exe', ['/Query', '/TN', 'MendKit weekly backup'])).ok : process.platform === 'darwin' ? fs.existsSync(path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.mendkit.backup.plist')) : fs.existsSync(path.join(os.homedir(), '.config', 'systemd', 'user', 'mendkit-backup.timer'));
    weekly = { enabled, lastRun: typeof p.lastRun === 'string' ? p.lastRun : null, lastOk: typeof p.lastOk === 'boolean' ? p.lastOk : null };
  } catch {
    /* no weekly backup set up */
  }
  const ups = s?.steps.filter((x) => /updates-list|^os-updates|^brew-outdated$|^app-updates-list$/.test(x.command)) ?? [];
  let waiting: number | null = null;
  for (const u of ups) {
    if (u.status !== 'ok') continue;
    const n = /(\d+)\s+(?:\w+\s+){0,3}updates?/i.exec(u.friendly.message);
    waiting = (waiting ?? 0) + (n ? Number(n[1]) : u.friendly.level === 'attention' ? 1 : 0);
  }
  const security: HealthFacts['security'] = { antivirus: null, firewall: null };
  let lastInstalled: string | null = null;
  let gatekeeper: boolean | null = null;
  if (process.platform === 'win32') {
    const j = await powershellScript(WIN_HEALTH, 40000);
    if (j) {
      security.antivirus = typeof j.av === 'boolean' ? j.av : null;
      security.firewall = typeof j.fw === 'boolean' ? j.fw : null;
      lastInstalled = typeof j.lastUpdate === 'string' ? j.lastUpdate : null;
    }
  } else if (process.platform === 'darwin') {
    const g = await run('spctl', ['--status']);
    gatekeeper = /enabled/i.test(g.out) ? true : /disabled/i.test(g.out) ? false : null;
  }
  return {
    platform: process.platform,
    drives,
    driveCheck: dc ? (dc.level === 'problem' ? 'problem' : dc.level === 'good' ? 'good' : null) : null,
    freePercent: freePercent(),
    freeGb,
    backup: { found: bk ? bk.level === 'good' : null, last: date ? new Date(`${date}T12:00:00`).toISOString() : null, what },
    weekly,
    updates: { lastInstalled, waiting },
    security,
    gatekeeper,
  };
}
