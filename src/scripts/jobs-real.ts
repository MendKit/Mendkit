/**
 * Real-machine checks for the before-and-after snapshot, the hand-back checks and Check a copy. Called at the
 * end of windows-check, mac-check and linux-check, so it runs on GitHub's Windows and Mac machines, its
 * Ubuntu machine and in seven Linux distributions.
 *
 * Every probe reads this machine for real and must give sensible results. Then a folder planted for the test
 * (odd names, a path longer than Windows' old 260-character limit) is snapshotted, changed and compared, and
 * backed up with MendKit's own backup and checked with Check a copy, then damaged and checked again. Only the
 * test's own temporary folders are changed, and they are removed at the end.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runBackup } from '../engine/backup';
import * as C from '../engine/copycheck';
import { handbackChecks } from '../engine/handback';
import * as S from '../engine/snapshot';
import { folderSpecs, freePercent, handbackFacts, probeMachine, snapshotMachine } from '../main/jobprobe';
import { fail, section } from './real-lib';

const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
const say = (m: string) => console.log(`  ${m}`);
const secs = (t0: number) => `${Math.round((Date.now() - t0) / 100) / 10}s`;
const isBool = (x: unknown) => typeof x === 'boolean';

function plant(root: string, rel: string, text: string): void {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}

export async function jobsReal(o: { root: string }): Promise<void> {
  section('Before and after, hand-back checks and Check a copy on this machine');
  const scripts = path.join(o.root, 'definitions', 'scripts');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-jobs-real-'));
  try {
    // 1. Programs, accounts, printers, devices and security settings, read for real.
    let t0 = Date.now();
    const p = await probeMachine(scripts);
    say(`probe (${secs(t0)}): ${p.apps ? Object.keys(p.apps).length : 'no'} programs, ${p.startup?.length ?? 'no'} startup items, accounts ${JSON.stringify(p.accounts)}, admins ${JSON.stringify(p.admins)}, ${p.printers?.length ?? 'no'} printers, devices with a problem ${JSON.stringify(p.devices)}, security ${JSON.stringify(p.security)}`);
    if ((win || mac) && (!p.apps || !Object.keys(p.apps).length)) fail('no installed programs were read');
    if ((win || mac) && (!p.accounts || !p.accounts.length)) fail('no accounts were read');
    for (const [k, v] of Object.entries(p.security)) if (v !== null && v !== undefined && !isBool(v)) fail(`security setting ${k} read as ${JSON.stringify(v)}`);
    if (win && (!isBool(p.security.firewall) || !isBool(p.security.autoLogin) || !isBool(p.security.encryption))) fail(`the Windows firewall, automatic sign-in or BitLocker state was not read: ${JSON.stringify(p.security)}`);
    if (mac && (!isBool(p.security.sip) || !isBool(p.security.gatekeeper) || !isBool(p.security.encryption))) fail(`System Integrity Protection, Gatekeeper or FileVault was not read: ${JSON.stringify(p.security)}`);
    if (p.apps && Object.keys(p.apps).some((k) => !k.trim())) fail('a program with no name was listed');

    // 2. The things a technician forgets, since yesterday.
    t0 = Date.now();
    const h = await handbackFacts(new Date(Date.now() - 86400000).toISOString());
    say(`hand-back facts (${secs(t0)}): ${JSON.stringify(h)}, free ${Math.round(freePercent() ?? -1)}%`);
    if (win && (!isBool(h.restartPending) || !isBool(h.safeMode) || typeof h.crashesSince !== 'number' || !isBool(h.bitlockerSuspended))) fail(`the Windows hand-back facts were not all read: ${JSON.stringify(h)}`);
    if (mac && typeof h.crashesSince !== 'number') fail('kernel panics since yesterday were not counted');
    if (h.updatesPausedUntil !== null && isNaN(new Date(h.updatesPausedUntil).getTime())) fail(`the Windows Update pause date cannot be read: ${h.updatesPausedUntil}`);

    // 3. A whole snapshot with a planted folder; the folder changed; a second snapshot compared with the first.
    const planted = path.join(tmp, 'Planted');
    const odd = ['Résumé.docx', 'emoji \u{1F600}.jpg', 'Taxes #1 & 50%.pdf', "Ann's notes.txt"];
    for (const n of odd) plant(planted, n, `text of ${n}`);
    plant(planted, 'move me.txt', 'moving');
    plant(planted, 'delete me.txt', 'deleted');
    plant(planted, 'bank.txt', 'MK-SECRET-CONTENT-31337');
    plant(planted, 'desktop.ini', 'junk');
    // A path longer than 260 characters, which old Windows programs cannot open.
    const long = Array.from({ length: 6 }, (_, i) => `a folder with a long name number ${i}`).join('/');
    plant(planted, `${long}/deep file.txt`, 'deep');
    const home = os.homedir();
    const mine: S.FolderSpec[] = [['desktop', 'Desktop'], ['documents', 'Documents'], ['downloads', 'Downloads']].map(([id, label]) => ({ id, label, root: path.join(home, label) }));
    const specs = [...folderSpecs(mine), { id: 'planted', label: 'Planted', root: planted }];
    t0 = Date.now();
    const first = await snapshotMachine({ specs, scripts, maxMs: 120000 });
    const pf = first.snap.folders.find((f) => f.id === 'planted');
    say(`snapshot (${secs(t0)}): ${first.snap.files} files in ${first.snap.folders.length} folders (${first.snap.folders.map((f) => `${f.label} ${f.error ?? f.files}${f.partial ? ' partial' : ''}`).join(', ')}), ${first.snap.os}, ${first.snap.freeGb} GB free`);
    if (!pf || pf.files !== odd.length + 4 || pf.partial || pf.error) fail(`the planted folder was not listed completely: ${JSON.stringify(pf)}`);
    if (!first.list.files.has(`planted/${long}/deep file.txt`)) fail('a file under a path longer than 260 characters was not listed');
    if (first.list.files.has('planted/desktop.ini')) fail('desktop.ini was listed as a customer file');
    if (!first.snap.os || !first.snap.host) fail('the snapshot does not say which computer or system it is');
    if (JSON.stringify(first.snap).includes('MK-SECRET') || require('zlib').gunzipSync(S.packFiles(first.list.files)).toString('utf8').includes('MK-SECRET')) fail('file contents ended up in the snapshot');
    fs.rmSync(path.join(planted, 'delete me.txt'));
    fs.mkdirSync(path.join(planted, 'moved'));
    fs.renameSync(path.join(planted, 'move me.txt'), path.join(planted, 'moved', 'move me.txt'));
    plant(planted, 'new.txt', 'new');
    t0 = Date.now();
    const second = await snapshotMachine({ specs, scripts, maxMs: 120000 });
    const cmp = S.compareFiles(first.list, second.list);
    const ours = (l: string[]) => l.filter((k) => k.startsWith('planted/'));
    say(`second snapshot and comparison (${secs(t0)}): ${cmp.kept} kept, ${cmp.missing.length} missing (${ours(cmp.missing)}), ${cmp.moved.length} moved, ${cmp.added} added, ${cmp.unchecked} not compared; elsewhere missing: ${cmp.missing.filter((k) => !k.startsWith('planted/')).slice(0, 5)}`);
    if (ours(cmp.missing).join() !== 'planted/delete me.txt') fail(`the deleted file was not found missing, or others were: ${ours(cmp.missing)}`);
    if (ours(cmp.moved).join() !== 'planted/move me.txt') fail(`the moved file was not found moved: ${ours(cmp.moved)}`);
    const checks = handbackChecks({ platform: process.platform, elevated: false, online: null, driveHealthy: second.snap.driveHealthy, freePercent: freePercent(), batteryPercent: second.snap.batteryPercent, toolsInstalled: [], settingsChanged: [], ...h }, first.snap, second.snap, cmp);
    for (const c of checks) say(`  ${c.level.padEnd(9)} ${c.title}: ${c.message}`);
    const missing = checks.find((c) => c.id === 'files-missing');
    if (!missing || !missing.items?.includes('Planted/delete me.txt')) fail('the hand-back checks do not name the deleted file');
    if (checks.some((c) => !c.report)) fail('a hand-back check has no words for the customer\'s report');

    // 4. Check a copy against a real MendKit backup made on this system.
    const bk = path.join(tmp, 'backup');
    t0 = Date.now();
    const saved = await runBackup({ dir: bk, computer: os.hostname(), items: [{ id: 'planted', label: 'Planted', root: planted }], apps: null, onEvent: () => undefined }).done;
    if (saved.failed.length) fail(`the backup for the copy check failed: ${JSON.stringify(saved.failed)}`);
    const stored = path.join(bk, 'files', 'planted');
    if (C.copyCheckProblem(planted, bk) === null || C.copyCheckProblem(planted, stored) !== null) fail('the top of a MendKit backup was not told apart from its files folder');
    const check = async () => {
      const a = await C.listTree(planted, 'original');
      const b = await C.listTree(stored, 'copy');
      const { result, pairs } = C.compareTrees(a, b);
      await C.compareContents(result, pairs, a, b);
      return result;
    };
    const fresh = await check();
    const v = C.copyVerdict(fresh);
    say(`check a copy of a fresh backup (${secs(t0)}): ${v.headline}; ${fresh.same} same, ${fresh.matchedLoosely} under another name, ${fresh.contentsChecked} compared by content`);
    if (v.level !== 'good') fail(`a fresh MendKit backup did not check out: ${JSON.stringify(v.lines.slice(0, 3))}`);
    const victim = fs.readdirSync(stored).find((n) => n.startsWith('Taxes'))!;
    fs.writeFileSync(path.join(stored, victim), fs.readFileSync(path.join(stored, victim), 'utf8').replace('text', 'TEXT'));
    fs.rmSync(path.join(stored, 'new.txt'));
    const damaged = await check();
    say(`after damaging one copy and deleting another: ${C.copyVerdict(damaged).headline}`);
    if (damaged.missing.join() !== 'new.txt' || damaged.contentDiffers.join() !== 'Taxes #1 & 50%.pdf') fail(`damage to the backup was not found: missing ${damaged.missing}, different ${damaged.contentDiffers}`);
  } catch (e) {
    fail(`before and after / check a copy: ${(e as Error).stack ?? e}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
