/**
 * 0.21.1: a move between computers survives leaving the screen, a second move, and MendKit closing.
 *
 *  - Staying paired: after one pairing with the code, the next move between the same two computers (the
 *    programs after the files, or a move run again after the connection dropped) needs no code. It needs the
 *    kept pairing's key: a wrong key, or a computer that forgot the pairing, gets nothing, and a computer
 *    pretending to be the new one is refused before anything is sent. Each resumed move has its own keys.
 *  - A move run again skips what already arrived without reading it again (the move record), and still
 *    copies what changed.
 *  - MendKit's own staging (the programs and settings that come with a move) is replaced by a newer copy,
 *    never kept beside it as "(migrated)"; a "(migrated)" copy left by 0.21.0 is folded into the real name.
 *  - A shortcut whose name is taken here is not added beside it.
 *  - The app list from the first move stays for a second move from the same computer.
 *  - Browser data: bookmarks merged, history put in place with its journal kept apart, Firefox opening the old
 *    profile, and all of it put back by the undo.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { arrivedBeside, chromiumWaiting, firefoxWaiting, mergeBookmarks, placeChromium, placeFirefox, undoPlaced } from '../engine/browserdata';
import { Channel, KeptPairing, KeptPairings, MigrateEvent, MigrateSummary, resumeSecrets, runSource, stagedFiles, startDestination } from '../engine/migrate';
import { MoveRecord } from '../engine/topup';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`stay paired: ${msg}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LOCAL = '127.0.0.1';

export async function stayPairedTests(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mendkit-stay-'));
  try {
    await pairingKept(tmp);
    await impostors(tmp);
    await movedAgain(tmp);
    stagedCopies(tmp);
    browsers(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function pairingKept(tmp: string): Promise<void> {
  const src = path.join(tmp, 'p-old');
  const dst = path.join(tmp, 'p-new');
  const dst2 = path.join(tmp, 'p-new-programs');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'letter.txt'), 'dear customer');
  const pairings = new KeptPairings();
  const events: MigrateEvent[] = [];
  const appsFile = path.join(tmp, 'apps.json');
  const dest = await startDestination({ name: 'new', roots: { documents: dst, programs: dst2 }, appsFile, pairings, onEvent: (e) => events.push(e), port: 0, beacon: false });
  let kept = null as (KeptPairing & { peer: string }) | null;
  const first = await runSource({ host: LOCAL, port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: { apps: ['firefox'] }, probeBytes: 0, info: { machine: 'old-1' }, onPairing: (p) => (kept = p), onEvent: () => undefined }).done;
  must(first.copied === 1, `the first move did not copy: ${JSON.stringify(first)}`);
  must(kept && kept.peer === 'new' && /^[0-9a-f]{32}$/.test(kept.id) && kept.key.length === 32, 'the old computer kept no pairing');
  must(pairings.peers().includes('old'), 'the new computer kept no pairing');
  must(fs.existsSync(appsFile), 'the app list did not arrive');

  // The second move: the programs, with no code. The code on the new computer is not used up by it.
  const codeBefore = dest.code;
  const codeEvents = events.filter((e) => e.phase === 'code').length;
  fs.mkdirSync(path.join(tmp, 'p-prog'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'p-prog', 'programs.json'), '{"v":1}');
  let lost = false;
  const second = await runSource({ host: LOCAL, port: dest.port, code: '', resume: kept!, name: 'old', items: [{ id: 'programs', label: 'Programs', root: path.join(tmp, 'p-prog') }], apps: null, probeBytes: 0, info: { machine: 'old-1' }, onPairing: (p) => (lost = p === null), onEvent: () => undefined }).done;
  must(second.copied === 1 && fs.existsSync(path.join(dst2, 'programs.json')), `the move without a code did not arrive: ${JSON.stringify(second)}`);
  must(!lost, 'a working pairing was dropped');
  must(dest.code === codeBefore && events.filter((e) => e.phase === 'code').length === codeEvents, 'a move without a code used up (or changed) the code');
  must(fs.existsSync(appsFile), 'a second move from the same computer (without an app list) took the first one\'s app list away');

  // A move from another computer with no app list: the first computer's list goes (it is not this one's).
  const other = await runSource({ host: LOCAL, port: dest.port, code: dest.code, name: 'other', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, info: { machine: 'other-2' }, onEvent: () => undefined }).done;
  must(other.skipped === 1, 'the other computer\'s move did not see the file already here');
  must(!fs.existsSync(appsFile), 'an app list from one computer was kept after a move from another');

  // The new computer forgets (Stop receiving, or MendKit closed there): the old computer is told to use a code.
  pairings.forget();
  let told = false;
  let err = '';
  await runSource({ host: LOCAL, port: dest.port, code: '', resume: kept!, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onPairing: (p) => (told = p === null), onEvent: () => undefined })
    .done.catch((e: Error) => (err = e.message));
  must(/no longer remembers/.test(err) && told, `a forgotten pairing: "${err}"`);
  dest.stop();
  console.log('stay paired: the next move needs no code and does not use up the code; a forgotten pairing asks for a code; the app list stays for the same computer OK');
}

/** A computer without the kept key gets nothing; a fake new computer is refused before anything is sent. */
async function impostors(tmp: string): Promise<void> {
  const src = path.join(tmp, 'i-old');
  const dst = path.join(tmp, 'i-new');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'secret.txt'), 'customer data');
  const pairings = new KeptPairings();
  const events: MigrateEvent[] = [];
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, pairings, onEvent: (e) => events.push(e), port: 0, beacon: false });
  let kept = null as KeptPairing | null;
  await runSource({ host: LOCAL, port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onPairing: (p) => (kept = p), onEvent: () => undefined }).done;
  fs.rmSync(dst, { recursive: true, force: true });

  // Right id, wrong key: the old computer cannot check the new computer's proof, so it stops; nothing moves.
  const wrong = { id: kept!.id, key: crypto.randomBytes(32) };
  let err = '';
  await runSource({ host: LOCAL, port: dest.port, code: '', resume: wrong, name: 'mallory', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined })
    .done.catch((e: Error) => (err = e.message));
  await sleep(100);
  must(/could not prove/.test(err), `a wrong key: "${err}"`);
  must(!fs.existsSync(path.join(dst, 'secret.txt')), 'a computer with the wrong key moved a file');
  // A sender that knows the id (it is not secret) but not the key, and answers with a made-up proof: refused, counted.
  const sock = net.connect(dest.port, LOCAL);
  sock.on('error', () => undefined);
  await new Promise((r) => sock.once('connect', r));
  const ch = new Channel(sock);
  await ch.writePlain({ magic: 'mendkit-migrate-2', resume: kept!.id, nonce: crypto.randomBytes(16).toString('base64') });
  const m2 = await ch.readPlain();
  must(typeof m2.tag === 'string' && !m2.refused, 'the new computer did not answer a resume');
  await ch.writePlain({ tag: crypto.randomBytes(32).toString('base64') });
  let sentMore = false;
  await ch.readPlain().then(() => (sentMore = true), () => undefined);
  await sleep(100);
  must(!sentMore, 'the new computer went on after a made-up proof');
  must(events.some((e) => e.phase === 'error' && /earlier pairing/.test(e.message)), 'the new computer did not say a resume was refused');

  // A fake new computer that answers with a made-up tag: the old computer sends nothing after its first message.
  const got: any[] = [];
  const fake = net.createServer((sock) => {
    const ch = new Channel(sock);
    void (async () => {
      try {
        got.push(await ch.readPlain());
        await ch.writePlain({ magic: 'mendkit-migrate-2', nonce: crypto.randomBytes(16).toString('base64'), tag: crypto.randomBytes(32).toString('base64') });
        got.push(await ch.readPlain());
      } catch {
        /* the old computer hung up */
      }
    })();
  });
  await new Promise<void>((r) => fake.listen(0, LOCAL, () => r()));
  err = '';
  await runSource({ host: LOCAL, port: (fake.address() as net.AddressInfo).port, code: '', resume: kept!, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined })
    .done.catch((e: Error) => (err = e.message));
  await sleep(100);
  fake.close();
  must(/could not prove/.test(err), `a fake new computer: "${err}"`);
  must(got.length === 1 && got[0].resume === kept!.id, `the old computer sent more than its first message to a fake new computer: ${JSON.stringify(got)}`);

  // Each resumed move has its own keys: different nonces give different secrets, and the roles differ.
  const k = crypto.randomBytes(32);
  const a = resumeSecrets(k, Buffer.alloc(16, 1), Buffer.alloc(16, 2));
  const b = resumeSecrets(k, Buffer.alloc(16, 1), Buffer.alloc(16, 3));
  must(!a.ikm.equals(b.ikm) && !a.tagNew.equals(b.tagNew) && !a.tagOld.equals(a.tagNew), 'resumed moves share keys, or the two sides\' proofs are the same');
  // The kept pairing is looked up by id only with a well-formed id.
  must(pairings.find('not hex') === null && pairings.find(kept!.id.toUpperCase()) === null, 'a malformed pairing id was accepted');
  dest.stop();
  console.log('stay paired: a wrong key gets nothing, a fake new computer is refused before anything is sent, each resumed move has its own keys OK');
}

