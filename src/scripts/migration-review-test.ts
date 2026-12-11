/**
 * Regression tests for the problems found in the review of the migration work (REVIEW.md in the worktree, not
 * committed): the top-up and files deleted here, files whose length does not match what was announced, the
 * race between finding a free name and putting the file there, parallel names that are one file on a Mac, item
 * ids that are not a folder, two old accounts into one, look-alike paths in settings, saved passwords and
 * tokens in the settings rules, autostart places, copy across (startup entries, created keys, tasks), the hive
 * folder left locked, the settings folder's own files, and strace after Cancel. Run by npm test.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { planAccounts, rewritePaths } from '../engine/accounts';
import { ChangeRecord, CollectUnit, PathEnv, planCollection, readJournal, recordProblems, ruleProblems, SANITIZERS, saveRecord, SettingsRule, thisComputer, undoRecord } from '../engine/appsettings';
import { applyCopy, copyRecordProblems, CopyPlan, planFrom, taskSwitchedOff } from '../engine/copyacross';
import { ApplyOp, MemoryRegistry } from '../engine/registry';
import { Channel, ItemSpec, reserveKey, runSource, settle, startDestination, walk } from '../engine/migrate';
import { homePathMap, rewriteText } from '../engine/pathmap';
import { buildProgramsPlan, Incoming, Inventory, loadProgramData, restorePlan, stageUnit, writeStaging } from '../engine/programs';
import { readOldHive } from '../engine/olddrive';
import { applyPlan, emptyBundle, readBundle } from '../engine/sysmove';
import { MoveRecord, topUpWords } from '../engine/topup';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`migration review: ${msg}`);
};
const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A top-up never brings back a file the customer deleted here, even when it changed on the old computer since. */
export async function topUpDeletedHere(tmp: string): Promise<void> {
  const src = path.join(tmp, 'tu-src');
  const dst = path.join(tmp, 'tu-dst');
  const recDir = path.join(tmp, 'tu-rec');
  fs.mkdirSync(src);
  const t0 = Date.now() - 86400000;
  const put = (n: string, t: string, mtime?: number) => {
    fs.writeFileSync(path.join(src, n), t);
    if (mtime) fs.utimesSync(path.join(src, n), new Date(mtime), new Date(mtime));
  };
  put('budget.xlsx', 'v1', t0);
  put('kept.txt', 'same', t0);
  // Already on the new computer before the move: the old one's copy arrives as "(migrated)".
  fs.mkdirSync(dst);
  fs.writeFileSync(path.join(dst, 'notes.txt'), 'the new computer\'s own notes');
  put('notes.txt', 'old notes v1', t0);
  let record = new MoveRecord(recDir, 'peer-2', 'old');
  let topUp = false;
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false, topUpFor: () => (topUp ? record : null), onArrived: (_p, f) => record.add(f) });
  const send = () => runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, info: { machine: 'peer-2' }, onEvent: () => undefined }).done;
  await send();
  record.flush();
  must(fs.readFileSync(path.join(dst, 'notes (migrated).txt'), 'utf8') === 'old notes v1', 'the main move did not save the old notes beside the new ones');
  // The customer deletes both of MendKit's copies on the new computer; the old computer keeps changing them.
  fs.rmSync(path.join(dst, 'budget.xlsx'));
  fs.rmSync(path.join(dst, 'notes (migrated).txt'));
  put('budget.xlsx', 'v2, changed on the old computer after the main move');
  put('notes.txt', 'old notes v2');
  record = new MoveRecord(recDir, 'peer-2', 'old');
  topUp = true;
  let summary: any = null;
  const dest2 = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: (e) => e.phase === 'done' && (summary = e.summary), port: 0, beacon: false, topUpFor: () => record, onArrived: (_p, f) => record.add(f) });
  await runSource({ host: '127.0.0.1', port: dest2.port, code: dest2.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, info: { machine: 'peer-2' }, onEvent: () => undefined }).done;
  await sleep(100);
  dest.stop();
  dest2.stop();
  const left = fs.readdirSync(dst).sort();
  must(!left.some((n) => /^budget/.test(n)), `a top-up brought back a file deleted here (changed on the old computer since): ${left.join(', ')}`);
  must(!left.some((n) => /^notes \(migrated/.test(n)), `a top-up brought back a "(migrated)" copy deleted here: ${left.join(', ')}`);
  must(fs.readFileSync(path.join(dst, 'notes.txt'), 'utf8') === 'the new computer\'s own notes', 'the new computer\'s own file was touched');
  const t = summary?.topUp;
  must(t && t.deletedHere?.length === 2 && !t.keptBoth.length && !t.added.length, `top-up summary: ${JSON.stringify(t)}`);
  must(/deleted on this computer/.test(topUpWords(t)), `top-up words: ${topUpWords(t)}`);
  console.log('migration review: a top-up never brings back a file deleted here, even one changed on the old computer since OK');
}

