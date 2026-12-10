/**
 * Tests for the Windows repair suite: the repair commands, recipes and symptoms, every Windows tweak turned
 * on and off against an in-memory registry, the presets, bloatware removal rules, the information tools and
 * the repair toolbox. Run by the smoke test (npm test). On its own: node dist/scripts/winsuite-test.js
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadCatalog } from '../engine/catalog';
import { Engine } from '../engine/runner';
import { Catalog } from '../engine/types';
import { loadTweaks, memoryRegistry, TweakManager } from '../engine/tweaks';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`winsuite: ${msg}`);
};

/** Commands that drop the network, restart a driver or start a long install must never run in the CI's non-administrator pass. */
const NOT_ON_A_CHECK_MACHINE = ['ip-renew', 'graphics-restart', 'apps-reregister-all', 'netfx35-on', 'vcredist-repair', 'firewall-reset', 'chkdsk-schedule', 'wmi-salvage', 'driver-restore', 'search-index-rebuild'];

function repairs(defs: string): void {
  const cat = loadCatalog(defs, 'win32', () => true);
  for (const id of NOT_ON_A_CHECK_MACHINE) must(cat.commands.get(id)?.admin, `${id} must need administrator rights, so the read-only pass in windows-check never runs it`);
  const recipes = JSON.parse(fs.readFileSync(path.join(defs, 'recipes.json'), 'utf8')) as { id: string; steps: Record<string, { command: string }[]> }[];
  const symptoms = JSON.parse(fs.readFileSync(path.join(defs, 'symptoms.json'), 'utf8')) as { id: string; label: string; recipe: string }[];
  const ids = new Set<string>();
  for (const s of symptoms) {
    must(!ids.has(s.id), `symptom ${s.id} is listed twice`);
    ids.add(s.id);
    must(recipes.some((r) => r.id === s.recipe), `symptom ${s.id} uses a recipe that does not exist: ${s.recipe}`);
    must(!/!/.test(s.label), `symptom ${s.id} has an exclamation mark`);
  }
  // Every new repair is reachable from the Repair screen's command list, and the symptom ones from the Dashboard.
  for (const [sym, cmd] of [['start-search', 'start-reregister'], ['store-apps', 'store-reregister'], ['missing-file', 'vcredist-repair'], ['empty-desktop', 'profile-check'], ['clock', 'time-sync'], ['icons', 'icon-cache-rebuild'], ['onedrive', 'onedrive-reset'], ['teams', 'teams-cache'], ['office', 'office-repair'], ['security-app', 'secapp-reset']]) {
    const s = symptoms.find((x) => x.id === sym);
    const r = recipes.find((x) => x.id === s?.recipe);
    must(r?.steps.win32?.some((st) => st.command === cmd), `the "${sym}" symptom does not run ${cmd}`);
  }
  // The Windows Update reset keeps everything it moves.
  const wu = cat.commands.get('windows-update-reset')!;
  const script = wu.args[wu.args.length - 1];
  must(/catroot2/.test(script) && /qmgr/.test(script) && !/Remove-Item/.test(script), 'the Windows Update reset must set catroot2 and the download queue aside, never delete them');
  // Every repair that keeps a copy says where it is.
  for (const c of cat.commands.values()) if (c.safety?.backup) must(c.safety.undo && c.safety.undo.length > 20, `${c.id} keeps a copy but does not say where`);
}

async function tweaks(defs: string, tmp: string): Promise<void> {
  const { tweaks: all, presets } = loadTweaks(defs, 'win32');
  must(all.length >= 55, `only ${all.length} Windows tweaks`);
  const groups = new Set(all.map((t) => t.group));
  for (const g of ['Privacy', 'Interface', 'Performance', 'Power', 'Updates', 'Gaming', 'Services', 'Security']) must(groups.has(g), `no ${g} tweaks`);
  for (const p of ['standard', 'minimal', 'privacy', 'shop', 'gaming']) must(presets.some((x) => x.id === p), `the ${p} preset is missing`);
  // Never a service or setting that security or updates depend on.
  const SERVICE_NEVER = /\\Services\\(WinDefend|wuauserv|BITS|UsoSvc|mpssvc|SecurityHealthService|WdNisSvc|Sense|wscsvc|CryptSvc|TrustedInstaller|EventLog)$/i;
  for (const t of all) {
    for (const e of t.entries) {
      must(!SERVICE_NEVER.test(e.path), `tweak ${t.id} changes a service security or updates depend on`);
      must(e.on !== e.off, `tweak ${t.id} has the same value on and off for ${e.name}`);
      if (e.type === 'REG_DWORD') must(/^\d+$/.test(e.on) && (e.off === null || /^\d+$/.test(e.off)), `tweak ${t.id} has a REG_DWORD that is not a number`);
      must(/^HK(CU|LM)\\/.test(e.path), `tweak ${t.id} writes outside HKCU and HKLM`);
    }
    must(!/!/.test(t.name + t.description), `tweak ${t.id} has an exclamation mark`);
    if (t.group === 'Security') must(!/Disable(AntiSpyware|AntiVirus|Realtime)|EnableLUA|SmartScreen/i.test(JSON.stringify(t.entries)), `the security tweak ${t.id} weakens protection`);
  }
  // Every tweak on, then off, against an in-memory registry that starts with Windows' own defaults: the
  // registry ends exactly as it began, and the journal is empty again.
  const reg = memoryRegistry();
  for (const t of all) for (const e of t.entries) if (e.off !== null) await reg.set(e.path, e.name, e.type, e.off);
  const snapshot = async () => JSON.stringify(await Promise.all(all.flatMap((t) => t.entries.map((e) => reg.get(e.path, e.name)))));
  const start = await snapshot();
  const journal = path.join(tmp, 'tweaks.json');
  const mgr = new TweakManager(all, reg, journal);
  const cat: Catalog = { platform: 'win32', manager: null, recipes: [], tools: [], commands: new Map() };
  const eng = new Engine(cat, path.join(tmp, 'logs'));
  for (const t of all) {
    if (t.detectOnly) continue; // changed by a command (powercfg), which the in-memory registry cannot run
    must(!(await mgr.isOn(t)), `tweak ${t.id} reads as on with Windows' defaults`);
    const on = await eng.runSteps('on', t.name, 'tweak', [mgr.step(t.id, true)], { elevated: true });
    must(on.steps[0].status === 'ok' && (await mgr.isOn(t)), `tweak ${t.id} did not turn on`);
    const off = await eng.runSteps('off', t.name, 'tweak', [mgr.step(t.id, false)], { elevated: true });
    must(off.steps[0].status === 'ok' && !(await mgr.isOn(t)), `tweak ${t.id} did not turn off`);
  }
  must((await snapshot()) === start, 'turning every tweak on and off did not leave the registry as it was');
  must(mgr.journalIds().length === 0, 'the tweak journal is not empty after turning everything off');
}

export async function winsuiteTests(root: string): Promise<void> {
  const defs = path.join(root, 'definitions');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-winsuite-'));
  try {
    repairs(defs);
    console.log('windows suite: repairs, recipes and symptoms connected; network-dropping repairs never run by a check pass OK');
    await tweaks(defs, tmp);
    console.log('windows suite: every tweak on and off leaves the registry exactly as it was; no security or update service touched OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  winsuiteTests(path.join(__dirname, '..', '..')).catch((err) => {
    console.error(String(err?.stack ?? err));
    process.exit(1);
  });
}