/** A move run again: what arrived is skipped without reading it again, MendKit's own copies are replaced, shortcuts are not doubled. */
async function movedAgain(tmp: string): Promise<void> {
  const src = path.join(tmp, 'm-old');
  const own = path.join(tmp, 'm-data');
  const dst = path.join(tmp, 'm-new');
  const stage = path.join(own, 'programs-incoming', 'from-x', '0');
  const desk = path.join(tmp, 'm-desk');
  const deskOld = path.join(tmp, 'm-desk-old');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'm-prog'), { recursive: true });
  fs.mkdirSync(desk, { recursive: true });
  fs.mkdirSync(deskOld, { recursive: true });
  const t0 = Date.now() - 86400000;
  const put = (dir: string, n: string, text: string, t = t0) => {
    fs.writeFileSync(path.join(dir, n), text);
    fs.utimesSync(path.join(dir, n), new Date(t), new Date(t));
  };
  put(src, 'a.txt', 'aaaa');
  put(src, 'b.txt', 'bbbb');
  put(path.join(tmp, 'm-prog'), 'settings.ini', 'theme=dark');
  put(deskOld, 'Zoom.lnk', 'the old computer\'s shortcut');
  fs.writeFileSync(path.join(desk, 'Zoom.lnk'), 'the shortcut the installer made here');
  const recDir = path.join(tmp, 'm-moves');
  const record = new MoveRecord(recDir, 'old-1', 'old');
  const items = [
    { id: 'documents', label: 'Documents', root: src },
    { id: 'programs', label: 'Programs', root: path.join(tmp, 'm-prog') },
    { id: 'desktop', label: 'Desktop', root: deskOld },
  ];
  let summary: MigrateSummary | null = null;
  const dest = await startDestination({ name: 'new', roots: { documents: dst, programs: stage, desktop: desk }, ownFolder: own, movedBeforeFor: () => record, onArrived: (_p, f) => record.add(f), onEvent: (e) => e.phase === 'done' && (summary = e.summary), port: 0, beacon: false });
  const send = () => runSource({ host: LOCAL, port: dest.port, code: dest.code, name: 'old', items, apps: null, probeBytes: 0, info: { machine: 'old-1' }, onEvent: () => undefined }).done;
  const r1 = await send();
  must(r1.copied === 3, `first move: ${JSON.stringify(r1)}`);
  must(fs.readFileSync(path.join(desk, 'Zoom.lnk'), 'utf8') === 'the shortcut the installer made here' && !fs.readdirSync(desk).some((n) => /migrated/.test(n)), `a shortcut was doubled: ${fs.readdirSync(desk).join(', ')}`);
  await sleep(50);
  must(summary!.shortcutsHere?.length === 1, 'the shortcut already here was not reported');
  record.flush();

  // Changed on the old computer, same size and date: the record says it arrived, so it is skipped unread. (This
  // is what "skipped without reading" means; a real change also changes the date.) b.txt changes for real.
  put(src, 'a.txt', 'AAAA');
  put(src, 'b.txt', 'bbbb and more', t0 + 5000);
  put(path.join(tmp, 'm-prog'), 'settings.ini', 'theme=light, font=large', t0 + 5000);
  const r2 = await send();
  must(fs.readFileSync(path.join(dst, 'a.txt'), 'utf8') === 'aaaa', 'a file the record has was read and copied again');
  must(fs.readFileSync(path.join(dst, 'b (migrated).txt'), 'utf8') === 'bbbb and more', `a changed file of the customer's was not kept beside: ${fs.readdirSync(dst).join(', ')}`);
  must(fs.readFileSync(path.join(stage, 'settings.ini'), 'utf8') === 'theme=light, font=large', 'MendKit\'s own copy was not replaced by the newer one');
  must(!fs.readdirSync(stage).some((n) => /migrated/.test(n)), `MendKit's own staging got a "(migrated)" copy: ${fs.readdirSync(stage).join(', ')}`);
  must(r2.skipped >= 2, `second move: ${JSON.stringify(r2)}`);
  dest.stop();
  console.log('stay paired: a move run again skips what arrived, keeps a changed customer file beside, replaces MendKit\'s own copy, never doubles a shortcut OK');
}