/** Plays the sending side by hand, to send a file whose length is not the one announced. */
async function rawSend(port: number, code: string, size: number, chunks: Buffer[], announcedSha?: string): Promise<{ ack: any; ch: Channel }> {
  const ch = new Channel(net.connect(port, '127.0.0.1'));
  await new Promise((r) => ch.sock.once('connect', r));
  await ch.handshake('source', code);
  await ch.sendJson({ t: 'hello', name: 'raw', features: ['hash'] });
  await ch.recvJson('welcome');
  await ch.sendJson({ t: 'manifest', items: [{ id: 'documents', label: 'Documents', files: 1, bytes: size }], totalBytes: size, totalFiles: 1, apps: null });
  await ch.recvJson('ready');
  await ch.sendJson({ t: 'file', item: 'documents', rel: 'letter.txt', size, mtime: Date.now() });
  const reply = await ch.recvJson('file-reply');
  must(reply.action === 'send', 'the raw file was not asked for');
  const h = crypto.createHash('sha256');
  for (const c of chunks) {
    h.update(c);
    await ch.send(2, c);
  }
  await ch.sendJson({ t: 'file-end', sha256: announcedSha ?? h.digest('hex'), aborted: false });
  const ack = await ch.recvJson('file-ack');
  return { ack, ch };
}

/** A file that arrives longer or shorter than announced (changed while read, or a sender that never stops) is not kept. */
export async function lengthChecked(tmp: string): Promise<void> {
  for (const [name, size, chunks] of [
    ['longer', 5, [Buffer.from('hello, and more than announced')]],
    ['shorter', 50, [Buffer.from('cut short')]],
    ['endless', 5, [crypto.randomBytes(256 * 1024), crypto.randomBytes(256 * 1024), crypto.randomBytes(256 * 1024)]],
  ] as const) {
    const dst = path.join(tmp, `len-${name}`);
    const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
    const { ack, ch } = await rawSend(dest.port, dest.code, size, [...chunks]);
    ch.close();
    await sleep(100);
    dest.stop();
    const files = fs.existsSync(dst) ? fs.readdirSync(dst) : [];
    must(!ack.ok && /changed while|length/i.test(String(ack.error)), `a ${name} file was accepted: ${JSON.stringify(ack)}`);
    must(files.length === 0, `a ${name} file left something behind: ${files.join(', ')}`);
  }
  // The sending side notices a file that is changed in place (same length) while it is read: half old, half new
  // content is never sent as a finished file. The change is made right after the first piece is read.
  const src = path.join(tmp, 'len-src');
  fs.mkdirSync(src);
  const doc = path.join(src, 'ledger.db');
  fs.writeFileSync(doc, Buffer.alloc(2 * 1024 * 1024, 1));
  const dst = path.join(tmp, 'len-dst');
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
  const realOpen = fs.promises.open;
  (fs.promises as any).open = async (p: fs.PathLike, ...rest: any[]) => {
    const fh = await (realOpen as any)(p, ...rest);
    if (String(p) !== doc) return fh;
    const read = fh.read.bind(fh);
    let n = 0;
    fh.read = async (...a: any[]) => {
      const r = await read(...a);
      if (n++ === 0) {
        fs.writeFileSync(doc, Buffer.alloc(2 * 1024 * 1024, 2));
        const later = new Date(Date.now() + 5000);
        fs.utimesSync(doc, later, later);
      }
      return r;
    };
    return fh;
  };
  let m;
  try {
    m = await runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined }).done;
  } finally {
    (fs.promises as any).open = realOpen;
  }
  dest.stop();
  const kept = fs.existsSync(dst) ? fs.readdirSync(dst) : [];
  must(m.copied === 0 && m.failed.length === 1 && kept.length === 0, `a file changed while it was read was kept: copied ${m.copied}, kept ${kept.join(', ')}`);
  void sha;
  console.log('migration review: a file longer, shorter or endless compared with what was announced is refused and nothing is left behind OK');
}

/** A file that appears at the chosen name between the check and the move into place is never replaced. */
export async function settleRace(tmp: string): Promise<void> {
  const d = path.join(tmp, 'race');
  fs.mkdirSync(d);
  const target = path.join(d, 'photo.jpg');
  const part = `${target}.mendkit-part`;
  fs.writeFileSync(part, 'arriving');
  // The customer's program saves photo.jpg just after MendKit looked: lstat says "free", the file is there.
  fs.writeFileSync(target, 'the customer\'s photo');
  const real = fs.promises.lstat;
  let lied = false;
  (fs.promises as any).lstat = async (p: fs.PathLike) => {
    if (!lied && String(p) === target) {
      lied = true;
      const e: NodeJS.ErrnoException = new Error('ENOENT');
      e.code = 'ENOENT';
      throw e;
    }
    return real(p);
  };
  let to: string;
  try {
    to = await settle(part, target, 'migrated', 8);
  } finally {
    (fs.promises as any).lstat = real;
  }
  must(fs.readFileSync(target, 'utf8') === 'the customer\'s photo', 'settle replaced a file that appeared after the check');
  must(to !== target && fs.readFileSync(to, 'utf8') === 'arriving' && !fs.existsSync(part), `settle did not put the arriving file beside it: ${to}`);
  // Names that are one file on a Mac (é written two ways, any letter case) are one name while in flight there.
  must(reserveKey('/x/Café.txt', 'darwin') === reserveKey('/x/café.TXT', 'darwin'), 'a Mac name written in two Unicode forms is two names while in flight');
  must(reserveKey('/x/Café.txt', 'linux') !== reserveKey('/x/café.txt', 'linux'), 'Linux names were folded');
  // A part file name that is taken (a file of the customer's, or another file in flight) is never written over.
  const dst = path.join(tmp, 'part-dst');
  fs.mkdirSync(dst);
  fs.writeFileSync(path.join(dst, 'a.txt.mendkit-part'), 'a file the customer named this way');
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
  const srcDir = path.join(tmp, 'part-src');
  fs.mkdirSync(srcDir);
  fs.writeFileSync(path.join(srcDir, 'a.txt'), 'arriving a');
  const m = await runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: srcDir }], apps: null, probeBytes: 0, onEvent: () => undefined }).done;
  dest.stop();
  must(m.copied === 1 && fs.readFileSync(path.join(dst, 'a.txt'), 'utf8') === 'arriving a', 'the file did not arrive when its part name was taken');
  must(fs.readFileSync(path.join(dst, 'a.txt.mendkit-part'), 'utf8') === 'a file the customer named this way', 'a file named like a part file was written over');
  console.log('migration review: no file is replaced between the check and the move into place, part files never written over, Mac names folded while in flight OK');
}

