/**
 * Tests for the job behind a check-in (before-and-after snapshot, hand-back checks, job report) and Check a
 * copy: the comparisons on sample data and on real temporary folders, the edge cases (huge folders, folders
 * and files that cannot be read, odd names, a copy with files missing, extra or different, the same size
 * with different contents, a drive removed part-way), privacy (no file contents, no passwords), the
 * wording, and how the screens are wired. Run by the smoke test (npm test).
 * Usage on its own: node dist/scripts/jobs-test.js
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runBackup } from '../engine/backup';
import * as C from '../engine/copycheck';
import * as H from '../engine/handback';
import * as S from '../engine/snapshot';
import { folderSpecs, WIN_HANDBACK, WIN_SNAPSHOT } from '../main/jobprobe';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`jobs: ${msg}`);
};
const isRoot = process.getuid?.() === 0;
const win = process.platform === 'win32';

function write(root: string, rel: string, text: string | Buffer): void {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
}

/** A stand-in file system: the real one, with some folders that refuse to open and a drive that can be "pulled". */
function fakeFs(opts: { locked?: (dir: string) => boolean; pullAfter?: number; root?: string } = {}): S.WalkFs & { pulled: boolean } {
  let reads = 0;
  const f = {
    pulled: false,
    readdir: async (dir: string) => {
      reads++;
      if (opts.pullAfter !== undefined && reads > opts.pullAfter) f.pulled = true;
      if (f.pulled) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      if (opts.locked?.(dir)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return S.realFs.readdir(dir);
    },
    size: S.realFs.size,
    readable: async (dir: string) => !f.pulled && S.realFs.readable(dir),
  };
  return f;
}

const snapBase = (over: Partial<S.MachineSnapshot> = {}): S.MachineSnapshot => ({
  at: '2026-12-01T10:00:00.000Z', host: 'pc', user: 'ann', os: 'Windows 11', apps: { Firefox: '130', 'Old Toolbar': '1.0', Office: '16' }, startup: ['OneDrive', 'Toolbar Updater'],
  accounts: ['ann', 'bob'], admins: ['ann'], printers: ['HP LaserJet'], devices: ['Wi-Fi adapter (code 10)'],
  security: { firewall: true, antivirus: true, encryption: true, autoLogin: false, activated: true }, freeGb: 20, driveHealthy: true, batteryPercent: 80,
  folders: [{ id: 'documents', label: 'Documents', root: '/x', files: 3, bytes: 30, partial: false }], files: 3, partial: false, ...over,
});

// ---------- Snapshot: the file walker and the file comparison ----------

async function walkerAndFiles(tmp: string): Promise<void> {
  const docs = path.join(tmp, 'Documents');
  const pics = path.join(tmp, 'Pictures');
  // Odd names: accents written the Mac way, emoji, quotes, percent and hash signs, a leading dash, a very long name.
  // Windows cannot hold " in a name; the other systems can.
  const odd = ['Re\u0301sume\u0301.docx', 'Taxes 2024 #1 & 50%.pdf', win ? "Ann's notes; (draft) [v2].txt" : "Ann's \"notes\".txt", '-leading dash.txt', 'emoji \u{1F600} photo.jpg', `${'long name '.repeat(20).trim()}.txt`];
  for (const n of odd) write(docs, n, `content of ${n}`);
  write(docs, 'Work/Report.docx', 'report');
  write(docs, 'Work/Deep/a/b/c/d/e.txt', 'deep');
  write(docs, 'Locked/secret plan.txt', 'x');
  write(docs, 'Thumbs.db', 'junk');
  write(docs, '.DS_Store', 'junk');
  write(docs, '~$Report.docx', 'office lock file');
  fs.mkdirSync(path.join(docs, 'Holiday.photoslibrary', 'originals'), { recursive: true });
  write(docs, 'Holiday.photoslibrary/originals/1.heic', 'photo');
  write(pics, 'cat.jpg', 'meow');
  try {
    fs.symlinkSync(tmp, path.join(docs, 'loop'), 'dir');
  } catch {
    /* Windows without the right to make links */
  }
  const specs: S.FolderSpec[] = [{ id: 'documents', label: 'Documents', root: docs }, { id: 'pictures', label: 'Pictures', root: pics }, { id: 'gone', label: 'Old drive', root: path.join(tmp, 'not-there') }];
  const a = await S.walkFolders(specs);
  const keys = [...a.files.keys()];
  for (const n of odd) must(a.files.has(`documents/${n}`), `the walker lost the odd name ${JSON.stringify(n)}`);
  must(a.files.get('documents/Holiday.photoslibrary') === -1 && !keys.some((k) => k.includes('originals/1.heic')), 'a Photos library was walked into instead of listed as one item');
  must(!keys.some((k) => /Thumbs\.db|\.DS_Store|~\$Report/.test(k)), 'junk files were listed');
  must(!keys.some((k) => k.startsWith('documents/loop/')), 'a link was followed');
  must(a.folders.find((f) => f.id === 'gone')?.error === 'could not be read' && !a.folders.find((f) => f.id === 'documents')?.partial, 'a missing folder was not reported, or a complete one was marked partial');
  must(a.files.get('documents/Work/Deep/a/b/c/d/e.txt') === 4, 'a deep file or its size was not listed');

  // Privacy: the snapshot holds names and sizes, never what is inside the files.
  write(docs, 'bank.txt', 'SECRET-CONTENT-4711');
  const withSecret = await S.walkFolders(specs.slice(0, 1));
  const packed = S.packFiles(withSecret.files);
  must(!JSON.stringify([...withSecret.files]).includes('SECRET-CONTENT') && !require('zlib').gunzipSync(packed).toString('utf8').includes('SECRET-CONTENT'), 'file contents ended up in the snapshot');
  const back = S.unpackFiles(packed);
  must(back.size === withSecret.files.size && odd.every((n) => back.has(`documents/${n}`)), 'packing the file list lost names');
  let threw = false;
  try {
    S.unpackFiles(Buffer.from('not a gzip'));
  } catch {
    threw = true;
  }
  must(threw, 'a damaged file list was read as a list');
  fs.rmSync(path.join(docs, 'bank.txt'));

  // Changes between the two lists: deleted, moved, changed, added; an unreadable folder is not "missing".
  const before = await S.walkFolders(specs.slice(0, 2));
  fs.rmSync(path.join(docs, odd[1]));
  fs.renameSync(path.join(docs, 'Work', 'Report.docx'), path.join(pics, 'Report.docx'));
  fs.writeFileSync(path.join(docs, odd[0]), 'edited and longer than before');
  write(docs, 'new letter.docx', 'hello');
  const locked = fakeFs({ locked: (d) => d.endsWith('Locked') });
  const after = await S.walkFolders(specs.slice(0, 2), { fsx: locked });
  must(after.folders[0].partial && after.folders[0].skipped?.join() === 'Locked', `an unreadable folder was not noted: ${JSON.stringify(after.folders[0])}`);
  const cmp = S.compareFiles(before, after);
  must(cmp.missing.length === 1 && cmp.missing[0] === `documents/${odd[1]}`, `missing files wrong: ${cmp.missing}`);
  must(cmp.moved.length === 1 && cmp.moved[0] === 'documents/Work/Report.docx', `moved files wrong: ${cmp.moved}`);
  must(cmp.changed === 1 && cmp.added === 1 && cmp.unchecked === 1, `changed ${cmp.changed}, added ${cmp.added}, unchecked ${cmp.unchecked}`);
  must(cmp.incomplete.includes('Documents'), 'the partly listed folder is not named');
  const words = S.compareSnapshots(snapBase(), snapBase(), cmp);
  must(words[0].id === 'files-missing' && words[0].items![0] === `Documents/${odd[1]}`, `the missing file is not first, or not named with its folder: ${JSON.stringify(words[0])}`);

  // A drive removed part-way: the folder is reported as a whole, not as every file in it gone.
  for (let i = 0; i < 30; i++) write(docs, `many/${i}/f.txt`, 'x');
  const full = await S.walkFolders(specs.slice(0, 1));
  const pulled = fakeFs({ pullAfter: 5 });
  const half = await S.walkFolders(specs.slice(0, 1), { fsx: pulled });
  must(half.folders[0].error === 'stopped answering during the check' && half.files.size === 0, `a pulled drive left half a list: ${JSON.stringify(half.folders[0])}, ${half.files.size} files`);
  const lost = S.compareFiles(full, half);
  must(lost.missing.length === 0 && lost.unreadable.includes('Documents') && lost.unchecked === 0, `a pulled drive showed as missing files: ${JSON.stringify({ ...lost, missing: lost.missing.length })}`);
  const said = S.compareSnapshots(snapBase(), snapBase(), lost);
  must(said[0].id === 'folders-unreadable' && said[0].level === 'problem' && !said.some((c) => c.id === 'files-missing' || c.id === 'files-kept'), 'a pulled drive was not reported plainly');

  // Huge folders: the walk stops at its limit, and only what was listed is compared.
  const huge = await S.walkFolders(specs.slice(0, 1), { maxFiles: 10 });
  must(huge.partial && huge.folders[0].skipped && huge.folders[0].skipped.length > 0, 'a walk stopped at its limit is not marked partial');
  const h = S.compareFiles(full, huge);
  must(h.missing.length === 0 && h.unchecked > 0 && h.kept === huge.files.size, `files beyond the limit counted as missing: ${JSON.stringify({ missing: h.missing.length, unchecked: h.unchecked, kept: h.kept })}`);
  const out = await S.walkFolders(specs.slice(0, 2), { maxMs: -1 });
  must(out.folders.every((f) => f.partial && f.skipped?.[0] === '') && S.compareFiles(full, out).missing.length === 0, 'a walk out of time did not leave its folders uncompared');
  let stopped = false;
  try {
    await S.walkFolders(specs.slice(0, 1), { cancelled: () => true });
  } catch (e) {
    stopped = e instanceof S.Cancelled;
  }
  must(stopped, 'Stop did not stop the walk');

  // A large list compares quickly: 150,000 files, a third of them gone.
  const big = new Map<string, number>();
  for (let i = 0; i < 150000; i++) big.set(`documents/d${i % 300}/file ${i}.txt`, i);
  const fewer = new Map([...big].filter(([, v]) => v % 3 !== 0));
  const t0 = Date.now();
  // d9 holds files 9, 309, 609 ...: all of them gone, but d9 could not be listed the second time.
  const bigCmp = S.compareFiles({ files: big, folders: [{ id: 'documents', label: 'Documents', root: '/', files: big.size, bytes: 0, partial: false }] }, { files: fewer, folders: [{ id: 'documents', label: 'Documents', root: '/', files: fewer.size, bytes: 0, partial: true, skipped: ['d9'] }] });
  must(Date.now() - t0 < 5000, `comparing 150,000 files took ${Date.now() - t0} ms`);
  must(bigCmp.missing.length === 49500 && bigCmp.unchecked === 500, `large comparison wrong: ${bigCmp.missing.length} missing, ${bigCmp.unchecked} unchecked`);
  const trimmed = S.trimComparison(bigCmp);
  must(trimmed.missing.length === 2000 && trimmed.missingCount === bigCmp.missing.length && S.compareSnapshots(snapBase(), snapBase(), trimmed)[0].message.startsWith(bigCmp.missing.length.toLocaleString('en-US')), 'a cut-short list lost its real count');

  // Real permissions, where this account is held to them.
  if (!isRoot && !win) {
    fs.chmodSync(path.join(docs, 'Locked'), 0o000);
    try {
      const real = await S.walkFolders(specs.slice(0, 1));
      must(real.folders[0].skipped?.includes('Locked'), 'a folder this account may not open was not noted');
    } finally {
      fs.chmodSync(path.join(docs, 'Locked'), 0o755);
    }
  }
}

// ---------- Snapshot: the comparison in words ----------

function snapshotWords(): void {
  const before = snapBase();
  const after = snapBase({
    apps: { Firefox: '132', Office: '16', Malwarebytes: '5' }, startup: ['OneDrive'], accounts: ['ann', 'bob', 'repair'], admins: ['ann', 'repair'], printers: [], devices: ['Bluetooth (code 43)'],
    security: { firewall: false, antivirus: true, encryption: true, autoLogin: true, activated: true }, freeGb: 35, driveHealthy: false,
  });
  const ids = (a: S.Audience) => S.compareSnapshots(before, after, null, a);
  const tech = ids('technician');
  const want = ['apps-removed', 'apps-added', 'apps-updated', 'accounts-added', 'admins-added', 'devices-new', 'devices-fixed', 'printers-removed', 'startup', 'security-firewall', 'security-autoLogin', 'drive', 'space'];
  for (const id of want) must(tech.some((c) => c.id === id), `the comparison has no "${id}"`);
  must(tech.findIndex((c) => c.level !== 'problem') > tech.filter((c) => c.level === 'problem').length - 1, 'the comparison is not worst first');
  must(tech.find((c) => c.id === 'apps-updated')!.items![0] === 'Firefox: 130 to 132', 'updated program versions not shown');
  const customer = ids('customer');
  const owner = ids('owner');
  // The customer's report says what was found, not what the technician should do; the owner's says "snapshot".
  for (const c of customer) must(!/handing|hand it back|Remove any|the customer|Take that away/i.test(c.message), `report wording gives the technician's instructions: ${c.message}`);
  for (const c of owner) must(!/check-in|customer/i.test(`${c.title} ${c.message}`), `simple-mode wording mentions check-in or the customer: ${c.message}`);
  must(owner.some((c) => /snapshot/.test(c.message)), 'simple-mode wording does not refer to the snapshot');
  must(S.compareSnapshots(before, before, null).length === 0, 'an unchanged computer reported changes');
  const unknown = S.compareSnapshots(snapBase({ apps: null, accounts: null, security: {} }), after, null);
  must(!unknown.some((c) => /^apps|^accounts|^security/.test(c.id)), 'facts that could not be read at check-in were compared');
  must(S.snapshotLine(before).includes('3 programs, 3 files in 1 folder, 2 accounts, 1 printer'), `the snapshot line is wrong: ${S.snapshotLine(before)}`);
  // Plain words: no exclamation marks, no blame.
  for (const c of [...tech, ...customer, ...owner]) must(!/!|\byou (did|broke|caused)\b/i.test(c.message), `"${c.message}" uses an exclamation mark or blames`);
}

// ---------- Hand-back checks and the job report ----------

function handback(root: string): void {
  const facts = (over: Partial<H.HandbackFacts> = {}): H.HandbackFacts => ({ platform: 'win32', elevated: false, online: true, driveHealthy: true, freePercent: 40, restartPending: false, updatesPausedUntil: null, safeMode: false, bitlockerSuspended: false, crashesSince: 0, batteryPercent: 90, toolsInstalled: [], settingsChanged: [], ...over });
  const now = new Date('2026-12-09T12:00:00Z');
  const before = snapBase();
  const files: S.FileComparison = { kept: 3, missing: [], moved: [], changed: 0, added: 0, unchecked: 0, incomplete: [], unreadable: [] };
  const good = H.handbackChecks(facts(), before, snapBase(), files, now);
  must(good.every((c) => c.level === 'good'), `a healthy computer has checks to sort out: ${good.filter((c) => c.level !== 'good').map((c) => c.id)}`);
  must(good[0].id === 'files-kept' || good.some((c) => c.id === 'files-kept'), 'kept files are not confirmed');

  const bad = H.handbackChecks(facts({ online: false, freePercent: 3, restartPending: true, safeMode: true, bitlockerSuspended: true, updatesPausedUntil: '2027-01-05T00:00:00Z', crashesSince: 2, batteryPercent: 55, toolsInstalled: ['HWiNFO'], settingsChanged: ['Show file extensions'] }), before, snapBase({ security: { ...before.security, firewall: false, autoLogin: true }, accounts: ['ann', 'bob', 'repair'] }), { ...files, missing: ['documents/a.txt'], kept: 2 }, now);
  const ids = bad.map((c) => c.id);
  for (const id of ['files-missing', 'accounts-added', 'online', 'space', 'restart', 'safe-mode', 'bitlocker', 'updates-paused', 'firewall', 'autoLogin', 'crashes', 'tools', 'settings', 'battery']) must(ids.includes(id), `the hand-back checks have no "${id}"`);
  must(bad[0].level === 'problem' && ids.indexOf('battery') > ids.indexOf('online'), 'hand-back checks are not worst first');
  must(bad.find((c) => c.id === 'firewall')!.level === 'problem' && bad.find((c) => c.id === 'autoLogin')!.level === 'problem', 'a protection turned off during the repair is not a problem');
  must(bad.find((c) => c.id === 'tools')!.action === 'undo' && bad.find((c) => c.id === 'space')!.action === 'space', 'checks do not lead to the screen that helps');
  // Every check has words for the customer's report, without the technician's instructions.
  for (const c of [...good, ...bad]) {
    must(c.report && c.report.length > 5, `the check "${c.id}" has no words for the report`);
    must(!/before handing|hand it back|Undo Center|Remove the ones|tell the customer|Make sure the customer/i.test(c.report!), `the report wording of "${c.id}" gives the technician's instructions: ${c.report}`);
    must(!/!/.test(c.message + c.report), `"${c.message}" has an exclamation mark`);
  }
  // Paused updates that already ended are not reported; without a snapshot the files are "not checked".
  must(!H.handbackChecks(facts({ updatesPausedUntil: '2026-01-01T00:00:00Z' }), before, snapBase(), files, now).some((c) => c.id === 'updates-paused'), 'a pause that has ended was reported');
  must(H.handbackChecks(facts(), null, snapBase(), null, now)[0].id === 'files', 'without a check-in snapshot the files are not marked as not checked');
  must(H.handbackChecks(facts({ bitlockerSuspended: null }), before, snapBase(), files, now).find((c) => c.id === 'bitlocker')?.level === 'skipped', 'an unread BitLocker state is not marked as not checked');
  must(!H.handbackChecks(facts({ platform: 'darwin', safeMode: true, bitlockerSuspended: true }), before, snapBase({ security: { firewall: true, gatekeeper: false, sip: true } }), files, now).some((c) => ['safe-mode', 'bitlocker', 'antivirus'].includes(c.id)), 'Windows-only checks ran for a Mac');
  must(H.handbackChecks(facts({ platform: 'darwin' }), snapBase({ security: { gatekeeper: true } }), snapBase({ security: { gatekeeper: false } }), files, now).find((c) => c.id === 'gatekeeper')?.level === 'problem', 'Gatekeeper turned off during the repair is not a problem');
  // The permission prompt (UAC), often turned off on purpose during the repair: always flagged at hand-back.
  const uacOff = H.handbackChecks(facts(), snapBase({ security: { ...before.security, uac: true } }), snapBase({ security: { ...before.security, uac: false } }), files, now).find((c) => c.id === 'uac');
  must(uacOff?.level === 'problem' && /Tweaks/.test(uacOff.message) && !/Tweaks|untick/.test(uacOff.report ?? ''), `the permission prompt left off is not flagged at hand-back: ${JSON.stringify(uacOff)}`);
  must(H.handbackChecks(facts(), before, snapBase({ security: { ...before.security, uac: true } }), files, now).find((c) => c.id === 'uac')?.level === 'good', 'the permission prompt switched on is not confirmed');

  // The tick list: every item valid, platform-specific ones only on their system, accessories filled in.
  const items = JSON.parse(fs.readFileSync(path.join(root, 'definitions', 'handback.json'), 'utf8')) as H.ManualItem[];
  must(items.length >= 8 && new Set(items.map((i) => i.id)).size === items.length, 'the hand-back tick list is too short or has a repeated id');
  const screens = [...fs.readFileSync(path.join(root, 'renderer', 'app.js'), 'utf8').matchAll(/\{ id: '([a-z]+)', name:/g)].map((m) => m[1]);
  for (const i of items) {
    must(/^[a-z0-9-]{1,40}$/.test(i.id), `tick list id "${i.id}" would not be saved`);
    must(!i.screen || screens.includes(i.screen), `tick list item "${i.id}" opens a screen that does not exist: ${i.screen}`);
    must(!/!/.test(i.text) && (!i.platforms || i.platforms.every((p) => ['win32', 'darwin', 'linux'].includes(p))), `tick list item "${i.id}" is not plain or names an unknown system`);
  }
  const mac = H.manualItems(items, 'darwin', ' charger and mouse ');
  must(mac.some((i) => i.text.includes('charger and mouse')) && !mac.some((i) => i.platforms?.includes('win32') && !i.platforms.includes('darwin')), 'tick list not fitted to a Mac with accessories');
  must(!H.manualItems(items, 'linux', '').some((i) => i.needsAccessories), 'the accessories line shows with nothing left with the computer');

  // Passwords in the notes are spotted; advice that only mentions a password is not.
  for (const t of ['Password: Fluffy2024', 'customer password is hunter2', 'PIN: 4321', 'pw - abc123', 'login = ann/secret', 'password "Sunshine1"']) must(H.mentionsPassword(t), `"${t}" was not spotted as a password`);
  for (const t of ['Reset the Wi-Fi password on the router.', 'Asked the customer to choose a new password.', 'Use a password manager.', 'Pinned the printer to the taskbar.', '']) must(!H.mentionsPassword(t), `"${t}" was taken for a password`);

  // The report: escaped, in the customer's words, no repeats, no "Invalid Date", nothing missing breaks it.
  const data: H.JobReportData = {
    generatedAt: '2026-12-09T12:00:00Z', version: '0.20.0', shop: { name: 'Bench & Co', phone: '555 0100', email: '' }, customer: { name: '<script>alert(1)</script> O\'Brien', phone: '555', email: 'a@b.c' },
    device: 'Laptop', machine: { maker: 'Dell', model: 'XPS 13', serial: 'ABC' }, os: 'Windows 11', checkedIn: '2026-12-01T09:00:00Z', returned: 'not a date', problem: 'Slow\nand noisy', accessories: 'Charger', condition: '',
    notes: { found: 'Full drive', done: 'Cleaned up', parts: '', advice: 'Keep 20% free' }, runs: [{ title: 'Fix my computer', startedAt: '2026-12-02T10:00:00Z', overall: 'attention', lines: ['Drive: almost full'] }],
    changes: { tweaks: [], tools: ['HWiNFO'] }, speed: { before: 40, after: 75, lines: ['Drive faster'] },
    comparison: S.compareSnapshots(before, snapBase({ apps: { ...before.apps, Zoom: '6' } }), files, 'customer'), checks: good, checksAt: '2026-12-09T11:00:00Z', ticks: [{ text: 'Charger', done: true }, { text: 'Clock', done: false }],
  };
  const html = H.jobReportHtml(data);
  must(!html.includes('<script>') && html.includes('&lt;script&gt;') && html.includes('O&#39;Brien') && html.includes('Bench &amp; Co'), 'the report does not escape what was typed');
  must(!/Invalid Date/.test(html) && !html.includes('>Returned<'), 'a bad date was printed');
  must(html.includes('Programs added') && (html.match(/Your files|Customer files/g) ?? []).length === 1, 'the report repeats a check under Before and after, or leaves out a change');
  must(!html.includes('<h2>Parts</h2>') && html.includes('&#9745; Charger') && html.includes('&#9744; Clock') && html.includes('Slow<br>and noisy'), 'report sections or ticks wrong');
  must(!/before handing|Remove any the customer/i.test(html), 'the report gives the technician\'s instructions to the customer');
}

// ---------- Check a copy ----------

const tree = (root: string, files: [string, number][], over: Partial<C.Tree> = {}): C.Tree => ({ root, files: new Map(files), real: new Map(), skipped: [], unreadable: new Set(), bytes: files.reduce((n, [, s]) => n + Math.max(0, s), 0), partial: false, ...over });

function copyMatching(): void {
  const original = tree('/o', [
    ['a.txt', 10], ['Photos/IMG 1.jpg', 100], ['Photos/IMG 2.jpg', 100], ['Re\u0301sume\u0301.docx'.normalize('NFC'), 20], ['Notes/Invoice 1:2.pdf', 30], ['Letter.DOCX', 5], ['old.txt', 7], ['short.mov', 500], ['empty.txt', 0], ['dup.txt', 3], ['Locked/x.txt', 1], ['shared.txt', 9],
  ]);
  const copy = tree('/c', [
    ['a.txt', 10], ['Photos/IMG 1.jpg', 100], ['Re\u0301sume\u0301.docx'.normalize('NFC'), 20], ['Notes/Invoice 1\uFF1A2.pdf', 30], ['letter.docx', 5], ['old (restored).txt', 7], ['short.mov', 120], ['empty.txt', 0], ['dup.txt', 3],
    ['extra 1.txt', 1], ['Other/extra 2.txt', 1], ['shared.txt', 2], ['shared (migrated).txt', 9],
  ], { skipped: ['Locked'] });
  const { result: r, pairs } = C.compareTrees(original, copy);
  must(r.missing.join() === 'Photos/IMG 2.jpg', `missing files wrong: ${r.missing}`);
  must(r.different.length === 1 && r.different[0].path === 'short.mov' && r.different[0].copy === 120, `different sizes wrong: ${JSON.stringify(r.different)}`);
  must(r.unchecked.length === 1 && r.unchecked[0].path === 'Locked/x.txt', `a file in a folder of the copy that could not be read counted as missing: ${JSON.stringify(r.unchecked)}`);
  const loose = r.loose.map((l) => `${l.original}>${l.copy}`).sort();
  must(r.matchedLoosely === 4 && loose.join('|') === ['Letter.DOCX>letter.docx', 'Notes/Invoice 1:2.pdf>Notes/Invoice 1\uFF1A2.pdf', 'old.txt>old (restored).txt', 'shared.txt>shared (migrated).txt'].sort().join('|'), `loose matches wrong: ${loose}`);
  must(r.same === 5 && r.extra === 3 && r.extras.includes('shared.txt'), `same ${r.same}, extra ${r.extra} (${r.extras})`);
  must(!pairs.some(([o]) => o === 'empty.txt') && pairs.length === r.same + r.matchedLoosely - 1, 'empty files were queued for a content check, or a pair is missing');
  must(C.besideOf('a/b/photo (restored 2).jpg') === 'a/b/photo.jpg' && C.besideOf('README (migrated)') === 'README' && C.besideOf('photo.jpg') === null, 'names kept beside another not recognised');

  // The original had files in a folder it could not list: copies of those are not "only in the copy".
  const o2 = tree('/o', [['a.txt', 1]], { skipped: ['Private'] });
  const c2 = tree('/c', [['a.txt', 1], ['Private/p.txt', 1]]);
  must(C.compareTrees(o2, c2).result.extra === 0, 'a copy of a file the original could not list counted as extra');
  // An original file whose size could not be read, and a copy that could not be read.
  const o3 = tree('/o', [['a.txt', -1], ['b.txt', 4]], { unreadable: new Set(['a.txt']) });
  const c3 = tree('/c', [['a.txt', 3], ['b.txt', -1]], { unreadable: new Set(['b.txt']) });
  const r3 = C.compareTrees(o3, c3).result;
  must(r3.unchecked.length === 2 && !r3.missing.length && !r3.different.length, `unreadable files not reported as unchecked: ${JSON.stringify(r3)}`);

  // Huge folders: 200,000 files in one folder, half of them not copied, compared in a few seconds.
  const many: [string, number][] = [];
  for (let i = 0; i < 200000; i++) many.push([`Big/file ${i}.dat`, i]);
  const t0 = Date.now();
  const big = C.compareTrees(tree('/o', many), tree('/c', many.filter(([, s]) => s % 2 === 0))).result;
  must(Date.now() - t0 < 8000, `comparing 200,000 files took ${Date.now() - t0} ms`);
  must(big.missing.length === 100000 && big.same === 100000, `large comparison wrong: ${big.missing.length} missing`);

  // The verdict: worst first, plain, and honest about what was not compared.
  const v = C.copyVerdict(r);
  must(v.level === 'problem' && v.lines[0].level === 'problem' && /1 file not in the copy/.test(v.headline) && v.lines.some((l) => l.id === 'sizes-only'), `verdict wrong: ${JSON.stringify(v).slice(0, 400)}`);
  const allGood = C.copyVerdict({ ...C.compareTrees(tree('/o', [['a', 1]]), tree('/c', [['a', 1]])).result, contents: true, contentsChecked: 1, contentsToCheck: 1 });
  must(allGood.level === 'good' && allGood.headline === 'Every file is in the copy, with the same contents', `all-good verdict wrong: ${allGood.headline}`);
  must(C.copyVerdict(C.compareTrees(tree('/o', []), tree('/c', [['x', 1]])).result).headline === 'The original folder is empty', 'an empty original was not said plainly');
  const onlyUnchecked = C.copyVerdict(r3);
  must(onlyUnchecked.level === 'attention' && /could not be checked/.test(onlyUnchecked.headline), 'files that could not be read were not reported');
  for (const l of [...v.lines, ...allGood.lines, ...onlyUnchecked.lines]) must(!/!/.test(l.message + l.title), `"${l.message}" has an exclamation mark`);

  // The saved list: every finding, quotes doubled, and nothing a spreadsheet would run as a formula.
  const csv = C.comparisonCsv({ ...r, missing: ['=HYPERLINK("http://x")', 'a "quoted" name.txt', '-2+3.txt'] });
  must(csv.includes(`"'=HYPERLINK(""http://x"")"`) && csv.includes('"a ""quoted"" name.txt"') && csv.includes(`"'-2+3.txt"`) && csv.includes('"Different size","short.mov","500","120"') && csv.includes('"Could not be checked","Locked/x.txt"'), `the saved list is wrong:\n${csv}`);
}

async function copyOnDisk(tmp: string): Promise<void> {
  const o = path.join(tmp, 'orig');
  const c = path.join(tmp, 'copy');
  const names = ['keep.txt', 'Re\u0301sume\u0301.docx', 'emoji \u{1F600}.jpg', 'sub/deep/report #1.pdf', 'same size.bin', 'gone.txt', 'big.dat', 'restored.txt'];
  for (const n of names) write(o, n, n === 'big.dat' ? Buffer.alloc(3 * 1024 * 1024, 7) : n === 'same size.bin' ? 'AAAA-original' : `content of ${n}`);
  for (const n of names.filter((x) => x !== 'gone.txt')) fs.mkdirSync(path.dirname(path.join(c, n)), { recursive: true });
  for (const n of names.filter((x) => !['gone.txt', 'same size.bin', 'restored.txt'].includes(x))) {
    // The copy writes names the Windows way (NFC), the original kept the Mac way: they must still match.
    fs.copyFileSync(path.join(o, n), path.join(c, n.normalize('NFC')));
  }
  write(c, 'same size.bin', 'AAAA-damaged!');
  // Restored beside the customer's own different file of the same name and size.
  write(c, 'restored.txt', 'X'.repeat('content of restored.txt'.length));
  fs.copyFileSync(path.join(o, 'restored.txt'), path.join(c, 'restored (restored).txt'));
  write(c, 'extra.txt', 'only here');
  write(c, 'half.dat.mendkit-part', 'unfinished');
  fs.mkdirSync(path.join(c, 'System Volume Information'));
  write(c, 'System Volume Information/x', 'drive junk');

  const a = await C.listTree(o, 'original');
  const b = await C.listTree(c, 'copy');
  must(!b.files.has('half.dat.mendkit-part') && ![...b.files.keys()].some((k) => k.startsWith('System Volume')), 'MendKit\'s unfinished copies or the drive\'s own folders were listed');
  const { result, pairs } = C.compareTrees(a, b);
  must(result.missing.join() === 'gone.txt' && result.extra === 2 && result.extras.join() === 'extra.txt,restored (restored).txt', `listing real folders: missing ${result.missing}, extra ${result.extras}`);
  must(result.same === 7 && result.contentDiffers.length === 0, `before the content check: same ${result.same}`);
  let progress = 0;
  await C.compareContents(result, pairs, a, b, { onProgress: () => progress++ });
  must(result.contentDiffers.join() === 'same size.bin', `same size, different contents not found: ${result.contentDiffers}`);
  must(result.same === 5 && result.matchedLoosely === 1 && result.loose[0]?.copy === 'restored (restored).txt' && result.extras.join() === 'extra.txt,restored.txt', `a copy restored beside the customer's own file was not found by content: ${JSON.stringify({ loose: result.loose, extras: result.extras })}`);
  must(result.contentsChecked === pairs.length && progress > 0, 'not every pair was compared, or no progress shown');
  const v = C.copyVerdict(result);
  must(v.level === 'problem' && v.lines.some((l) => l.id === 'content') && !v.lines.some((l) => l.id === 'sizes-only'), 'the verdict after a content check is wrong');

  // A file that cannot be read during the content check is "could not be checked", not different.
  const t2 = C.compareTrees(a, b);
  await C.compareContents(t2.result, t2.pairs, a, b, { hash: async (f) => (f.includes('keep.txt') ? Promise.reject(Object.assign(new Error('locked'), { code: 'EBUSY' })) : require('../engine/backup').hashFile(f)) });
  must(t2.result.unchecked.some((u) => u.path === 'keep.txt') && !t2.result.contentDiffers.includes('keep.txt'), `an unreadable file was reported as different: ${JSON.stringify(t2.result.unchecked)}`);
  if (!isRoot && !win) {
    fs.chmodSync(path.join(o, 'keep.txt'), 0o000);
    try {
      const t3 = C.compareTrees(await C.listTree(o, 'original'), b);
      await C.compareContents(t3.result, t3.pairs, await C.listTree(o, 'original'), b);
      must(t3.result.unchecked.some((u) => u.path === 'keep.txt'), 'a file this account may not read was not reported');
    } finally {
      fs.chmodSync(path.join(o, 'keep.txt'), 0o644);
    }
  }

  // Stopped during the content check: what was compared is kept, and the verdict says it is not complete.
  const t4 = C.compareTrees(a, b);
  let n = 0;
  await C.compareContents(t4.result, t4.pairs, a, b, { cancelled: () => ++n > 2 });
  must(t4.result.contentsStopped && t4.result.contentsChecked === 2 && C.copyVerdict(t4.result).lines.some((l) => l.id === 'stopped'), 'stopping the content check lost the result or did not say so');

  // A folder of the copy that cannot be read: the files that would be in it are not "missing".
  const lockedCopy = await C.listTree(c, 'copy', { fsx: fakeFs({ locked: (d) => d.endsWith(path.join('sub', 'deep')) }) });
  const r5 = C.compareTrees(a, lockedCopy).result;
  must(r5.unchecked.some((u) => u.path === 'sub/deep/report #1.pdf') && !r5.missing.includes('sub/deep/report #1.pdf'), 'a file in an unreadable folder of the copy was reported as missing');

  // The drive with the copy removed part-way: while listing, and while comparing contents.
  let gone: unknown = null;
  try {
    await C.listTree(c, 'copy', { fsx: fakeFs({ pullAfter: 1 }) });
  } catch (e) {
    gone = e;
  }
  must(gone instanceof C.DriveGone && (gone as C.DriveGone).side === 'copy' && /unplugged/.test((gone as Error).message), `a drive removed while listing was not said plainly: ${gone}`);
  const t6 = C.compareTrees(a, b);
  const pulled = fakeFs();
  gone = null;
  let calls = 0;
  try {
    await C.compareContents(t6.result, t6.pairs, a, b, {
      fsx: { ...pulled, readable: async (d) => !(pulled.pulled && d === c) && S.realFs.readable(d) },
      hash: async (f) => {
        if (++calls >= 3) pulled.pulled = true;
        if (pulled.pulled && f.startsWith(c)) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return require('../engine/backup').hashFile(f);
      },
    });
  } catch (e) {
    gone = e;
  }
  must(gone instanceof C.DriveGone && (gone as C.DriveGone).side === 'copy', `a drive removed while comparing contents was not said plainly: ${gone}`);
  if (!win) {
    // And for real: the copy's folder taken away part-way through (Windows keeps a just-read file open a moment longer).
    const t7 = C.compareTrees(a, b);
    const away = `${c}-unplugged`;
    gone = null;
    calls = 0;
    try {
      await C.compareContents(t7.result, t7.pairs, a, b, {
        hash: async (f) => {
          if (++calls === 3) fs.renameSync(c, away);
          return require('../engine/backup').hashFile(f);
        },
      });
    } catch (e) {
      gone = e;
    } finally {
      if (fs.existsSync(away)) fs.renameSync(away, c);
    }
    must(gone instanceof C.DriveGone && (gone as C.DriveGone).side === 'copy', `a copy folder taken away while comparing contents was not said plainly: ${gone}`);
  }
  let empty: unknown = null;
  try {
    await C.listTree(path.join(tmp, 'nowhere'), 'original');
  } catch (e) {
    empty = e;
  }
  must(empty instanceof Error && /original folder could not be opened/.test((empty as Error).message), 'a missing original folder was not said plainly');

  // Huge folders: the list stops at its limit and the rest of the copy is not called missing.
  const capped = await C.listTree(c, 'copy', { maxFiles: 2 });
  const r7 = C.compareTrees(a, capped).result;
  must(capped.partial && r7.missing.length <= 1, `a copy listed only in part produced false missing files: ${r7.missing}`);
  must(C.copyVerdict({ ...C.compareTrees(await C.listTree(o, 'original', { maxFiles: 2 }), b).result }).lines.some((l) => l.id === 'partial'), 'a partly listed original is not reported');

  // Choosing the folders: the same one twice, one inside the other, or the top of a MendKit backup.
  must(/same folder twice/.test(C.copyCheckProblem(o, `${o}${path.sep}`)!) && /inside the original/.test(C.copyCheckProblem(o, path.join(o, 'sub'))!) && /original is inside/.test(C.copyCheckProblem(path.join(o, 'sub'), o)!), 'overlapping folders were allowed');
  must(C.copyCheckProblem(o, c) === null && C.copyCheckProblem('/a/b', '/a/bc', 'linux') === null, 'two separate folders were refused');
  must(/same folder/.test(C.copyCheckProblem('C:\\Users\\Ann', 'c:\\users\\ann', 'win32')!) && C.copyCheckProblem('/home/Ann', '/home/ann', 'linux') === null, 'capitals were judged wrongly for the system');
  const bk = path.join(tmp, 'backup');
  const saved = await runBackup({ dir: bk, computer: 'pc', items: [{ id: 'documents', label: 'Documents', root: o }], apps: null, onEvent: () => undefined }).done;
  must(saved.copied === names.length, `the backup for the next check did not copy every file: ${JSON.stringify(saved)}`);
  must(/files\/documents for Documents/.test(C.copyCheckProblem(o, bk) ?? ''), `the top of a MendKit backup was not explained: ${C.copyCheckProblem(o, bk)}`);

  // A real MendKit backup checks out complete; one damaged copy and one deleted copy are found.
  const stored = path.join(bk, 'files', 'documents');
  const r8 = C.compareTrees(await C.listTree(o, 'original'), await C.listTree(stored, 'copy'));
  await C.compareContents(r8.result, r8.pairs, await C.listTree(o, 'original'), await C.listTree(stored, 'copy'));
  must(C.copyVerdict(r8.result).level === 'good' && r8.result.same + r8.result.matchedLoosely === names.length, `a fresh MendKit backup did not check out: ${C.copyVerdict(r8.result).headline}`);
  fs.writeFileSync(path.join(stored, 'keep.txt'), 'content of keep.tx!');
  fs.rmSync(path.join(stored, 'big.dat'));
  const back2 = await C.listTree(stored, 'copy');
  const orig2 = await C.listTree(o, 'original');
  const r9 = C.compareTrees(orig2, back2);
  await C.compareContents(r9.result, r9.pairs, orig2, back2);
  must(r9.result.missing.join() === 'big.dat' && r9.result.contentDiffers.join() === 'keep.txt', `damage to a backup not found: ${JSON.stringify({ m: r9.result.missing, d: r9.result.contentDiffers })}`);
}

// ---------- Probes: no passwords, and the folder list ----------

function probes(root: string, tmp: string): void {
  // The snapshot reads whether automatic sign-in is on, never the password kept for it, and no file contents.
  const src = fs.readFileSync(path.join(root, 'src', 'main', 'jobprobe.ts'), 'utf8');
  must(/-Name AutoAdminLogon\)/.test(WIN_SNAPSHOT) && !/\.DefaultPassword|-Name DefaultPassword|DefaultPassword'/.test(WIN_SNAPSHOT), 'the Windows snapshot may read the automatic sign-in password');
  must(!/kcpassword|RecoveryPassword|Get-Content|\bcat\s|readFileSync\(path\.join\(spec/.test(src.replace(/^\s*(\/\/|\*|#).*$/gm, '')), 'a probe reads a password or a file\'s contents');
  must(/\$q -in 0,1,2,3,4,6/.test(WIN_HANDBACK) && /\$b -in 1,3,5,6/.test(WIN_SNAPSHOT), 'BitLocker state codes do not match src/engine/encryption.ts');
  // Other accounts' folders are listed when readable; Public and Default, and this account's own home, are not.
  const users = path.join(tmp, 'Users');
  for (const p of ['ann/Documents', 'ann/Desktop', 'bob/Pictures', 'Public/Documents', 'Default/Documents', 'tech/Documents']) fs.mkdirSync(path.join(users, p), { recursive: true });
  const mine = [{ id: 'documents', label: 'Documents', root: path.join(users, 'tech', 'Documents') }, { id: 'desktop', label: 'Desktop', root: path.join(users, 'tech') }, { id: 'music', label: 'Music', root: path.join(users, 'tech', 'Music') }];
  const specs = folderSpecs(mine, { platform: 'linux', home: path.join(users, 'tech'), usersRoot: users });
  const ids = specs.map((s) => s.id).sort();
  must(ids.join() === ['ann:desktop', 'ann:documents', 'bob:pictures', 'documents'].sort().join(), `customer folders wrong: ${ids}`);
  must(specs.find((s) => s.id === 'ann:documents')!.label === 'ann: Documents', 'other accounts\' folders are not labelled with the account');
}

// ---------- Screens ----------

function screens(root: string): void {
  const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8');
  const html = read('renderer/index.html');
  must(html.indexOf('src="job.js"') > html.indexOf('src="app.js"') && html.includes('href="job.css"'), 'job.js is not loaded after app.js, or job.css is not loaded');
  const ui = read('renderer/job.js');
  const preload = read('src/preload/preload.ts');
  const mainText = read('src/main/job.ts') + read('src/main/copycheck.ts') + read('src/main/checkin.ts');
  // Every call the screens make exists in the preload, and every channel it uses has a handler.
  for (const m of new Set([...ui.matchAll(/api\.(\w+)\(/g)].map((x) => x[1]))) must(new RegExp(`\\b${m}: \\(`).test(preload), `job.js calls api.${m}, which the preload does not offer`);
  for (const ch of ['job-get', 'job-snapshot', 'job-handback', 'job-cancel', 'job-save', 'job-report', 'snapshot-get', 'snapshot-take', 'snapshot-compare', 'snapshot-forget', 'copy-pick', 'copy-check', 'copy-check-cancel', 'copy-check-csv']) {
    must(preload.includes(`'${ch}'`) && mainText.includes(`ipcMain.handle('${ch}'`), `the channel ${ch} is not wired from the preload to the main process`);
  }
  // Questions come before anything that replaces or deletes, and simple mode can reach its two features.
  for (const call of ['jobSnapshot(id, true', 'snapshotTake(true', 'snapshotForget(true']) {
    const at = ui.indexOf(`api.${call}`);
    must(at > 0 && /confirmFirst\(|twoStep\(/.test(ui.slice(Math.max(0, at - 700), at)), `api.${call} is not behind a question`);
  }
  must(/UNDO_EXTRAS\.push\(/.test(ui) && /ALL_TOOLS\.push\(\['Check a copy'/.test(ui), 'Before and after or Check a copy cannot be reached');
  const app = read('renderer/app.js');
  must(/showCopyCheck\(\)/.test(app.slice(app.indexOf('function renderMigrate'), app.indexOf('async function renderReceive'))) && /showJob\(c\.id\)/.test(app), 'the Migrate screen or the Check-in list does not open the new screens');
  must(!/textContent: '[^']*!'|textContent: `[^`]*!`/.test(ui), 'job.js has an exclamation mark in its text');
  // The report never replaces a file: a fresh name is offered, and a file that exists is refused.
  must(/flag: 'wx'/.test(read('src/main/job.ts')) && /flag: 'wx'/.test(read('src/main/copycheck.ts')) && /already there\. MendKit does not replace files/.test(read('src/main/job.ts')), 'saving a report or list could replace a file');
}

export async function jobsTests(root: string): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-jobs-'));
  try {
    await walkerAndFiles(path.join(tmp, 'walk'));
    snapshotWords();
    console.log('before and after: odd names, links, junk, packages, huge and partly listed folders, locked folders and a pulled drive compared without false missing files; no file contents kept; wording per reader OK');
    handback(root);
    console.log('hand-back checks and job report: every check judged on each system, customer wording without technician instructions, passwords in notes spotted, report escaped OK');
    copyMatching();
    await copyOnDisk(path.join(tmp, 'copy'));
    console.log('check a copy: missing, extra, different size, same size with different contents, capitals, accents, look-alike names, "(restored)" copies, unreadable files and folders, a pulled drive, Stop, huge folders and a real MendKit backup OK');
    probes(root, tmp);
    screens(root);
    console.log('job screens: no passwords read, other accounts\' folders found, every call wired, questions before replacing or deleting, files never replaced OK');
  } finally {
    // Windows can keep a file that was just read open a moment longer.
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

if (require.main === module) {
  jobsTests(path.join(__dirname, '..', '..')).catch((err) => {
    console.error(String(err?.stack ?? err));
    process.exit(1);
  });
}