/** 0.21.0 left "(migrated)" copies in MendKit's staging: the newest copy is used under the real name. */
function stagedCopies(tmp: string): void {
  const dir = path.join(tmp, 's');
  fs.mkdirSync(dir, { recursive: true });
  const put = (n: string, text: string, t: number) => {
    fs.writeFileSync(path.join(dir, n), text);
    fs.utimesSync(path.join(dir, n), new Date(t), new Date(t));
  };
  const t0 = Date.now() - 100000;
  put('config.ini', 'old', t0);
  put('config (migrated).ini', 'newer', t0 + 1000);
  put('config (migrated 2).ini', 'newest', t0 + 2000);
  put('lonely (migrated).txt', 'only copy', t0);
  put('other.dat', 'x', t0);
  const got = stagedFiles(dir, fs.readdirSync(dir));
  const by = new Map(got.map((g) => [g.name, fs.readFileSync(g.file, 'utf8')]));
  must(got.length === 3 && by.get('config.ini') === 'newest' && by.get('lonely (migrated).txt') === 'only copy' && by.get('other.dat') === 'x', `staged files: ${JSON.stringify([...by])}`);
  console.log('stay paired: "(migrated)" copies in MendKit\'s staging are folded into the real name, newest first OK');
}

function browsers(tmp: string): void {
  // Bookmarks: added, not doubled, new ids and guids, no checksum.
  const here = { checksum: 'abc', roots: { bookmark_bar: { children: [{ id: '5', guid: '00000000-0000-4000-8000-000000000005', name: 'Mail', type: 'url', url: 'https://mail.example' }], id: '1', name: 'Bookmarks bar', type: 'folder' }, other: { children: [], id: '2', name: 'Other bookmarks', type: 'folder' } }, version: 1 };
  const old = { roots: { bookmark_bar: { children: [{ id: '5', guid: '00000000-0000-4000-8000-000000000005', name: 'Mail', type: 'url', url: 'https://mail.example' }, { id: '6', name: 'Bank', type: 'url', url: 'https://bank.example' }, { id: '7', name: 'Work', type: 'folder', children: [{ id: '8', name: 'Wiki', type: 'url', url: 'https://wiki.example' }] }] }, other: { children: [{ id: '9', name: 'Recipes', type: 'url', url: 'https://food.example' }] } } };
  const m = mergeBookmarks(JSON.parse(JSON.stringify(here)), old);
  const bar = m.json.roots.bookmark_bar.children;
  const ids = new Set<string>();
  const guids = new Set<string>();
  const walk = (n: any) => {
    must(!ids.has(n.id), `bookmark id ${n.id} used twice`);
    ids.add(n.id);
    if (n.guid) {
      must(!guids.has(n.guid), `bookmark guid ${n.guid} used twice`);
      guids.add(n.guid);
    }
    (n.children ?? []).forEach(walk);
  };
  Object.values(m.json.roots).forEach(walk);
  must(m.added === 3 && m.json.checksum === undefined, `bookmarks merged: ${m.added}`);
  must(bar.length === 2 && bar[1].name === 'From the old computer' && bar[1].children.length === 2, `the bar got the old bookmarks the wrong way: ${JSON.stringify(bar)}`);
  must(m.json.roots.other.children.length === 1 && m.json.roots.other.children[0].name === 'Recipes', 'an empty top level here did not take the old one\'s bookmarks as they are');

  // Chromium profile: history with its journal kept apart, bookmarks merged, all put back.
  const prof = path.join(tmp, 'chrome', 'Default');
  const backups = path.join(tmp, 'chrome-backup');
  fs.mkdirSync(prof, { recursive: true });
  fs.writeFileSync(path.join(prof, 'History'), 'new computer history');
  fs.writeFileSync(path.join(prof, 'History-journal'), 'new computer journal');
  fs.writeFileSync(path.join(prof, 'History (migrated)'), 'old computer history');
  fs.writeFileSync(path.join(prof, 'Bookmarks'), JSON.stringify(here));
  fs.writeFileSync(path.join(prof, 'Bookmarks (migrated)'), JSON.stringify(old));
  fs.writeFileSync(path.join(prof, 'Login Data'), 'never touched');
  must(chromiumWaiting(prof).join() === 'Bookmarks,History', `waiting: ${chromiumWaiting(prof)}`);
  const r = placeChromium(prof, backups);
  must(fs.readFileSync(path.join(prof, 'History'), 'utf8') === 'old computer history' && !fs.existsSync(path.join(prof, 'History-journal')), 'history was not put in place, or the new computer\'s journal was left beside the old history');
  must(JSON.parse(fs.readFileSync(path.join(prof, 'Bookmarks'), 'utf8')).roots.bookmark_bar.children.length === 2 && r.bookmarksAdded === 3, 'bookmarks were not merged');
  must(!chromiumWaiting(prof).length && arrivedBeside(prof, 'History').length === 0, 'something is still waiting after placing');
  must(fs.readFileSync(path.join(prof, 'Login Data'), 'utf8') === 'never touched', 'a password store was touched');
  undoPlaced(r.placed, backups);
  must(fs.readFileSync(path.join(prof, 'History'), 'utf8') === 'new computer history' && fs.readFileSync(path.join(prof, 'History-journal'), 'utf8') === 'new computer journal', 'undo did not put the new computer\'s history back');
  must(JSON.parse(fs.readFileSync(path.join(prof, 'Bookmarks'), 'utf8')).roots.bookmark_bar.children.length === 1, 'undo did not put the bookmarks back');

  // Firefox: the old profile becomes the default for every install, and the undo puts the choice back.
  const ff = path.join(tmp, 'Firefox');
  fs.mkdirSync(path.join(ff, 'Profiles', 'newone.default-release'), { recursive: true });
  fs.mkdirSync(path.join(ff, 'Profiles', 'oldone.default-release'), { recursive: true });
  const newIni = '[Install308046B0AF4A39CB]\r\nDefault=Profiles/newone.default-release\r\nLocked=1\r\n\r\n[Profile1]\r\nName=default-release\r\nIsRelative=1\r\nPath=Profiles/newone.default-release\r\nDefault=1\r\n\r\n[Profile0]\r\nName=default-release (from old computer)\r\nIsRelative=1\r\nPath=Profiles/oldone.default-release\r\n\r\n[General]\r\nStartWithLastProfile=1\r\nVersion=2\r\n';
  fs.writeFileSync(path.join(ff, 'profiles.ini'), newIni);
  fs.writeFileSync(path.join(ff, 'installs.ini'), '[308046B0AF4A39CB]\r\nDefault=Profiles/newone.default-release\r\nLocked=1\r\n');
  fs.writeFileSync(path.join(ff, 'profiles (migrated).ini'), '[Install308046B0AF4A39CB]\nDefault=Profiles/oldone.default-release\nLocked=1\n\n[Profile0]\nName=default-release\nIsRelative=1\nPath=Profiles/oldone.default-release\n');
  must(firefoxWaiting(ff)?.profile === 'Profiles/oldone.default-release', 'the old Firefox profile is not offered');
  const f = placeFirefox(ff, path.join(tmp, 'ff-backup'))!;
  const ini = fs.readFileSync(path.join(ff, 'profiles.ini'), 'utf8');
  must(/\[Install308046B0AF4A39CB\]\r\nDefault=Profiles\/oldone\.default-release\r\n/.test(ini), `profiles.ini install default: ${ini}`);
  must(/Path=Profiles\/oldone\.default-release\r\nDefault=1/.test(ini) && !/Path=Profiles\/newone\.default-release\r\nDefault=1/.test(ini), `profiles.ini profile default: ${ini}`);
  must(/Default=Profiles\/oldone\.default-release/.test(fs.readFileSync(path.join(ff, 'installs.ini'), 'utf8')), 'installs.ini still opens the new profile');
  must(firefoxWaiting(ff) === null, 'Firefox is still offered after placing');
  must(fs.existsSync(path.join(ff, 'Profiles', 'newone.default-release')), 'the new computer\'s own Firefox profile was touched');
  undoPlaced(f.placed, path.join(tmp, 'ff-backup'));
  must(fs.readFileSync(path.join(ff, 'profiles.ini'), 'utf8') === newIni, 'undo did not put profiles.ini back');
  // A profile path that leaves the Firefox folder is never followed.
  fs.writeFileSync(path.join(ff, 'profiles (migrated).ini'), '[Profile0]\nIsRelative=1\nPath=../../Windows\nDefault=1\n');
  must(firefoxWaiting(ff) === null, 'a profile path outside the Firefox folder was offered');
  console.log('stay paired: bookmarks merged without doubles, history put in place with journals kept apart, Firefox opens the old profile, all put back by undo, password stores untouched OK');
}