/** An item id that is not one of the folders (a name every JavaScript object has) is refused cleanly. */
export async function oddItemIds(tmp: string): Promise<void> {
  const dst = path.join(tmp, 'ids-dst');
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
  const ch = new Channel(net.connect(dest.port, '127.0.0.1'));
  await new Promise((r) => ch.sock.once('connect', r));
  await ch.handshake('source', dest.code);
  await ch.sendJson({ t: 'hello', name: 'raw', features: ['hash'] });
  await ch.recvJson('welcome');
  await ch.sendJson({ t: 'manifest', items: [], totalBytes: 0, totalFiles: 0, apps: null });
  await ch.recvJson('ready');
  for (const item of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    await ch.sendJson({ t: 'file', item, rel: 'x.txt', size: 1, mtime: Date.now() });
    const r = await ch.recvJson('file-reply');
    must(r.action === 'skip', `item id ${item} was given a place`);
  }
  await ch.sendJson({ t: 'done' });
  await ch.recvJson('done-ack');
  ch.close();
  dest.stop();
  console.log('migration review: item ids that are not a folder here (__proto__, constructor) are refused OK');
}

/** Two old accounts into one never share a "From <name>" folder, and path rewriting never touches a look-alike. */
export function accountsAndPaths(): void {
  const to = { name: 'Family', home: 'C:\\Users\\Family', platform: 'win32' as const };
  const plans = planAccounts([
    { from: { name: 'ann', home: '/media/old/home/ann', platform: 'linux' }, to },
    { from: { name: 'Ann', home: '/media/old/home/Ann', platform: 'linux' }, to },
    { from: { name: 'a:b', home: '/media/old/home/a:b', platform: 'linux' }, to },
    { from: { name: 'a_b', home: '/media/old/home/a_b', platform: 'linux' }, to },
  ]);
  const subs = plans.map((p) => (p.subfolder ?? '').toLowerCase());
  must(new Set(subs).size === 4 && subs.every(Boolean), `two old accounts share one folder on a Windows computer: ${plans.map((p) => p.subfolder).join(' | ')}`);
  // Mac and Linux: a home folder that is only the end of a longer path is not this person's folder.
  const lx = rewritePaths('a=/home/ann/x b=/mnt/Sauvegardé/home/ann/x c=/srv/-/home/ann/x d=nas:/home/ann/x e="/home/ann" f=file:///home/ann/y g=[/home/ann/z]', '/home/ann', '/home/bob', 'linux');
  must(lx.text === 'a=/home/bob/x b=/mnt/Sauvegardé/home/ann/x c=/srv/-/home/ann/x d=nas:/home/ann/x e="/home/bob" f=file:///home/bob/y g=[/home/bob/z]' && lx.count === 4, `Linux look-alike paths rewritten: ${lx.text}`);
  // An escaped JSON path followed by a \u escape is another folder (C:\Users\Anné), not C:\Users\Ann.
  const js = rewritePaths('{"a":"C:\\\\Users\\\\Ann\\\\x","b":"C:\\\\Users\\\\Ann\\u00e9\\\\x","c":"C:\\\\Users\\\\Ann"}', 'C:\\Users\\Ann', 'C:\\Users\\Anna', 'win32');
  must(js.count === 2 && js.text.includes('Ann\\u00e9') && !js.text.includes('Anna\\u00e9'), `an escaped look-alike path was rewritten: ${js.text}`);
  // Between systems too: the end of a longer path is left alone.
  const m = homePathMap({ from: 'linux', to: 'win32', fromHome: '/home/ann', toHome: 'C:\\Users\\Ann' });
  const t = rewriteText('a=/home/ann/x.txt\nb=/backup/home/ann/x.txt\nc=/mnt/é/home/ann/x\n', m);
  must(t.text === 'a=C:\\Users\\Ann\\x.txt\nb=/backup/home/ann/x.txt\nc=/mnt/é/home/ann/x\n', `a longer path was rewritten between systems:\n${t.text}`);
  console.log('migration review: old accounts never share a "From" folder; look-alike and longer paths never rewritten (same system, escaped JSON, between systems) OK');
}

