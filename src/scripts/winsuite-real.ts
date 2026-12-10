/**
 * Real-machine checks for the Windows repair suite, run at the end of windows-check on GitHub's Windows
 * machines (disposable virtual machines, so changes are safe there):
 *   - every Windows tweak is turned on and off through MendKit's engine, and each registry value it touches
 *     must come back exactly as it was;
 *   - the repairs that are safe on a machine MendKit does not own are run for real, with their undo where
 *     they have one: the font cache, the clock, the firewall reset (then its saved rules imported back), the
 *     disk check at restart (then cancelled), driver backup and restore, the Visual C++ runtimes, the WMI
 *     check and salvage.
 * Nothing here restarts the machine or drops its network.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadCatalog } from '../engine/catalog';
import { Engine } from '../engine/runner';
import { loadTweaks, TweakManager, windowsRegistry } from '../engine/tweaks';

const fail = (m: string) => {
  console.error(`FAIL: ${m}`);
  process.exitCode = 1;
};
const say = (m: string) => console.log(`  ${m}`);
const ps = (script: string) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout: 300000 });

/** Tweaks that cannot work on a cloud virtual machine, with the reason. */
const TWEAK_SKIP: Record<string, string> = {
  'hibernation-off': 'virtual machines here cannot hibernate, so powercfg refuses to turn it back on',
};

export async function winsuiteReal(root: string): Promise<void> {
  console.log('\n== Windows repair suite on this machine: every tweak on and off, safe repairs for real');
  const defs = path.join(root, 'definitions');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-winsuite-'));
  const cat = loadCatalog(defs, 'win32');
  const eng = new Engine(cat, path.join(tmp, 'logs'));
  const opts = { elevated: true };

  // 1. Tweaks: on, then off, and every value it touched is back exactly as it was.
  const { tweaks } = loadTweaks(defs, 'win32');
  const mgr = new TweakManager(tweaks, windowsRegistry, path.join(tmp, 'tweaks.json'));
  let tested = 0;
  for (const t of tweaks) {
    if (TWEAK_SKIP[t.id]) {
      say(`${t.id}: skipped, ${TWEAK_SKIP[t.id]}`);
      continue;
    }
    const before = await Promise.all(t.entries.map((e) => windowsRegistry.get(e.path, e.name)));
    if (await mgr.isOn(t)) {
      say(`${t.id}: already on here, so only checked that it reads as on`);
      continue;
    }
    const on = await eng.runSteps('tweak-on', t.name, 'tweak', [mgr.step(t.id, true)], opts);
    if (on.steps[0].status !== 'ok' || !(await mgr.isOn(t))) {
      fail(`tweak ${t.id} did not turn on: ${on.steps[0].note ?? on.steps[0].status} ${fs.readFileSync(on.logFile, 'utf8').slice(-600)}`);
      continue;
    }
    const off = await eng.runSteps('tweak-off', t.name, 'tweak', [mgr.step(t.id, false)], opts);
    const after = await Promise.all(t.entries.map((e) => windowsRegistry.get(e.path, e.name)));
    if (off.steps[0].status !== 'ok' || (await mgr.isOn(t))) fail(`tweak ${t.id} did not turn off: ${off.steps[0].note ?? off.steps[0].status}`);
    else if (JSON.stringify(after) !== JSON.stringify(before)) fail(`tweak ${t.id} did not put the registry back exactly: before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
    else tested++;
  }
  say(`tweaks: ${tested} of ${tweaks.length} turned on and back off, registry exactly as before`);

  // 2. Repairs run for real.
  const run = async (id: string, allow: RegExp | null = null) => {
    const s = await eng.runCommands(id, id, [id], opts);
    const st = s.steps[0];
    const out = fs.readFileSync(s.logFile, 'utf8');
    const good = st.status === 'ok' && st.friendly.level !== 'problem';
    say(`${id}: ${st.status} ${st.friendly.level}: ${st.friendly.message}`);
    if (!good && !(allow && allow.test(out))) fail(`${id} gave ${st.status}/${st.friendly.level}: ${out.slice(-1500)}`);
    return { st, out };
  };
  await run('font-cache-rebuild');
  // The clock: Azure machines take their time from the host, so a refused resync is allowed when Windows says why.
  await run('time-sync', /0x800705B4|0x80072EE2|no time data|did not resync|The computer did not resync/i);
  await run('start-search-restart');
  await run('store-reregister');

  // Firewall reset, then its saved rules imported back.
  const count = () => Number(ps('(Get-NetFirewallRule).Count').stdout.trim());
  const rules = count();
  const fw = await run('firewall-reset');
  const saved = /FIREWALL_RESET: (.+\.wfw)/.exec(fw.out)?.[1]?.trim();
  if (!saved || !fs.existsSync(saved)) fail(`the firewall rules were not saved before the reset: ${saved}`);
  else {
    const back = ps(`netsh.exe advfirewall import "${saved}"`);
    const now = count();
    if (back.status !== 0 || now !== rules) fail(`importing the saved firewall rules did not put them back: ${rules} before, ${now} after: ${back.stdout}`);
    else say(`firewall: ${rules} rules saved, reset, and all ${now} imported back from the saved file`);
  }

  // Disk check at restart, then cancelled so the machine never runs it.
  const bootExec = () => ps("(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager').BootExecute -join '|'").stdout.trim();
  const be = bootExec();
  try {
    await run('chkdsk-schedule');
    if (!/autochk.*C:/i.test(bootExec())) fail(`the disk check was not set for the next start: ${bootExec()}`);
  } finally {
    ps('chkntfs.exe /d');
    if (bootExec() !== be) fail(`cancelling the disk check did not put the start-up list back: ${be} then ${bootExec()}`);
    else say('disk check: set for the next start, then cancelled with chkntfs /d');
  }

  // Driver backup, then the same drivers added back.
  await run('driver-backup');
  await run('driver-restore');

  // Visual C++ runtimes through winget.
  await run('vcredist-repair');

  // WMI: check, salvage (keeps the data), check again.
  await run('wmi-check');
  await run('wmi-salvage');
  await run('wmi-check');
  fs.rmSync(tmp, { recursive: true, force: true });
}