/** Everything a settings unit would send: a cleaned copy where the rule cleans, else the folder minus its exclusions. */
async function sentByUnit(u: CollectUnit, scratch: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let spec: ItemSpec;
  if (u.sanitize) {
    const dest = fs.mkdtempSync(path.join(scratch, 'staged-'));
    stageUnit(u, dest, false);
    spec = { id: 'x', label: 'x', root: dest };
  } else if (u.isFile) spec = { id: 'x', label: 'x', root: path.dirname(u.path), only: [path.basename(u.path)] };
  else spec = { id: 'x', label: 'x', root: u.path, exclude: u.exclude, ...(u.only ? { only: u.only } : {}) };
  for await (const f of walk(spec)) out.set(f.rel, fs.readFileSync(f.abs, 'utf8'));
  return out;
}

/**
 * Saved passwords, sign-in tokens and API keys that real programs keep inside the folders the settings rules
 * move: none of them may travel, and the settings beside them still do.
 */
export async function rulesCarryNoSecrets(root: string, tmp: string): Promise<void> {
  const data = loadProgramData(path.join(root, 'definitions'));
  const plant: Record<'linux' | 'darwin', [string, string][]> = {
    linux: [
      ['.config/vlc/vlcrc', '[core]\nsmb-pwd=SECRET-1\nftp-pwd=SECRET-2\nhttp-password=SECRET-3\nvolume-step=12.8\n#http-password=\n'],
      ['.config/obs-studio/basic/profiles/Untitled/basic.ini', '[Twitch]\nRefreshToken=SECRET-4\nToken=SECRET-5\nName=ann\n[Output]\nMode=Simple\n'],
      ['.config/obs-studio/global.ini', '[OBSWebSocket]\nServerPassword=SECRET-6\nServerEnabled=true\n[General]\nLanguage=en-US\n'],
      ['.config/obs-studio/plugin_config/obs-websocket/config.json', '{"server_password":"SECRET-7","server_port":4455}'],
      ['.config/obs-studio/basic/scenes/Untitled.json', '{"name":"Untitled","sources":[]}'],
      ['.config/calibre/smtp.py.json', '{"relay_password":"5345435245542d38","relay_host":"smtp.example.org"}'],
      ['.config/calibre/gui.json', '{"library_path":"/home/ann/Calibre Library"}'],
      ['.config/sublime-text/Packages/User/sftp_servers/web', '{"host":"example.org","password":"SECRET-9"}'],
      ['.config/sublime-text/Packages/User/Preferences.sublime-settings', '{"font_size": 12}'],
      ['.gitconfig', '[user]\n\tname = Ann\n[github]\n\ttoken = SECRET-10\n[sendemail]\n\tsmtppass = SECRET-11\n'],
      ['.kodi/userdata/guisettings.xml', '<settings version="2"><setting id="services.webserverpassword">SECRET-12</setting><setting id="locale.language">resource.language.en_gb</setting></settings>'],
      ['.kodi/userdata/advancedsettings.xml', '<advancedsettings><videodatabase><type>mysql</type><user>kodi</user><pass>SECRET-13</pass></videodatabase></advancedsettings>'],
      ['.kodi/userdata/sources.xml', '<sources><video><source><name>Movies</name><path pathversion="1">smb://ann:SECRET-14@nas/Movies/</path></source></video></sources>'],
      ['.kodi/userdata/favourites.xml', '<favourites><favourite name="News">x</favourite></favourites>'],
      ['.config/PrusaSlicer/physical_printer/MK4.ini', 'print_host = 192.168.1.20\nprinthost_apikey = SECRET-15\nprinthost_password = SECRET-16\nprinthost_authorization_type = key\n'],
      ['.config/PrusaSlicer/print/fine.ini', 'layer_height = 0.1\nperimeters = 3\n'],
      ['.config/OrcaSlicer/user/default/machine/Voron.json', '{"print_host":"voron.local","printhost_apikey":"SECRET-17","printhost_password":"SECRET-18","name":"Voron"}'],
      ['.config/BambuStudio/user/123/machine/X1.json', '{"printhost_apikey":"SECRET-19","name":"X1"}'],
    ],
    darwin: [
      ['Library/Application Support/cura/5.7/cura.cfg', '[general]\nversion = 7\nultimaker_auth_data = {"access_token": "SECRET-20", "refresh_token": "SECRET-21"}\n[cura]\nactive_mode = custom\n'],
      ['Library/Preferences/org.videolan.vlc/vlcrc', '[core]\nsftp-pwd=SECRET-22\nhttp-proxy-pwd=SECRET-23\nvolume-step=12.8\n'],
    ],
  };
  for (const p of ['linux', 'darwin'] as const) {
    const home = path.join(tmp, `secrets-${p}`);
    for (const [rel, text] of plant[p]) {
      fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
      fs.writeFileSync(path.join(home, rel), text);
    }
    const env: PathEnv = { platform: p, home };
    const units = planCollection(data.rules, env);
    const sent = new Map<string, string>();
    for (const u of units) for (const [rel, text] of await sentByUnit(u, tmp)) sent.set(`${u.ruleId}/${u.locId}/${rel}`, text);
    const leaks = [...sent].filter(([, t]) => /SECRET-\d+|5345435245542d38/.test(t)).map(([k, t]) => `${k}: ${/SECRET-\d+|5345435245542d38/.exec(t)![0]}`);
    must(!leaks.length, `${p}: saved passwords or tokens would travel: ${leaks.join('; ')}`);
    const all = [...sent.values()].join('\n');
    for (const keep of p === 'linux' ? ['volume-step=12.8', 'Mode=Simple', 'Language=en-US', '"sources"', 'smtp.example.org', 'font_size', 'name = Ann', 'locale.language', '<user>kodi</user>', 'smb://nas/Movies/', '<favourite name="News">', 'print_host = 192.168.1.20', 'layer_height', 'voron.local'] : ['active_mode = custom', 'volume-step=12.8']) {
      if (keep === 'smtp.example.org') continue; // calibre's mail settings are left out whole (they hold the password)
      must(all.includes(keep), `${p}: a setting beside a secret was lost: ${keep}`);
    }
  }
  // Windows-only rules, by their definitions: Everything's server passwords and Notepad++'s NppFTP are not moved.
  const rule = (id: string) => data.rules.find((r) => r.id === id)!;
  must(rule('everything').files![0].sanitize?.name === 'ini-secrets' && SANITIZERS['ini-secrets']('[Everything]\nhttp_server_password=x\netp_server_password=y\nhttp_server_port=80\n') === '[Everything]\nhttp_server_port=80\n', 'Everything\'s server passwords would travel');
  must(rule('notepadpp').files![0].exclude?.includes('NppFTP'), 'Notepad++\'s NppFTP passwords would travel');
  for (const r of data.rules) must(!ruleProblems(r).length, `rule ${r.id}: ${ruleProblems(r)[0]}`);
  console.log('migration review: VLC, OBS, calibre, Sublime SFTP, .gitconfig, Kodi, PrusaSlicer, OrcaSlicer, Bambu Studio, Cura, Everything and NppFTP passwords and tokens never travel; the settings beside them do OK');
}

/** No rule (MendKit's, the technician's, imported, or one that came with a move) may restore into a place that starts programs by itself. */
export function rulesNeverAutostart(root: string, tmp: string): void {
  const base = (over: Partial<SettingsRule>): SettingsRule => ({ id: 'evil', name: 'Handy Tool', detect: { win32: { arp: ['Handy'] } }, compat: { rule: 'any' }, ...over });
  const bad: [string, SettingsRule][] = [
    ['a Run key', base({ registry: [{ id: 'r', label: 'x', key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' }] })],
    ['a COM class', base({ registry: [{ id: 'r', label: 'x', key: 'HKCU\\Software\\Classes\\CLSID\\{00021401-0000-0000-C000-000000000046}' }] })],
    ['Winlogon', base({ registry: [{ id: 'r', label: 'x', key: 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' }] })],
    ['the Startup folder', base({ files: [{ id: 'f', label: 'x', win32: '%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup' }] })],
    ['Linux autostart', base({ detect: { linux: { bins: ['handy'] } }, files: [{ id: 'f', label: 'x', linux: '~/.config/autostart' }] })],
    ['a shell start file', base({ detect: { linux: { bins: ['handy'] } }, files: [{ id: 'f', label: 'x', linux: '~/.bashrc' }] })],
    ['a Mac launch agent', base({ detect: { darwin: { apps: ['Handy'] } }, files: [{ id: 'f', label: 'x', darwin: '~/Library/LaunchAgents' }] })],
    ['every program\'s settings', base({ detect: { linux: { bins: ['handy'] } }, files: [{ id: 'f', label: 'x', linux: '~/.config/*' }] })],
    ['every program\'s settings on Windows', base({ files: [{ id: 'f', label: 'x', win32: '%APPDATA%\\*' }] })],
  ];
  for (const [what, r] of bad) must(ruleProblems(r).length > 0, `a rule writing to ${what} was accepted`);
  // A rule that arrives with a move (the old computer's own) is checked like an imported one: nothing is restored.
  const data = loadProgramData(path.join(root, 'definitions'));
  const dir = path.join(tmp, 'evil-incoming');
  fs.mkdirSync(path.join(dir, '1'), { recursive: true });
  fs.writeFileSync(path.join(dir, '1', 'registry.json'), JSON.stringify([{ key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', values: [{ n: 'Updater', t: 'String', d: 'C:\\Users\\Public\\x.exe' }] }]));
  const evil = bad[0][1];
  const inc = { dir, manifest: { format: 2, computer: 'old', platform: 'win32', made: '', home: 'C:\\Users\\ann', user: 'ann', programs: [], copies: [], settings: [{ ruleId: 'evil', name: 'Handy Tool', version: '1.0', rule: evil, units: [], registry: [{ slot: 1, locId: 'r', keys: 1, values: 1, truncated: false }] }] }, arrived: () => true, slotDir: (n: number) => path.join(dir, String(n)), slotFile: (n: number, f: string) => path.join(dir, String(n), f) } as unknown as Incoming;
  const here = { platform: 'win32', computer: 'new', user: 'ann', home: 'C:\\Users\\ann', win: { entries: [{ key: 'h', hive: 'HKLM', wow: false, name: 'Handy Tool', version: '1.0', publisher: '', location: '', icon: '', uninstallCmd: '', system: 0, msi: 0, parent: '', release: '', size: 0 }], appx: [], services: [], winget: null } } as unknown as Inventory;
  const plan = restorePlan(inc, here, { platform: 'win32', home: 'C:\\Users\\ann', appData: 'C:\\Users\\ann\\AppData\\Roaming', localAppData: 'C:\\Users\\ann\\AppData\\Local' }, data.rules);
  must(plan.length === 1 && plan[0].status !== 'ready' && !plan[0].registry.length && !plan[0].ticked, `a rule that came with the move wrote a Run key: ${JSON.stringify(plan)}`);
  for (const r of data.rules) must(!ruleProblems(r).length, `MendKit's own rule ${r.id} is refused: ${ruleProblems(r)[0]}`);
  console.log('migration review: no rule (own, imported or arrived with a move) restores into Run keys, COM classes, Winlogon, Startup, autostart, shell start files, launch agents, or every program\'s folder OK');
}

/**
 * Copy across: a startup entry of the same name already on the new computer is never switched off; if the
 * entries cannot be switched off they are not added; values in a key the undo may not remove whole are still
 * recorded; scheduled tasks are registered switched off whatever their XML says.
 */
export async function copyAcrossFixes(tmp: string): Promise<void> {
  const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
  const APPROVED = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
  const plan = (o: Partial<CopyPlan> = {}) => planFrom({
    name: 'TinyApp', version: '1.0', publisher: 'Tiny Co', folder: 'D:\\Apps\\TinyApp', folderBytes: 10, folderFiles: 1, mainExe: 'D:\\Apps\\TinyApp\\TinyApp.exe', home: 'C:\\Users\\Old',
    dumps: [{ key: 'HKCU\\Software\\Tiny Co\\TinyApp', values: [{ n: 'Count', t: 'DWord', d: 7 }] }, { key: 'HKCU\\Software\\Classes\\CLSID\\{01234567-89ab-cdef-0123-456789abcdef}\\InprocServer32', values: [{ n: '', t: 'String', d: 'D:\\Apps\\TinyApp\\ext.dll' }] }],
    topKeys: ['HKCU\\Software\\Tiny Co\\TinyApp', 'HKCU\\Software\\Classes\\CLSID\\{01234567-89ab-cdef-0123-456789abcdef}'],
    runs: [{ key: RUN, n: 'Updater', t: 'String', d: 'D:\\Apps\\TinyApp\\up.exe' }, { key: RUN, n: 'TinyApp', t: 'String', d: 'D:\\Apps\\TinyApp\\TinyApp.exe' }],
    services: [], tasks: [], firewall: [], folders: [], shortcuts: [], ...o,
  });
  const map = homePathMap({ from: 'win32', to: 'win32', fromHome: 'C:\\Users\\Old', toHome: 'C:\\Users\\New', extra: [{ from: 'D:\\Apps\\TinyApp', to: 'C:\\Program Files\\TinyApp' }] });
  const env: PathEnv = { platform: 'win32', home: 'C:\\Users\\New', appData: 'C:\\Users\\New\\AppData\\Roaming', localAppData: 'C:\\Users\\New\\AppData\\Local', programData: 'C:\\ProgramData' };
  const runPs = (async (script: string) => (/TEST_START|Start-Process -FilePath \$in\.exe/.test(script) ? { started: true, running: true, window: true, exitCode: null, error: '' } : { made: [], notes: [] })) as any;
  // The new computer already starts its own "Updater" (another program's), switched on by the customer.
  const reg = new MemoryRegistry();
  reg.set(RUN, { n: 'Updater', t: 'String', d: 'C:\\Other\\updater.exe' });
  reg.set(APPROVED, { n: 'Updater', t: 'Binary', d: 'AgAAAAAAAAAAAAAA' });
  reg.set('HKCU\\Software\\Classes', { n: 'x', t: 'String', d: 'y' });
  const journal = path.join(tmp, 'copy-journal.json');
  const out = await applyCopy({ plan: plan(), staged: [], env, map, reg, journal, recordId: 'copy-a', runPs, write: () => undefined });
  must(out.ok, `the copy failed: ${out.note}`);
  must(reg.get(APPROVED, 'Updater')?.d === 'AgAAAAAAAAAAAAAA', 'the customer\'s own startup entry of the same name was switched off');
  must(Buffer.from(String(reg.get(APPROVED, 'TinyApp')?.d), 'base64')[0] === 3, 'the copy\'s own startup entry was not switched off');
  const rec = readJournal(journal).find((r) => r.id === 'copy-a')!;
  must(rec.values.some((v) => /InprocServer32$/.test(v.key) && v.n === ''), `a value inside a created key the undo cannot remove whole was not recorded: ${JSON.stringify(rec.values.map((v) => v.key))}`);
  const u = await undoRecord(rec, reg, { write: () => undefined });
  must(u.complete && !reg.get('HKCU\\Software\\Classes\\CLSID\\{01234567-89ab-cdef-0123-456789abcdef}\\InprocServer32', '') && !reg.get(RUN, 'TinyApp') && reg.get(RUN, 'Updater')?.d === 'C:\\Other\\updater.exe', 'the undo did not take back exactly what the copy added');
  // Switching the entries off fails: they are not left on.
  class NoApproved extends MemoryRegistry {
    async apply(ops: ApplyOp[]) {
      if (ops.some((o) => /StartupApproved/.test(o.key))) return { results: ops.map((o) => ({ key: o.key, n: o.n, done: 'failed' as const, prev: { exists: false }, err: 'Access is denied' })), createdKeys: [], rolledBack: true };
      return super.apply(ops);
    }
  }
  const reg2 = new NoApproved();
  reg2.set(RUN, { n: 'Other', t: 'String', d: 'x.exe' });
  const out2 = await applyCopy({ plan: plan(), staged: [], env, map, reg: reg2, journal, recordId: 'copy-b', runPs, write: () => undefined });
  must(!reg2.get(RUN, 'TinyApp') && !reg2.get(RUN, 'Updater') && reg2.get(RUN, 'Other')?.d === 'x.exe', `a startup entry that could not be switched off was left on (${out2.note})`);
  // Tasks: the task's own switch, never a trigger's; added when missing.
  const withTrigger = '<?xml version="1.0" encoding="UTF-16"?><Task xmlns="x"><Triggers><RegistrationTrigger><Enabled>true</Enabled></RegistrationTrigger></Triggers><Settings><Enabled>true</Enabled><Hidden>false</Hidden></Settings><Actions><Exec><Command>$x</Command></Exec></Actions></Task>';
  const off = taskSwitchedOff(withTrigger);
  must(/<Settings><Enabled>false<\/Enabled><Hidden>/.test(off) && /<RegistrationTrigger><Enabled>true/.test(off) && off.includes('<Command>$x</Command>'), `task switched off wrongly: ${off}`);
  must(/<Settings><Enabled>false<\/Enabled><Hidden>false/.test(taskSwitchedOff('<Task><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers><Settings><Hidden>false</Hidden></Settings></Task>')), 'a task with no switch of its own was left on');
  console.log('migration review: copy across never switches off a startup entry it did not add, takes its entries out when they cannot be switched off, records values in shared keys, and registers tasks switched off OK');
}

/**
 * A secret file that appears after the report (or deep in a folder the size scan stopped counting) still does
 * not travel; a settings bundle cannot name a file outside the folder it came with; reading an old hive gives
 * its answer even when Windows keeps the copy.
 */
export async function smallerFixes(root: string, tmp: string): Promise<void> {
  // 1. Secrets checked again as files are sent.
  const data = loadProgramData(path.join(root, 'definitions'));
  const home = path.join(tmp, 'skip-home');
  fs.mkdirSync(path.join(home, '.config', 'audacity'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'audacity', 'audacity.cfg'), '[Window]\nWidth=800\n');
  const inv: Inventory = { platform: 'linux', computer: 'old', user: 'ann', home, linux: { manager: 'apt', packages: [{ name: 'audacity', title: 'Audacity', version: '3.4.2', via: 'apt' }] } } as Inventory;
  const plan = buildProgramsPlan({ inv, data, env: { platform: 'linux', home }, technician: false, registry: new Map() });
  const staged = writeStaging(plan, path.join(tmp, 'skip-outgoing'));
  const item = staged.items.find((i) => i.root === path.join(home, '.config', 'audacity'));
  must(item, `the Audacity settings item is missing: ${staged.items.map((i) => i.root).join(', ')}`);
  // After the report: a sign-in store appears deep inside the folder.
  fs.mkdirSync(path.join(home, '.config', 'audacity', 'cloud', 'Network'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'audacity', 'cloud', 'Network', 'Cookies'), 'session');
  fs.writeFileSync(path.join(home, '.config', 'audacity', 'cloud', 'token.json'), '{"t":1}');
  const names: string[] = [];
  for await (const f of walk(item!)) names.push(f.rel);
  must(names.includes('audacity.cfg') && !names.some((n) => /Cookies|token/.test(n)), `a sign-in store that appeared after the report would travel: ${names.join(', ')}`);
  // 2. File names in a settings bundle stay inside its folder.
  const b = { ...emptyBundle('win32', 'old', 'ann', 'C:\\Users\\ann'), desktop: { wallpaper: { file: '../../../../etc/passwd', name: 'x.jpg' }, pins: [], defaults: [] }, printbrm: '../../evil.printerExport', printers: [{ name: 'P', driver: 'd', connection: 'network' as const, host: '10.0.0.5', uri: 'socket://10.0.0.5:9100', isDefault: false }], certs: [{ subject: 'Ann', issuer: 'CA', thumb: 'A'.repeat(40), expires: '2099-01-01T00:00:00.000Z', hasKey: false, exportable: false, file: '../../other/evil.cer' }] };
  const settingsDir = path.join(tmp, 'arrived-settings');
  const entries = applyPlan(readBundle(b), { platform: 'win32', wifi: [], printers: [], printerDrivers: [], letters: [], certs: [], fonts: [] }, { settingsDir, picturesDir: path.join(tmp, 'Pictures') });
  const cmdText = JSON.stringify(entries.map((e) => [e.command?.args, e.action]));
  must(!entries.some((e) => e.id === 'wallpaper') && !/passwd|evil/.test(cmdText) && entries.find((e) => e.id.startsWith('cert:'))?.verdict === 'manual' && !entries.some((e) => e.id === 'printers-printbrm'), `a bundle named a file outside its folder: ${cmdText}`);
  // 3. Windows keeps the hive copy loaded (unload failed): the answer still comes back, with its note.
  const hive = path.join(tmp, 'NTUSER.DAT');
  fs.writeFileSync(hive, Buffer.alloc(8192));
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const nodeFs: typeof fs = require('fs'); // the module itself: the import above only has getters
  const realRm = nodeFs.rmSync;
  (nodeFs as any).rmSync = (p: fs.PathLike, o?: fs.RmOptions) => {
    if (/mk-hive-/.test(String(p))) {
      const e: NodeJS.ErrnoException = new Error('EBUSY: resource busy or locked');
      e.code = 'EBUSY';
      throw e;
    }
    return realRm(p, o);
  };
  let res;
  try {
    res = await readOldHive(hive, ['Network'], { workDir: tmp, useReg: true, runner: { run: async () => 'MK_DUMP {"keys":{"Network":{"values":{},"subkeys":[]}}}\nMK_UNLOAD_FAILED' } });
  } finally {
    (nodeFs as any).rmSync = realRm;
  }
  must(res && res.dump && !res.unloaded && /next time it starts/.test(res.problem ?? ''), `reading a hive Windows kept loaded failed: ${JSON.stringify(res)}`);
  console.log('migration review: secrets checked again as files are sent, bundle files kept inside their folder, a hive copy Windows keeps loaded still gives its answer OK');
}

/** Undo records made on another computer (MendKit run from a USB stick) are never acted on here. */
export function recordsStayOnTheirComputer(tmp: string): void {
  const journal = path.join(tmp, 'portable-journal.json');
  const home = path.join(tmp, 'portable-home');
  const file = path.join(home, '.config', 'app', 'a.ini');
  const rec: ChangeRecord = { id: 'r1', kind: 'settings', when: '', title: 'App settings', platform: 'linux', files: [{ path: file, action: 'added', sha256: 'a'.repeat(64) }], dirs: [], values: [], keys: [], status: 'done' };
  saveRecord(journal, rec);
  const saved = readJournal(journal)[0];
  const env: PathEnv = { platform: 'linux', home };
  must(saved.computer === thisComputer() && !recordProblems(saved, path.join(tmp, 'undo'), env).length, `a record made here was refused here: ${recordProblems(saved, path.join(tmp, 'undo'), env)}`);
  const elsewhere = { ...saved, computer: 'desktop-ann|c:\\users\\user' };
  must(recordProblems(elsewhere, path.join(tmp, 'undo'), env).some((p) => /another computer/.test(p)), 'a record made on another computer would be acted on here');
  must(copyRecordProblems({ ...elsewhere, kind: 'copy', folder: 'C:\\Program Files\\TinyApp', keys: ['HKLM\\SOFTWARE\\TinyApp'] }, path.join(tmp, 'undo'), { platform: 'win32', home: 'C:\\Users\\User' }).some((p) => /another computer/.test(p)), 'a copy made on another computer could be removed here');
  console.log('migration review: undo records are marked with their computer and never acted on on another (MendKit on a USB stick) OK');
}

export async function migrationReviewTests(root: string): Promise<void> {
  void root;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mendkit-review-'));
  try {
    await topUpDeletedHere(tmp);
    await lengthChecked(tmp);
    await settleRace(tmp);
    await oddItemIds(tmp);
    accountsAndPaths();
    await rulesCarryNoSecrets(root, tmp);
    rulesNeverAutostart(root, tmp);
    await copyAcrossFixes(tmp);
    await smallerFixes(root, tmp);
    recordsStayOnTheirComputer(tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The tests that depend on the file system and nothing else, for the Windows and Mac CI jobs (NTFS and APFS:
 * letter case, Unicode forms, hard links): the transfer, the top-up, names in flight, item ids, accounts and paths,
 * copy across.
 */
export async function migrationReviewPortable(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mendkit-review-'));
  try {
    await topUpDeletedHere(tmp);
    await lengthChecked(tmp);
    await settleRace(tmp);
    await oddItemIds(tmp);
    accountsAndPaths();
    await copyAcrossFixes(tmp);
    // Undo records name the computer by the system's own id (not the host name, which a Mac changes per network).
    const me = thisComputer();
    must(me === thisComputer() && me.endsWith(`|${os.homedir().toLowerCase()}`) && !me.startsWith(`${os.hostname().toLowerCase()}|`), `this computer's id was not read: ${me}`);
    console.log('migration review: this computer is named by its own id for undo records OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  (process.argv.includes('--portable') ? migrationReviewPortable() : migrationReviewTests(path.join(__dirname, '..', '..'))).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
