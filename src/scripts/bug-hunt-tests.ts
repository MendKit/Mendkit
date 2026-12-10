import { spawn } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { loadCatalog } from '../engine/catalog';
import { Engine } from '../engine/runner';
import { Catalog, CommandDef } from '../engine/types';
import { readBackup, runBackup, runRestore } from '../engine/backup';
import { runSource, startDestination } from '../engine/migrate';

/**
 * Regression tests for defects found by reading the code: each one failed before its fix.
 * Run as part of the smoke test, on every system.
 */

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/* eslint-disable @typescript-eslint/no-var-requires */

/** Cancel and time limits must reach steps that run in the root shell (macOS and Linux). */
async function testRootShellStops(tmp: string): Promise<void> {
  if (process.platform === 'win32') return;
  const cmd = (id: string, script: string, extra: Partial<CommandDef> = {}): CommandDef => ({ id, name: id, description: '', exec: 'sh', args: ['-c', script], admin: true, ...extra });
  const commands = new Map<string, CommandDef>([
    ['slow', cmd('slow', 'echo started; sleep 60; echo finished')],
    // Like the deleted-file search: a background worker, a wait loop and a tidy-up on TERM.
    ['worker', cmd('worker', `sleep 60 & p=$!; stop() { kill $p 2>/dev/null; echo tidied > '${path.join(tmp, 'tidied')}'; exit 130; }; trap stop TERM; while kill -0 $p 2>/dev/null; do sleep 1 & wait $!; done`)],
    ['limit', cmd('limit', 'sleep 60', { timeoutMinutes: 0.02 })],
    ['after', cmd('after', 'echo after')],
  ]);
  const catalog: Catalog = { platform: 'linux', manager: null, commands, tools: [], recipes: [] };
  const shell = () => spawn('sh', ['-s'], { stdio: 'pipe' });

  for (const id of ['slow', 'worker']) {
    const engine = new Engine(catalog, tmp, shell);
    const t0 = Date.now();
    setTimeout(() => engine.cancel(), 1500);
    const sum = await engine.runCommand(id, { elevated: false });
    const took = Date.now() - t0;
    assert(sum.steps[0].status === 'cancelled' && took < 20000, `Cancel did not stop the admin step "${id}": ${sum.steps[0].status} after ${Math.round(took / 1000)} s`);
  }
  assert(fs.existsSync(path.join(tmp, 'tidied')), 'a cancelled admin step was not given the chance to tidy up');

  const engine = new Engine(catalog, tmp, shell);
  const t0 = Date.now();
  const sum = await engine.runCommands('x', 'x', ['limit', 'after'], { elevated: false });
  assert(sum.steps[0].status === 'failed' && /longer than/.test(sum.steps[0].note ?? '') && Date.now() - t0 < 25000, `time limit ignored for an admin step: ${sum.steps[0].status} after ${Math.round((Date.now() - t0) / 1000)} s`);
  // The same root shell carries on with the next step afterwards.
  assert(sum.steps[1].status === 'ok', `the step after a stopped one did not run: ${sum.steps[1].status}`);
  // With a real root shell where this account may use sudo without a password (the CI machines): the step
  // belongs to root, so a signal from this account cannot reach it, which is exactly the case in the app.
  const { spawnSync } = require('child_process');
  if (typeof process.getuid === 'function' && process.getuid() !== 0 && spawnSync('sudo', ['-n', 'true']).status === 0) {
    const root = new Engine(catalog, tmp, () => spawn('sudo', ['-n', '/bin/sh', '-s'], { stdio: 'pipe' }));
    const t1 = Date.now();
    setTimeout(() => root.cancel(), 1500);
    const r = await root.runCommand('slow', { elevated: false });
    assert(r.steps[0].status === 'cancelled' && Date.now() - t1 < 20000, `Cancel did not stop a step owned by root: ${r.steps[0].status} after ${Math.round((Date.now() - t1) / 1000)} s`);
    // The program the step had started is stopped a moment after the step itself.
    let left = '';
    for (let i = 0; i < 10; i++) {
      left = spawnSync('pgrep', ['-u', '0', '-f', '^sleep 60$'], { encoding: 'utf8' }).stdout.trim();
      if (!left) break;
      await sleep(1000);
    }
    assert(!left, `the cancelled step's program is still running as root (pid ${left})`);
    console.log('root shell: a step owned by root is stopped by Cancel OK');
  }
  // Without pgrep (minimal Linux systems have no procps), Cancel still stops the programs a step started, and the
  // ones those started in turn.
  if (process.platform === 'linux') {
    const bin = fs.mkdtempSync(path.join(tmp, 'nopgrep-'));
    for (const t of ['sh', 'sleep', 'cat']) fs.symlinkSync(spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim(), path.join(bin, t));
    // The watcher's own search, on its own first: a program with two children, one of which has a child.
    {
      const { CHILD_TREE_SH } = require('../engine/runner');
      const parent = spawn('sh', ['-c', 'sleep 30 & sh -c "sleep 31 & wait" & wait'], { stdio: 'ignore', env: { PATH: bin } });
      await sleep(700);
      const found = spawnSync('sh', ['-c', `${CHILD_TREE_SH}; __mk_tree ${parent.pid}`], { encoding: 'utf8', env: { PATH: bin } });
      const list = found.stdout.split(/\s+/).filter(Boolean);
      const ps = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n)).map((n) => {
        try {
          return fs.readFileSync(`/proc/${n}/stat`, 'utf8').trim();
        } catch {
          return '';
        }
      }).filter((l) => /\((sh|sleep|dash|bash)\)/.test(l));
      for (const p of list) try { process.kill(Number(p), 'SIGKILL'); } catch { /* gone */ }
      parent.kill('SIGKILL');
      assert(list.length === 3, `without pgrep, the programs started by pid ${parent.pid} were not all found: ${JSON.stringify(found.stdout)} ${found.stderr} / processes: ${ps.join(' | ')}`);
    }
    const pids = path.join(tmp, 'tree.pids');
    const tree = new Map<string, CommandDef>([['tree', cmd('tree', `sleep 61 & echo $! >> '${pids}'; sh -c "sleep 62 & echo \\$! >> '${pids}'; wait" & wait`)]]);
    // The root shell's watcher writes what it does to a file, shown if the test fails.
    const traceFile = path.join(tmp, 'watch.trace');
    const traced = () => {
      const c = spawn('sh', ['-s'], { stdio: 'pipe', env: { PATH: bin } });
      const write = c.stdin.write.bind(c.stdin) as (t: string) => boolean;
      (c.stdin as any).write = (t: string) => write(String(t).replace('( __mk_proc', '( set -x; __mk_proc').replace(') </dev/null >/dev/null 2>&1 &', `) </dev/null >>'${traceFile}' 2>&1 &`));
      return c;
    };
    const eng = new Engine({ platform: 'linux', manager: null, commands: tree, tools: [], recipes: [] }, tmp, traced);
    setTimeout(() => eng.cancel(), 1500);
    const r = await eng.runCommand('tree', { elevated: false });
    const started = fs.readFileSync(pids, 'utf8').split(/\s+/).filter(Boolean).map(Number);
    let alive: number[] = [];
    // A stopped program whose parent has gone can stay a zombie for ever in a container whose first process does
    // not collect them (GitHub's run "tail -f /dev/null"): it has ended, so it counts as stopped.
    const running = (p: number) => {
      try {
        return !/^Z/.test(fs.readFileSync(`/proc/${p}/stat`, 'utf8').replace(/^.*\) /s, ''));
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 15; i++) {
      alive = started.filter(running);
      if (!alive.length) break;
      await sleep(1000);
    }
    for (const p of alive) process.kill(p, 'SIGKILL');
    const lines = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8').split('\n') : ['no trace'];
    // Leave out the /proc lines that did not match, so what was found and what was stopped stays readable.
    const m = (l: string) => /^\+ \[ (\S+) = (\S+) \]$/.exec(l);
    const trace = lines.filter((l) => !/^\+ (cat |l=|r=|set -- )/.test(l) && !(m(l) && m(l)![1] !== m(l)![2])).join(' / ').slice(-2500);
    if (process.env.MK_FORCE_TRACE) console.log(trace);
    assert(r.steps[0].status === 'cancelled' && started.length === 2 && !alive.length, `without pgrep, Cancel left the step's programs running: ${alive.join(', ')} of ${started.join(', ')} (${r.steps[0].status}). Watcher: ${trace}`);
    console.log('root shell: without pgrep, Cancel stops the programs a step started and theirs OK');
  }
  console.log('root shell: Cancel and time limits stop admin steps, and the run carries on OK');
}

/** Cancel reaches built-in steps: a step that waits or loops is told, stops, and the run says what it left. */
async function testActionCancel(tmp: string): Promise<void> {
  const engine = new Engine({ platform: 'linux', manager: null, commands: new Map(), tools: [], recipes: [] }, tmp);
  let ranAfter = false;
  const waiting = {
    id: 'wait', name: 'Wait for something', admin: false, ok: 'Done.', problem: 'Not done.',
    action: async (_write: (t: string) => void, signal?: AbortSignal) => {
      for (let i = 0; i < 100; i++) {
        if (signal?.aborted) return { ok: false, note: 'The uninstaller was left running; scan again afterwards.' };
        await sleep(100);
      }
      return { ok: true };
    },
  };
  const after = { id: 'after', name: 'After', admin: false, ok: '', problem: '', action: async () => ((ranAfter = true), { ok: true }) };
  const t0 = Date.now();
  setTimeout(() => engine.cancel(), 800);
  const sum = await engine.runActions('x', 'x', 'recipe', [waiting, after], { elevated: false });
  const took = Date.now() - t0;
  assert(took < 5000 && sum.steps[0].status === 'cancelled' && sum.outcome === 'cancelled' && !ranAfter, `Cancel did not reach a built-in step: ${sum.steps[0]?.status} after ${took} ms, later step ran: ${ranAfter}`);
  // What the step left behind is told to the technician, not just "cancelled".
  assert(/left running/.test(sum.steps[0].friendly.message) && sum.steps[0].friendly.level === 'attention', `a cancelled step did not say what it left: ${sum.steps[0].friendly.message}`);
  // The Free up space step stops between items when cancelled.
  const { winSpaceCategories } = require('../engine/wintools');
  const temp = fs.mkdtempSync(path.join(tmp, 'cancel-temp-'));
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(temp, `f${i}.tmp`), 'x');
  backdate(temp, 2);
  const ctl = new AbortController();
  ctl.abort();
  const r = await winSpaceCategories({ local: path.join(tmp, 'none'), temp }).find((c: { id: string }) => c.id === 'user-temp').step.action(() => undefined, ctl.signal);
  assert(!r.ok && fs.readdirSync(temp).length === 5, `a cancelled clean-up carried on: ${JSON.stringify(r)}, ${fs.readdirSync(temp).length} left`);
  console.log('built-in steps: Cancel reaches them, they stop and say what they left OK');
}

/** A log folder that cannot be written (full drive) must not crash the run. */
async function testLogFailure(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-nolog-'));
  const commands = new Map<string, CommandDef>([['e', { id: 'e', name: 'e', description: '', exec: process.execPath, args: ['-e', 'console.log("hello")'], admin: false }]]);
  const engine = new Engine({ platform: 'linux', manager: null, commands, tools: [], recipes: [] }, dir);
  fs.rmSync(dir, { recursive: true, force: true }); // the log file can no longer be created
  const sum = await engine.runCommand('e', { elevated: true });
  assert(sum.steps[0].status === 'ok', `a run with no writable log folder: ${sum.steps[0].status}`);
  console.log('engine: a job still runs when its log cannot be written OK');
}

/** Backups: earlier files stay restorable; restore never replaces a different file. */
async function testBackupKeeps(tmp: string): Promise<void> {
  const root = fs.mkdtempSync(path.join(tmp, 'bk-'));
  const docs = path.join(root, 'src', 'Documents');
  const pics = path.join(root, 'src', 'Pictures');
  fs.mkdirSync(docs, { recursive: true });
  fs.mkdirSync(pics, { recursive: true });
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(docs, `d${i}.txt`), `document ${i} `.repeat(200));
  fs.writeFileSync(path.join(pics, 'p1.jpg'), 'picture one');
  fs.writeFileSync(path.join(pics, 'p2.jpg'), 'picture two!');
  const dir = path.join(root, 'backup');
  const items = [
    { id: 'documents', label: 'Documents', root: docs },
    { id: 'pictures', label: 'Pictures', root: pics },
  ];
  const lines = () => fs.readFileSync(path.join(dir, 'index.jsonl'), 'utf8').split('\n').filter(Boolean).length;
  const first = await runBackup({ dir, computer: 'pc', items, apps: null, onEvent: () => undefined }).done;
  assert(first.copied === 42 && lines() === 42, `first backup: ${first.copied} copied, ${lines()} listed`);

  // 1. A later backup of one folder only must not make the other folder impossible to restore.
  fs.writeFileSync(path.join(docs, 'new.txt'), 'new');
  await runBackup({ dir, computer: 'pc', items: [items[0]], apps: null, onEvent: () => undefined }).done;
  assert(lines() === 43, `backing up Documents alone dropped Pictures from the backup's list: ${lines()} files listed, expected 43`);
  assert(readBackup(dir).items.some((i) => i.id === 'pictures' && i.files === 2), 'Pictures is no longer offered for restore');

  // 2. A backup stopped early must not forget what earlier backups saved.
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(docs, `d${i}.txt`), `changed ${i} `.repeat(300));
  const h = runBackup({ dir, computer: 'pc', items, apps: null, onEvent: (e) => e.phase === 'manifest' && h.cancel() }); // stopped as the copying starts
  const stopped = await h.done;
  assert(stopped.cancelled && stopped.copied < 40, `the backup was not stopped early (${stopped.copied} copied)`);
  assert(lines() === 43, `a backup stopped early left only ${lines()} of 43 files restorable`);

  // 3. A file deleted from the computer leaves the list after a complete run.
  fs.rmSync(path.join(docs, 'new.txt'));
  await runBackup({ dir, computer: 'pc', items, apps: null, onEvent: () => undefined }).done;
  assert(lines() === 42, `after a full run the list holds ${lines()} files, expected 42`);

  // A folder that cannot be opened this time (offline network folder) keeps what was saved from it before.
  await runBackup({ dir, computer: 'pc', items: [items[0], { ...items[1], root: path.join(root, 'offline-share') }], apps: null, onEvent: () => undefined }).done;
  assert(lines() === 42 && readBackup(dir).items.some((i) => i.id === 'pictures'), `a folder that was offline lost its saved files from the list: ${lines()} listed`);

  // A subfolder that cannot be read this time (permissions, a cloud folder that is offline) keeps its saved files
  // listed after a complete run: they are not gone from the computer, only out of reach.
  fs.mkdirSync(path.join(docs, 'Taxes'));
  fs.writeFileSync(path.join(docs, 'Taxes', '2025.pdf'), 'tax return');
  await runBackup({ dir, computer: 'pc', items, apps: null, onEvent: () => undefined }).done;
  assert(lines() === 43, `the Taxes folder was not saved: ${lines()} listed`);
  const realReaddir = fs.promises.readdir;
  const locked = path.join(docs, 'Taxes');
  (fs.promises as any).readdir = (p: fs.PathLike, ...rest: any[]) => (path.resolve(String(p)) === locked ? Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' })) : (realReaddir as any)(p, ...rest));
  try {
    await runBackup({ dir, computer: 'pc', items, apps: null, onEvent: () => undefined }).done;
  } finally {
    (fs.promises as any).readdir = realReaddir;
  }
  assert(lines() === 43, `a subfolder that could not be read lost its saved files from the backup's list: ${lines()} listed, expected 43`);
  fs.rmSync(path.join(docs, 'Taxes'), { recursive: true });
  await runBackup({ dir, computer: 'pc', items, apps: null, onEvent: () => undefined }).done;
  assert(lines() === 42, `a deleted subfolder stayed listed: ${lines()} listed, expected 42`);

  // 4. Restore: every file comes back, and a file the person changed after an earlier restore is kept.
  const out = path.join(root, 'restore');
  fs.mkdirSync(path.join(out, 'Pictures'), { recursive: true });
  fs.writeFileSync(path.join(out, 'Pictures', 'p1.jpg'), 'a different picture with this name');
  const roots = { documents: path.join(out, 'Documents'), pictures: path.join(out, 'Pictures') };
  const r1 = await runRestore({ dir, roots, itemIds: ['documents', 'pictures'], onEvent: () => undefined }).done;
  assert(r1.copied === 42 && !r1.failed.length, `restore copied ${r1.copied}, failed ${r1.failed.length}`);
  const beside = path.join(out, 'Pictures', 'p1 (restored).jpg');
  assert(fs.readFileSync(beside, 'utf8') === 'picture one', 'the restored copy was not put beside the existing file');
  fs.writeFileSync(beside, 'the person edited the restored copy'); // a different size now
  await runRestore({ dir, roots, itemIds: ['pictures'], onEvent: () => undefined }).done;
  assert(fs.readFileSync(beside, 'utf8') === 'the person edited the restored copy', 'a second restore overwrote a file that had been changed');
  assert(fs.readFileSync(path.join(out, 'Pictures', 'p1 (restored 2).jpg'), 'utf8') === 'picture one', 'the second restore did not keep both files');
  assert(fs.readFileSync(path.join(out, 'Pictures', 'p1.jpg'), 'utf8') === 'a different picture with this name', 'the original file was changed');
  console.log('backup: earlier files stay restorable after a partial or stopped run; restore never replaces a changed file OK');
}

/** Migration over the network: a second transfer must not replace a "(migrated)" copy the person has changed. */
async function testMigrateKeeps(tmp: string): Promise<void> {
  const root = fs.mkdtempSync(path.join(tmp, 'mg-'));
  const src = path.join(root, 'old');
  const dst = path.join(root, 'new');
  fs.mkdirSync(src, { recursive: true });
  fs.mkdirSync(dst, { recursive: true });
  fs.writeFileSync(path.join(src, 'notes.txt'), 'from the old computer');
  fs.writeFileSync(path.join(dst, 'notes.txt'), 'already on the new computer, different');
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
  const send = () => runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, onEvent: () => undefined }).done;
  await send();
  const beside = path.join(dst, 'notes (migrated).txt');
  assert(fs.readFileSync(beside, 'utf8') === 'from the old computer', 'the migrated copy was not put beside the existing file');
  fs.writeFileSync(beside, 'edited on the new computer since');
  await send();
  dest.stop();
  assert(fs.readFileSync(beside, 'utf8') === 'edited on the new computer since', 'a second transfer overwrote a file that had been changed');
  assert(fs.readFileSync(path.join(dst, 'notes (migrated 2).txt'), 'utf8') === 'from the old computer', 'the second transfer did not keep both files');
  console.log('migration: a repeated transfer never replaces a changed file OK');
}

/**
 * Names Windows cannot hold (a Mac's "Invoice 1:2.pdf") are backed up, restored and moved; on Windows they arrive
 * under a look-alike name that is listed, never over another file. The summary does not blame open programs.
 */
async function testOddNames(tmp: string): Promise<void> {
  const { failureAdvice, localRel, windowsName } = require('../engine/migrate');
  const root = fs.mkdtempSync(path.join(tmp, 'names-'));
  const sha = (t: string) => require('crypto').createHash('sha256').update(t).digest('hex');
  assert(windowsName('Invoice 1:2.pdf') === 'Invoice 1：2.pdf' && windowsName('a\\b?*.txt') === 'a＼b？＊.txt' && windowsName('CON.txt') === 'CON_.txt' && windowsName('notes.') === 'notes．' && windowsName('plain name.txt') === 'plain name.txt', 'names Windows cannot hold are not made safe');
  assert(localRel('a:b/c.txt', 'linux') === 'a:b/c.txt' && localRel('a:b/c.txt', 'win32') === 'a：b/c.txt', 'a name was changed where it did not need to be');

  if (process.platform !== 'win32') {
    // A Mac or Linux computer: these are ordinary names and must be backed up, restored and sent as they are.
    const src = path.join(root, 'src');
    fs.mkdirSync(path.join(src, 'Notes: 2024'), { recursive: true });
    const names = ['Invoice 1:2.pdf', 'back\\slash.txt', 'what?.txt', 'Notes: 2024/today.txt'];
    for (const n of names) fs.writeFileSync(path.join(src, ...n.split('/')), `content of ${n}`);
    const dir = path.join(root, 'backup');
    const b = await runBackup({ dir, computer: 'mac', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, onEvent: () => undefined }).done;
    assert(b.copied === 4 && !b.failed.length, `backing up names with ":" or "\\": ${b.copied} copied, failed ${JSON.stringify(b.failed)}`);
    // Stored under names any backup drive can hold (exFAT and NTFS refuse ":"), with the real name in the index.
    assert(fs.existsSync(path.join(dir, 'files', 'documents', 'Invoice 1：2.pdf')) && fs.existsSync(path.join(dir, 'files', 'documents', 'Notes： 2024', 'today.txt')), 'the backup stores a name an exFAT or NTFS backup drive cannot hold');
    const out = path.join(root, 'restored');
    const r = await runRestore({ dir, roots: { documents: out }, itemIds: ['documents'], onEvent: () => undefined }).done;
    assert(r.copied === 4 && !r.failed.length && !r.renamed?.length, `restore: ${r.copied} copied, failed ${JSON.stringify(r.failed)}, renamed ${JSON.stringify(r.renamed)}`);
    for (const n of names) assert(fs.readFileSync(path.join(out, ...n.split('/')), 'utf8') === `content of ${n}`, `"${n}" did not come back under its own name`);
    const dst = path.join(root, 'received');
    fs.mkdirSync(dst);
    const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
    const m = await runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, onEvent: () => undefined }).done;
    dest.stop();
    assert(m.copied === 4 && !m.failed.length && fs.readFileSync(path.join(dst, 'Invoice 1:2.pdf'), 'utf8') === 'content of Invoice 1:2.pdf', `migration of names with ":": ${m.copied} copied, failed ${JSON.stringify(m.failed)}`);
    if (process.platform === 'linux') {
      // "A.txt" and "a.txt" are two files here but one on an exFAT or NTFS backup drive: they must not share a place.
      const cs = path.join(root, 'case');
      fs.mkdirSync(cs);
      fs.writeFileSync(path.join(cs, 'A.txt'), 'upper');
      fs.writeFileSync(path.join(cs, 'a.txt'), 'lower');
      const cdir = path.join(root, 'case-backup');
      await runBackup({ dir: cdir, computer: 'pc', items: [{ id: 'documents', label: 'Documents', root: cs }], apps: null, onEvent: () => undefined }).done;
      const stored = fs.readFileSync(path.join(cdir, 'index.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((e) => (e.stored ?? e.rel).toLowerCase());
      assert(new Set(stored).size === 2, `two names that differ only in case share one place in the backup: ${stored}`);
    }
  }

  // A backup made on a Mac, restored here. On Windows the name arrives with a look-alike, is listed, and never
  // replaces a different file already there under that look-alike name.
  const mac = path.join(root, 'mac-backup');
  const text = 'the invoice from the Mac';
  fs.mkdirSync(path.join(mac, 'files', 'documents'), { recursive: true });
  fs.writeFileSync(path.join(mac, 'files', 'documents', 'Invoice 1：2.pdf'), text);
  fs.writeFileSync(path.join(mac, 'manifest.json'), JSON.stringify({ mendkit: 'backup', version: 1, computer: 'mac', platform: 'darwin', createdAt: new Date().toISOString(), items: [{ id: 'documents', label: 'Documents', files: 1, bytes: text.length }], apps: null }));
  fs.writeFileSync(path.join(mac, 'index.jsonl'), JSON.stringify({ item: 'documents', rel: 'Invoice 1:2.pdf', stored: 'Invoice 1：2.pdf', size: text.length, mtime: Date.now(), sha256: sha(text) }) + '\n');
  const into = path.join(root, 'into');
  fs.mkdirSync(into);
  if (process.platform === 'win32') fs.writeFileSync(path.join(into, 'Invoice 1：2.pdf'), 'a different file that was already here');
  const r = await runRestore({ dir: mac, roots: { documents: into }, itemIds: ['documents'], onEvent: () => undefined }).done;
  assert(r.copied === 1 && !r.failed.length, `restoring a name with ":": ${r.copied} copied, failed ${JSON.stringify(r.failed)}`);
  if (process.platform === 'win32') {
    assert(fs.readFileSync(path.join(into, 'Invoice 1：2.pdf'), 'utf8') === 'a different file that was already here', 'a renamed file replaced a file that was already there');
    assert(fs.readFileSync(path.join(into, 'Invoice 1：2 (restored).pdf'), 'utf8') === text && r.renamed?.length === 1 && /Invoice 1：2 \(restored\)\.pdf$/.test(r.renamed[0].savedAs), `the renamed file was not kept beside it and listed: ${JSON.stringify(r.renamed)} ${fs.readdirSync(into)}`);
  } else {
    assert(fs.readFileSync(path.join(into, 'Invoice 1:2.pdf'), 'utf8') === text, 'a Mac name did not come back as it was');
  }

  // The summary says why files were not copied, instead of blaming open programs for every failure.
  const named = failureAdvice([{ reason: 'This drive cannot hold a file with this name' }]);
  assert(/name/.test(named) && !/open in another program/.test(named), `a refused name was blamed on open programs: ${named}`);
  const mixed = failureAdvice([{ reason: 'The file is open in another program or is protected' }, { reason: 'The drive is full' }, { reason: 'The drive is full' }]);
  assert(/1 was open in another program/.test(mixed) && /2 did not fit/.test(mixed), `mixed failures not told apart: ${mixed}`);
  console.log('names: ":" and "\\" kept on Mac and Linux, look-alikes on Windows (listed, nothing replaced), failures explained OK');
}

/** Restore, import and migration compare content, not size: a changed file of the same size is never skipped. */
async function testSameSizeDifferent(tmp: string): Promise<void> {
  const { runImport } = require('../engine/backup');
  const root = fs.mkdtempSync(path.join(tmp, 'size-'));
  const src = path.join(root, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'report.txt'), 'version AAAA');
  const ls = (d: string) => fs.readdirSync(d).sort().join(', ');
  const check = (dir: string, suffix: string, what: string) => {
    assert(fs.readFileSync(path.join(dir, 'report.txt'), 'utf8') === 'version BBBB', `${what}: the file already here was changed`);
    assert(fs.existsSync(path.join(dir, `report (${suffix}).txt`)) && fs.readFileSync(path.join(dir, `report (${suffix}).txt`), 'utf8') === 'version AAAA', `${what}: a changed file of the same size was taken as already there (${ls(dir)})`);
  };

  // Restore from a backup.
  const dir = path.join(root, 'backup');
  await runBackup({ dir, computer: 'pc', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, onEvent: () => undefined }).done;
  const out = path.join(root, 'restore');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'report.txt'), 'version BBBB'); // same size, different content
  const r1 = await runRestore({ dir, roots: { documents: out }, itemIds: ['documents'], onEvent: () => undefined }).done;
  check(out, 'restored', 'restore');
  assert(r1.copied === 1 && r1.skipped === 0, `restore counted ${r1.copied} copied, ${r1.skipped} skipped`);
  // A second restore finds the same content already there and copies nothing.
  const r2 = await runRestore({ dir, roots: { documents: out }, itemIds: ['documents'], onEvent: () => undefined }).done;
  assert(r2.copied === 0 && r2.skipped === 1 && ls(out) === 'report (restored).txt, report.txt', `a second restore: ${r2.copied} copied, files ${ls(out)}`);

  // Copy from an old drive.
  const imp = path.join(root, 'import');
  fs.mkdirSync(imp);
  fs.writeFileSync(path.join(imp, 'report.txt'), 'version BBBB');
  await runImport({ peer: 'old drive', items: [{ id: 'documents', label: 'Documents', root: src }], roots: { documents: imp }, onEvent: () => undefined }).done;
  check(imp, 'restored', 'old drive');
  const i2 = await runImport({ peer: 'old drive', items: [{ id: 'documents', label: 'Documents', root: src }], roots: { documents: imp }, onEvent: () => undefined }).done;
  assert(i2.copied === 0 && i2.skipped === 1, `a second copy from the old drive: ${i2.copied} copied`);

  // Over the network.
  const dst = path.join(root, 'received');
  fs.mkdirSync(dst);
  fs.writeFileSync(path.join(dst, 'report.txt'), 'version BBBB');
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
  const send = () => runSource({ host: '127.0.0.1', port: dest.port, code: dest.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, onEvent: () => undefined }).done;
  const m1 = await send();
  check(dst, 'migrated', 'migration');
  const m2 = await send();
  dest.stop();
  assert(m1.copied === 1 && m2.copied === 0 && m2.skipped === 1 && ls(dst) === 'report (migrated).txt, report.txt', `migration: first ${m1.copied} copied, second ${m2.copied} copied / ${m2.skipped} skipped, files ${ls(dst)}`);

  // An older MendKit on the old computer cannot be asked for a hash: the file is sent, compared on arrival,
  // and kept only if it is different. The conversation is the old one, step for step.
  const { Channel } = require('../engine/migrate');
  const crypto = require('crypto');
  const old = path.join(root, 'from-old-version');
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, 'report.txt'), 'version BBBB'); // same size and content as the file already there
  fs.writeFileSync(path.join(old, 'report (migrated).txt'), 'version AAAA');
  const dest2 = await startDestination({ name: 'new', roots: { documents: old }, onEvent: () => undefined, port: 0, beacon: false });
  const sendOld = async (content: string) => {
    const sock = net.connect(dest2.port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    const ch = new Channel(sock);
    try {
      await ch.handshake('source', dest2.code);
      await ch.sendJson({ t: 'hello', name: 'old version' }); // no features: it cannot send hashes
      await ch.recvJson('welcome');
      await ch.sendJson({ t: 'manifest', items: [], totalBytes: content.length, totalFiles: 1, apps: null });
      await ch.recvJson('ready');
      await ch.sendJson({ t: 'file', item: 'documents', rel: 'report.txt', size: content.length, mtime: Date.now() });
      const reply = await ch.recvJson('file-reply');
      assert(reply.action === 'send', `an older sender was asked "${reply.action}", which it does not understand`);
      await ch.send(2, Buffer.from(content));
      await ch.sendJson({ t: 'file-end', sha256: crypto.createHash('sha256').update(content).digest('hex'), aborted: false });
      const ack = await ch.recvJson('file-ack');
      await ch.sendJson({ t: 'done' });
      await ch.recvJson('done-ack');
      return ack;
    } finally {
      ch.close();
    }
  };
  const same = await sendOld('version BBBB');
  assert(same.ok && ls(old) === 'report (migrated).txt, report.txt', `an older sender's copy of a file already here was kept twice: ${ls(old)}`);
  const changed = await sendOld('version CCCC');
  dest2.stop();
  assert(changed.ok && fs.readFileSync(path.join(old, 'report (migrated 2).txt'), 'utf8') === 'version CCCC' && fs.readFileSync(path.join(old, 'report.txt'), 'utf8') === 'version BBBB', `an older sender's changed file of the same size was not kept beside: ${ls(old)}`);
  console.log('same size, different content: restore, old drive and migration keep both, and a repeat copies nothing OK');
}

/** The Linux remote-access audit lists real program copies only, never a person's folder named after a product. */
function testRemoteLooseCopies(defs: string, tmp: string): void {
  if (process.platform === 'win32') return; // the search is for Mac and Linux program files
  const { findLoosePrograms, loadRemoteTools, matchScan } = require('../engine/remote');
  const tools = loadRemoteTools(defs);
  const home = fs.mkdtempSync(path.join(tmp, 'home-'));
  const opt = fs.mkdtempSync(path.join(tmp, 'opt-'));
  const put = (p: string, content: string | Buffer, mode = 0o644) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    fs.chmodSync(p, mode);
  };
  const elf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(60)]);
  // The person's own things: an invoices folder (its files copied from a USB stick, so marked executable),
  // notes and an archive that only carry a product's name.
  const invoices = path.join(home, 'Desktop', 'TeamViewer invoices');
  put(path.join(invoices, 'invoice 2024-03.pdf'), '%PDF-1.7 invoice', 0o755);
  put(path.join(invoices, 'teamviewer_setup.exe'), 'MZ not a Linux program', 0o755);
  put(path.join(home, 'Desktop', 'AnyDesk notes.txt'), 'call back on Monday');
  put(path.join(home, 'Downloads', 'RustDesk invoice.tar.gz'), 'archive');
  put(path.join(home, 'Downloads', 'Projects', 'anydesk-report', 'summary.odt'), 'a document');
  // Real program copies.
  put(path.join(home, 'Downloads', 'teamviewer', 'teamviewer'), '#!/bin/sh\nexec tv_bin/TeamViewer\n', 0o755);
  put(path.join(home, 'Downloads', 'teamviewer', 'tv_bin', 'TeamViewer'), elf, 0o755);
  put(path.join(home, 'Downloads', 'RustDesk-1.2.3-x86_64.AppImage'), elf, 0o755);
  put(path.join(home, 'Downloads', 'anydesk_6.3.0-1_amd64.deb'), '!<arch>\n');
  put(path.join(home, '.local', 'bin', 'anydesk'), elf, 0o755);
  put(path.join(opt, 'splashtop-business', 'config.json'), '{}');
  const found: string[] = findLoosePrograms(tools, ['Downloads', 'Desktop', 'Applications', '.local/bin'].map((d) => path.join(home, d)), [opt]);
  const rel = found.map((f) => path.relative(tmp, f)).sort();
  for (const mine of [invoices, path.join(home, 'Desktop', 'AnyDesk notes.txt'), path.join(home, 'Downloads', 'RustDesk invoice.tar.gz'), path.join(home, 'Downloads', 'Projects', 'anydesk-report')]) {
    assert(!found.some((f) => f === mine || f.startsWith(mine + path.sep)), `a person's own file or folder was taken for a remote access program: ${path.relative(tmp, mine)} (found ${rel.join(', ')})`);
  }
  for (const prog of [path.join(home, 'Downloads', 'teamviewer'), path.join(home, 'Downloads', 'RustDesk-1.2.3-x86_64.AppImage'), path.join(home, 'Downloads', 'anydesk_6.3.0-1_amd64.deb'), path.join(home, '.local', 'bin', 'anydesk'), path.join(opt, 'splashtop-business')]) {
    assert(found.includes(prog), `a real program copy was missed: ${path.relative(tmp, prog)} (found ${rel.join(', ')})`);
  }
  // And through the matching the Remove button acts on: the invoices folder is in no finding's list of files.
  const findings = matchScan({ programs: [], processes: [], services: [], files: found }, tools);
  assert(!findings.some((f: { files: string[] }) => f.files.some((x) => x.startsWith(invoices))), 'the invoices folder would be moved to quarantine');
  assert(findings.find((f: { id: string }) => f.id === 'teamviewer')?.files.length === 1, `TeamViewer's unpacked copy not listed: ${JSON.stringify(findings.map((f: { id: string; files: string[] }) => [f.id, f.files.length]))}`);
  console.log('remote audit: a folder named "TeamViewer invoices" is left alone, real program copies are listed OK');
}

/**
 * Old kernels: only kernel packages go, never the running kernel, and one other is always kept. Runs the real
 * script with stand-in uname, dpkg-query, apt-get, rpm and dnf that record what they were asked to remove.
 */
function testOldKernels(defs: string, tmp: string): void {
  if (process.platform === 'win32') return;
  const { spawnSync } = require('child_process');
  const { OLD_KERNELS_SCRIPT, OLD_KERNELS_NOTES, parseKernelPlan } = require('../engine/kernels');
  const { friendlyFor } = require('../engine/runner');
  const dir = fs.mkdtempSync(path.join(tmp, 'kernels-'));
  // Only the real tools the script needs, so the computer's own dpkg-query or rpm cannot answer instead.
  const tools = path.join(dir, 'tools');
  fs.mkdirSync(tools);
  for (const t of ['awk', 'sed', 'sort', 'grep', 'tail', 'cat']) {
    const at = spawnSync('sh', ['-c', `command -v ${t}`], { encoding: 'utf8' }).stdout.trim();
    assert(at, `${t} is needed for this test`);
    fs.symlinkSync(at, path.join(tools, t));
  }
  const log = path.join(dir, 'removed.log');
  const fake = path.join(dir, 'fake');
  fs.mkdirSync(fake);
  const script = (name: string, body: string) => fs.writeFileSync(path.join(fake, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script('uname', 'echo "$FAKE_RUNNING"');
  script('dpkg-query', 'shift 2; while read -r st name; do for pat in "$@"; do case "$name" in $pat) echo "$st $name"; break;; esac; done; done < "$FAKE_DPKG"');
  script('apt-get', `if [ "$1" = -s ]; then shift 2; for p in "$@"; do echo "Purg $p [1]"; done; [ -n "$FAKE_EXTRA" ] && echo "Remv $FAKE_EXTRA [1]"; exit 0; fi; echo "apt-get $*" >> '${log}'`);
  const run = (env: Record<string, string>, list = false) => {
    fs.rmSync(log, { force: true });
    const r = spawnSync('/bin/sh', ['-c', OLD_KERNELS_SCRIPT, 'mendkit', ...(list ? ['--list'] : [])], { encoding: 'utf8', env: { PATH: `${fake}:${tools}`, ...env } });
    const removed = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    return { out: `${r.stdout}${r.stderr}`, code: r.status, removed };
  };
  const say = (out: string, code: number) => friendlyFor({ id: 'k', name: 'k', description: '', exec: 'sh', args: [], admin: true, friendly: { title: 'k', ok: 'ok', problem: 'problem', notes: OLD_KERNELS_NOTES } }, code === 0 ? 'ok' : 'failed', out);

  // Ubuntu with four kernels, running the second newest (a newer one is waiting for a restart).
  const dpkg = path.join(dir, 'dpkg.txt');
  const k = (v: string) => [`ii linux-image-6.8.0-${v}-generic`, `ii linux-modules-6.8.0-${v}-generic`, `ii linux-headers-6.8.0-${v}-generic`, `ii linux-headers-6.8.0-${v}`];
  fs.writeFileSync(dpkg, [...k('31'), ...k('40'), ...k('45'), ...k('49'), 'rc linux-image-6.8.0-20-generic', 'ii linux-image-generic', 'ii linux-generic', 'ii linux-firmware', 'ii linux-libc-dev'].join('\n') + '\n');
  const env = { FAKE_DPKG: dpkg, FAKE_RUNNING: '6.8.0-45-generic' };
  const plan = parseKernelPlan(run(env, true).out);
  assert(plan.running === '6.8.0-45-generic' && plan.spare === '6.8.0-49-generic' && plan.old.join() === '6.8.0-31-generic,6.8.0-40-generic', `kernel plan: ${JSON.stringify(plan)}`);
  assert(!run(env, true).removed, 'listing the old kernels removed something');
  const a = run(env);
  const asked = a.removed.split(/\s+/).filter((w) => w.startsWith('linux-')).sort();
  const want = ['linux-headers-6.8.0-31', 'linux-headers-6.8.0-31-generic', 'linux-headers-6.8.0-40', 'linux-headers-6.8.0-40-generic', 'linux-image-6.8.0-31-generic', 'linux-image-6.8.0-40-generic', 'linux-modules-6.8.0-31-generic', 'linux-modules-6.8.0-40-generic'];
  assert(asked.join() === want.join() && /purge -y/.test(a.removed) && !/autoremove/.test(a.removed), `apt was asked to remove: ${a.removed} (script said: ${a.out})`);
  assert(/Removed the old kernels 6\.8\.0-31-generic 6\.8\.0-40-generic\. Kept 6\.8\.0-45-generic \(running\) and 6\.8\.0-49-generic \(spare\)/.test(say(a.out, a.code ?? 1).message), `result does not name the kernels: ${say(a.out, a.code ?? 1).message}`);
  // Running the newest: the one before it is the spare.
  assert(parseKernelPlan(run({ ...env, FAKE_RUNNING: '6.8.0-49-generic' }, true).out).spare === '6.8.0-45-generic', 'the spare is not the newest kernel that is not running');
  // Something else would go with them: nothing is removed, and the result says why.
  const b = run({ ...env, FAKE_EXTRA: 'ubuntu-desktop' });
  assert(!b.removed && b.code !== 0 && /would also remove ubuntu-desktop$|would also remove ubuntu-desktop\./.test(say(b.out, b.code ?? 1).message), `extra package guard: ${b.removed} / ${b.out}`);
  // Only the running kernel and one other: nothing to remove.
  fs.writeFileSync(dpkg, [...k('45'), ...k('49')].join('\n') + '\n');
  const c = run(env);
  assert(!c.removed && /KERNELS_NONE_OLD/.test(c.out), `with two kernels something was removed: ${c.removed}`);
  // A running kernel that is not an installed package (a custom one): nothing is removed.
  fs.writeFileSync(dpkg, [...k('31'), ...k('40'), ...k('49')].join('\n') + '\n');
  const d = run({ ...env, FAKE_RUNNING: '6.9.0-custom' });
  assert(!d.removed && /KERNELS_RUNNING_UNLISTED/.test(d.out), `with an unknown running kernel something was removed: ${d.removed}`);

  // Debian with the running kernel's debug symbols (linux-image-...-dbg) installed: that package is not a kernel.
  // Counted as one, the running kernel's own image was asked to be purged, or the only real spare was removed.
  const deb = (v: string) => [`ii linux-image-6.1.0-${v}-amd64`, `ii linux-headers-6.1.0-${v}-amd64`, `ii linux-headers-6.1.0-${v}-common`];
  fs.writeFileSync(dpkg, [...deb('25'), 'ii linux-image-6.1.0-25-amd64-dbg', 'ii linux-image-6.1.0-26-amd64-unsigned', ...deb('26')].join('\n') + '\n');
  for (const running of ['6.1.0-25-amd64', '6.1.0-26-amd64']) {
    const r = run({ ...env, FAKE_RUNNING: running });
    const p = parseKernelPlan(run({ ...env, FAKE_RUNNING: running }, true).out);
    assert(!r.removed && /KERNELS_NONE_OLD/.test(r.out) && p.spare && !/dbg|unsigned/.test(p.spare), `debug-symbol packages counted as kernels (running ${running}): removed "${r.removed.trim()}", plan ${JSON.stringify(p)}`);
  }
  fs.writeFileSync(dpkg, [...deb('24'), ...deb('25'), 'ii linux-image-6.1.0-25-amd64-dbg', ...deb('26')].join('\n') + '\n');
  const e = run({ ...env, FAKE_RUNNING: '6.1.0-25-amd64' });
  const eAsked = e.removed.split(/\s+/).filter((w) => w.startsWith('linux-')).sort();
  assert(eAsked.join() === ['linux-headers-6.1.0-24-amd64', 'linux-headers-6.1.0-24-common', 'linux-image-6.1.0-24-amd64'].join(), `with a -dbg package apt was asked to remove: ${e.removed} (script said: ${e.out})`);

  // Fedora (dnf): the same rules, the kernel packages of each old version, and rpm's own check first.
  fs.rmSync(path.join(fake, 'dpkg-query'));
  fs.rmSync(path.join(fake, 'apt-get'));
  const all = path.join(dir, 'rpm.txt');
  const f = (v: string) => ['kernel', 'kernel-core', 'kernel-modules', 'kernel-modules-core'].map((n) => `${n} ${v}.fc40.x86_64 ${n}-${v}.fc40.x86_64`);
  fs.writeFileSync(all, [...f('6.10.3-200'), ...f('6.11.4-201'), ...f('6.11.5-300'), 'kernel-headers 6.11.4-201.fc40.x86_64 kernel-headers-6.11.4-201.fc40.x86_64', 'kernel-tools 6.11.4-201.fc40.x86_64 kernel-tools-6.11.4-201.fc40.x86_64', 'bash 5.2.26-3.fc40.x86_64 bash-5.2.26-3.fc40.x86_64'].join('\n') + '\n');
  script('rpm', `case "$1" in -q) awk '$1=="kernel-core"{print $2}' "$FAKE_RPM" ;; -qa) cat "$FAKE_RPM" ;; -e) if [ -n "$FAKE_NEEDED" ]; then echo "error: Failed dependencies:"; echo "  kernel-core is needed by (installed) $FAKE_NEEDED"; exit 1; fi ;; esac`);
  script('dnf', `echo "dnf $*" >> '${log}'`);
  const fenv = { FAKE_RPM: all, FAKE_RUNNING: '6.11.4-201.fc40.x86_64' };
  const fp = parseKernelPlan(run(fenv, true).out);
  assert(fp.running === '6.11.4-201.fc40.x86_64' && fp.spare === '6.11.5-300.fc40.x86_64' && fp.old.join() === '6.10.3-200.fc40.x86_64', `dnf kernel plan: ${JSON.stringify(fp)}`);
  const g = run(fenv);
  const gone = g.removed.split(/\s+/).filter((w) => /^kernel/.test(w)).sort();
  assert(gone.join() === ['kernel-6.10.3-200.fc40.x86_64', 'kernel-core-6.10.3-200.fc40.x86_64', 'kernel-modules-6.10.3-200.fc40.x86_64', 'kernel-modules-core-6.10.3-200.fc40.x86_64'].join() && /clean_requirements_on_remove=False/.test(g.removed), `dnf was asked to remove: ${g.removed} (script said: ${g.out})`);
  const h = run({ ...fenv, FAKE_NEEDED: 'akmod-nvidia' });
  assert(!h.removed && /other packages need them/.test(say(h.out, h.code ?? 1).message), `rpm's check was ignored: ${h.removed}`);
  // A debug kernel's "+debug" ending is not a different version.
  assert(parseKernelPlan(run({ ...fenv, FAKE_RUNNING: '6.11.4-201.fc40.x86_64+debug' }, true).out).running === '6.11.4-201.fc40.x86_64', 'a +debug running kernel was not recognised');

  // The dnf catalog command runs the very same script.
  const lx = loadCatalog(defs, 'linux', () => true).commands.get('dnf-old-kernels')!;
  assert(lx.args[1] === OLD_KERNELS_SCRIPT && !/autoremove|latest-limit/.test(lx.args.join(' ')), 'the dnf catalog command does not use the shared old-kernel script');
  console.log('old kernels: only old kernel packages go, the running kernel and a spare stay, nothing else is removed OK');
}

/** A transfer must end, not hang, when the other computer goes away while this one is waiting to send. */
async function testChannelClose(): Promise<void> {
  const { Channel } = require('../engine/migrate');
  assert(typeof Channel === 'function', 'the migration channel cannot be tested');
  const server = net.createServer((s) => {
    s.pause(); // never reads, so the sender's buffer fills up
    setTimeout(() => s.destroy(), 1500);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const sock = net.connect((server.address() as net.AddressInfo).port, '127.0.0.1');
  await new Promise((r) => sock.once('connect', r));
  const ch = new Channel(sock);
  ch.sendKey = Buffer.alloc(32, 1);
  const result = await Promise.race([
    (async () => {
      try {
        for (let i = 0; i < 4000; i++) await ch.send(2, Buffer.alloc(256 * 1024));
        return 'sent everything';
      } catch {
        return 'ended';
      }
    })(),
    sleep(8000).then(() => 'hung'),
  ]);
  sock.destroy();
  server.close();
  assert(result === 'ended', `sending to a computer that went away: ${result}`);
  console.log('migration: a transfer ends when the other computer goes away mid-send OK');
}

function testParsers(defs: string): void {
  // winget: an app whose name starts with a number must not end the list.
  const { parseWingetUpgrade } = require('../engine/appupdates');
  const out = [
    'Name                 Id                    Version   Available  Source',
    '---------------------------------------------------------------------',
    '7-Zip 24.08 (x64)    7zip.7zip             24.08     24.09      winget',
    '010 Editor           SweetScape.010Editor  14.0      15.0.1     winget',
    '7 Taskbar Tweaker    RaMMicHaeL.7+TT       5.14      5.15       winget',
    'Zoom Workplace       Zoom.Zoom             6.1.0     6.2.3      winget',
    '4 upgrades available.',
    '2 package(s) have version numbers that cannot be determined. Use --include-unknown to see all results.',
  ].join('\r\n');
  const ids = parseWingetUpgrade(out).map((x: { id: string }) => x.id).join(',');
  assert(ids === '7zip.7zip,SweetScape.010Editor,RaMMicHaeL.7+TT,Zoom.Zoom', `winget list with numbered names read as ${ids}`);
  // Wide characters take two columns in winget's table: "360 安全卫士" (a name that starts with a number and a
  // space, like the "3 upgrades available" line) used to end the list there, hiding it and every app after it.
  const wide = [
    'Name                    Id                      Version   Available Source',
    '--------------------------------------------------------------------------',
    '7-Zip 24.08 (x64)       7zip.7zip               24.08     24.09     winget',
    '360 安全卫士            360.360safe             13.0.0    14.0.0    winget',
    'Zoom Workplace          Zoom.Zoom               6.1.0     6.2.3     winget',
    '3 upgrades available.',
  ].join('\r\n');
  const wideIds = parseWingetUpgrade(wide).map((x: { id: string }) => x.id).join(',');
  assert(wideIds === '7zip.7zip,360.360safe,Zoom.Zoom', `a name with wide characters cut the list short: ${wideIds}`);
  // A Chinese Windows: the titles are wide too.
  const zh = [
    '名称                    ID                      版本      可用      源',
    '--------------------------------------------------------------------------',
    '企业微信                Tencent.WeWork          4.1.0     4.1.2     winget',
    'Zoom Workplace          Zoom.Zoom               6.1.0     6.2.3     winget',
    '2 升级可用。',
  ].join('\r\n');
  const zhList = parseWingetUpgrade(zh);
  assert(zhList.map((x: { id: string; name: string; available: string }) => `${x.name}|${x.id}|${x.available}`).join(',') === '企业微信|Tencent.WeWork|4.1.2,Zoom Workplace|Zoom.Zoom|6.2.3', `Chinese winget table read as ${JSON.stringify(zhList)}`);
  // Footers in other languages still end the list (French has five words).
  const fr = ['Nom        ID            Version  Disponible  Source', '----------------------------------------------------', 'Zoom       Zoom.Zoom     6.1.0    6.2.3       winget', '1 mises à niveau disponibles.'].join('\r\n');
  assert(parseWingetUpgrade(fr).length === 1, `a translated footer was read as an app: ${JSON.stringify(parseWingetUpgrade(fr))}`);

  // Browsers: the names Linux really shows for running browsers.
  const { browserProcesses } = require('../engine/browsers');
  const chromium: string[] = browserProcesses('Chromium (Snap)', 'linux');
  const firefox: string[] = browserProcesses('Firefox', 'linux');
  assert(chromium.includes('chrome') && chromium.includes('chromium-browse') && firefox.includes('firefox-esr'), `a running browser would be missed on Linux: ${chromium} / ${firefox}`);

  // Health history: fewer crashes than before is not "up from".
  const { healthTrends } = require('../engine/history');
  const snap = (daysAgo: number, crashes: number) => ({ at: new Date(Date.now() - daysAgo * 86400000).toISOString(), freeGb: 100, freePercent: 50, driveHealthy: true, wear: null, driveErrors: null, temperature: null, batteryPercent: null, crashes });
  const fewer = healthTrends([snap(2, 6), snap(0, 3)]).find((t: { id: string }) => t.id === 'crashes');
  assert(fewer && !/up from/.test(fewer.message) && !/More crashes/.test(fewer.title), `fewer crashes reported as more: ${fewer?.title} / ${fewer?.message}`);
  const more = healthTrends([snap(2, 1), snap(0, 4)]).find((t: { id: string }) => t.id === 'crashes');
  assert(more && /up from 1/.test(more.message) && /More crashes/.test(more.title), 'more crashes not reported');

  // Tweaks: a journal entry for a tweak this copy does not know must not break "Undo all".
  const { TweakManager, memoryRegistry, loadTweaks } = require('../engine/tweaks');
  const jf = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mk-tw-')), 'journal.json');
  const { tweaks } = loadTweaks(defs);
  fs.writeFileSync(jf, JSON.stringify({ 'a-tweak-from-another-version': { appliedAt: new Date().toISOString(), entries: [] }, [tweaks[0].id]: { appliedAt: new Date().toISOString(), entries: [] } }));
  const mgr = new TweakManager(tweaks, memoryRegistry(), jf);
  mgr.journalIds().map((id: string) => mgr.step(id, false)); // threw "Unknown tweak" before
  assert(mgr.journalIds().join() === tweaks[0].id, 'undo list wrong');

  // Every PowerShell script prints UTF-8, so names with accents or symbols come back as they are.
  for (const f of fs.readdirSync(path.join(defs, 'scripts')).filter((n) => n.endsWith('.ps1'))) {
    const text = fs.readFileSync(path.join(defs, 'scripts', f), 'utf8');
    assert(/\[Console\]::OutputEncoding\s*=\s*\[Text\.Encoding\]::UTF8/.test(text), `${f} does not print UTF-8`);
    const first = text.split('\n').find((l) => l.trim() && !l.startsWith('#')) ?? '';
    assert(!/^param\(/.test(first) || text.indexOf('param(') < text.indexOf('OutputEncoding'), `${f}: param() must stay the first statement`);
    // eslint-disable-next-line no-control-regex
    assert(!/[^\x00-\x7F]/.test(text), `${f} holds a character Windows PowerShell would misread in a file without a byte-order mark`);
  }
  console.log('parsers: winget names starting with a number, Linux browser names, crash trend wording, undo list, script output OK');
}

/**
 * Windows in other languages: ping loss, Wi-Fi signal and the system file check are read from numbers and
 * markers, not from English text. Samples are what German, French, Spanish and Turkish Windows print.
 */
function testWindowsLanguages(defs: string): void {
  const { friendlyFor } = require('../engine/runner');
  const win = loadCatalog(defs, 'win32', () => true);
  const say = (id: string, out: string, status = 'ok') => friendlyFor(win.commands.get(id)!, status, out);

  // Ping: German ping.exe said "Verloren = 1 (25% Verlust)" and exit code 0, which read as "answers normally".
  for (const id of ['ping-internet', 'ping-router']) {
    const c = win.commands.get(id)!;
    assert(!/ping(\.exe)? /i.test(c.args.join(' ')) && /System\.Net\.NetworkInformation\.Ping/.test(c.args.join(' ')), `${id} still reads ping.exe's translated text`);
    assert(!(c.friendly?.notes ?? []).some((n) => /loss|lost|Verlust|perte/i.test(n.pattern.replace(/PING_LOSS/g, ''))), `${id} still looks for English words`);
    const german = 'Ping wird ausgeführt für 1.1.1.1 mit 32 Bytes Daten:\r\nAntwort von 1.1.1.1: Bytes=32 Zeit=12ms TTL=57\r\nZeitüberschreitung der Anforderung.\r\n\r\nPing-Statistik für 1.1.1.1:\r\n    Pakete: Gesendet = 4, Empfangen = 3, Verloren = 1\r\n    (25% Verlust),\r\n';
    assert(!/normally/.test(say(id, german).message), `${id}: German ping.exe text with lost replies reads as answering normally: ${say(id, german).message}`);
    const lossy = say(id, 'PING_TARGET: 1.1.1.1\nPING_REPLIES: 3 of 4\nPING_LOSS: 25%\nPING_AVG_MS: 14\n');
    assert(lossy.level === 'attention' && /25% of the test messages/.test(lossy.message), `${id}: 25% loss: ${lossy.level} ${lossy.message}`);
    assert(say(id, 'PING_TARGET: x\nPING_REPLIES: 0 of 4\nPING_LOSS: 100%\n', 'failed').level === 'problem', `${id}: no replies not a problem`);
    const fine = say(id, 'PING_TARGET: x\nPING_REPLIES: 4 of 4\nPING_LOSS: 0%\nPING_AVG_MS: 9\n');
    assert(fine.level === 'good' && /normally \(about 9 ms\)/.test(fine.message), `${id}: no loss: ${fine.message}`);
  }

  // Wi-Fi signal: the number from Windows' Wi-Fi API, or failing that netsh's percentage in any language.
  const netsh = (label: string, value: string, ssid = 'Home') => `\r\nEs gibt 1 Schnittstelle auf dem System:\r\n\r\n    Name                   : WLAN\r\n    SSID                   : ${ssid}\r\n    Kanal                  : 44\r\n    ${label} : ${value}\r\n    Profil                 : ${ssid}\r\n`;
  for (const id of ['wifi-signal', 'active-connection']) {
    const pre = id === 'active-connection' ? 'CONN_WIFI WLAN\n' : '';
    const weak = (out: string) => say(id, pre + out);
    assert(weak('WIFI_SIGNAL: 35\n').level === 'attention' && /35%/.test(weak('WIFI_SIGNAL: 35\n').message), `${id}: weak signal from the Wi-Fi API not flagged`);
    assert(say(id, `${pre}WIFI_SIGNAL: 100\n`).level === 'good' && /100%/.test(say(id, `${pre}WIFI_SIGNAL: 100\n`).message), `${id}: full signal misread`);
    for (const [lang, label, value, n] of [['German', 'Signal                ', '35%', 35], ['French', 'Signal                ', '35 %', 35], ['Turkish', 'Sinyal                ', '%35', 35], ['Spanish', 'Señal                 ', '88%', 88], ['Russian', 'Сигнал                ', '88%', 88], ['English', 'Signal                ', '72%', 72]] as const) {
      const f = say(id, pre + netsh(label, value));
      assert(f.level === (n < 50 ? 'attention' : 'good') && f.message.includes(`${n}%`), `${id}: ${lang} netsh signal "${value}" read as ${f.level}: ${f.message}`);
    }
    // A network whose name looks like a percentage is not taken for the signal.
    assert(say(id, pre + netsh('Señal                 ', '88%', '50%')).message.includes('88%'), `${id}: a network named "50%" was read as the signal`);
  }

  // No Wi-Fi at all (netsh fails): still said plainly, as before.
  assert(say('wifi-signal', 'Der WLAN-AutoKonfigurationsdienst (wlansvc) wird nicht ausgeführt.\r\nWIFI_API_UNAVAILABLE: 1062\n', 'failed').message === 'This computer has no Wi-Fi, or it is turned off.', 'a computer without Wi-Fi is not told plainly');

  // System file check: the CBS log's markers decide, whatever language sfc printed in.
  const sfcGerman = 'Systemsuche wird gestartet. Dieser Vorgang kann einige Zeit dauern.\r\nDer Windows-Ressourcenschutz hat beschädigte Dateien gefunden und diese erfolgreich repariert.\r\n';
  assert(/repaired/.test(say('sfc', `${sfcGerman}SFC_RESULT: REPAIRED\n`).message) && say('sfc', `${sfcGerman}SFC_RESULT: REPAIRED\n`).level === 'good', 'German sfc with repairs not read');
  assert(say('sfc', 'Der Windows-Ressourcenschutz hat beschädigte Dateien gefunden, konnte aber einige nicht reparieren.\r\nSFC_RESULT: UNREPAIRABLE\n').level === 'problem', 'German sfc with unrepairable files not a problem');
  assert(say('sfc', 'Le Programme de protection des ressources Windows n’a trouvé aucune violation d’intégrité.\r\nSFC_RESULT: CLEAN\n').message === 'All Windows system files are intact.', 'French clean sfc not read');
  const unknown = say('sfc', 'Der Windows-Ressourcenschutz konnte den angeforderten Vorgang nicht ausführen.\r\nSFC_RESULT: UNKNOWN\n');
  assert(unknown.level === 'attention' && !/intact|completed/i.test(unknown.message), `an unreadable sfc result was reported as fine: ${unknown.message}`);
  // English text still gives its more exact advice (a restart waiting).
  assert(/restart/i.test(say('sfc', 'There is a system repair pending which requires reboot to complete.\r\nSFC_RESULT: UNKNOWN\n', 'failed').message), 'English pending-restart advice lost');
  console.log('Windows in other languages: ping loss, Wi-Fi signal and system file check read from numbers and markers OK');
}

/** Sets a folder and everything inside it to `days` days old. */
export function backdate(p: string, days: number): void {
  const when = new Date(Date.now() - days * 86400000);
  const walk = (x: string): void => {
    if (fs.lstatSync(x).isDirectory()) for (const n of fs.readdirSync(x)) walk(path.join(x, n));
    fs.utimesSync(x, when, when);
  };
  walk(p);
}

/** Cleaning temporary files must leave the folder a portable MendKit unpacked itself into. */
async function testTempKeepsSelf(defs: string, tmp: string): Promise<void> {
  const { selfTempFolder, winSpaceCategories } = require('../engine/wintools');
  assert(typeof selfTempFolder === 'function', 'no protection for a portable copy running from the temporary folder');
  const w = path.win32;
  const same = (x: string) => x;
  // The short form of the temporary folder (an account called "Admin User") is the same folder as the long one.
  const long = (x: string) => x.replace(/ADMINU~1/i, 'Admin User');
  assert(selfTempFolder('C:\\Users\\Admin User\\AppData\\Local\\Temp\\2abcXYZ\\MendKit.exe', 'C:\\Users\\ADMINU~1\\AppData\\Local\\Temp', w, long) === 'C:\\Users\\Admin User\\AppData\\Local\\Temp\\2abcXYZ', 'the short form of the temp folder hid the portable copy');
  assert(selfTempFolder('C:\\Users\\José\\AppData\\Local\\Temp\\2abcXYZ\\MendKit.exe', 'C:\\Users\\José\\AppData\\Local\\Temp', w, same) === 'C:\\Users\\José\\AppData\\Local\\Temp\\2abcXYZ', 'portable folder not found');
  assert(selfTempFolder('C:\\Users\\a\\AppData\\Local\\Temp\\x\\resources\\deep\\MendKit.exe', 'c:\\users\\a\\appdata\\local\\temp\\', w, same).toLowerCase() === 'c:\\users\\a\\appdata\\local\\temp\\x', 'letter case or a deeper folder confused it');
  assert(selfTempFolder('C:\\Program Files\\MendKit\\MendKit.exe', 'C:\\Users\\a\\AppData\\Local\\Temp', w, same) === '' && selfTempFolder('C:\\Users\\a\\AppData\\Local\\Temp\\MendKit.exe', 'C:\\Users\\a\\AppData\\Local\\Temp', w, same) === '', 'an installed copy was treated as portable');

  const temp = fs.mkdtempSync(path.join(tmp, 'temp-'));
  const self = path.join(temp, '2abcXYZ');
  fs.mkdirSync(path.join(self, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(self, 'resources', 'windows-startup.ps1'), 'script');
  fs.mkdirSync(path.join(temp, 'junk'));
  fs.writeFileSync(path.join(temp, 'junk', 'a.tmp'), 'x');
  fs.writeFileSync(path.join(temp, 'b.tmp'), 'x');
  // Temporary files from the last day are always kept, so these are made two days old: only the portable folder rule can save it.
  backdate(temp, 2);
  const step = winSpaceCategories({ local: path.join(tmp, 'no-such'), temp, keep: self }).find((c: { id: string }) => c.id === 'user-temp').step;
  await step.action(() => undefined, new AbortController().signal);
  assert(fs.existsSync(path.join(self, 'resources', 'windows-startup.ps1')), 'clearing temporary files deleted the running portable MendKit');
  assert(!fs.existsSync(path.join(temp, 'junk')) && !fs.existsSync(path.join(temp, 'b.tmp')), 'temporary files were not cleared');

  // The repair recipes' own clean-up step carries the same protection.
  const win = loadCatalog(defs, 'win32', () => true);
  assert(/MENDKIT_KEEP/.test(win.commands.get('temp-cleanup')!.args.join(' ')), 'the temp clean-up step would delete a portable MendKit');
  console.log('temp clean-up: a portable copy running from the temporary folder is left alone OK');
}

async function testWipeGuards(tmp: string): Promise<void> {
  const wipe = require('../engine/wipe');
  assert(typeof wipe.sameDrive === 'function', 'a swapped drive is not noticed before erasing');
  const a = { id: '1', name: 'SanDisk Ultra', size: 32e9, detail: 'Disk 1, USB, drive E:' };
  assert(wipe.sameDrive(a, { ...a }) && !wipe.sameDrive(a, { ...a, name: 'WD Elements', size: 2e12 }) && !wipe.sameDrive(undefined, a) && !wipe.sameDrive(a, { ...a, detail: 'Disk 1, USB, drive F:' }), 'drive identity check wrong');
  // Fill files left by a free-space erase that was cut short are removed by the next one.
  const dir = fs.mkdtempSync(path.join(tmp, 'wipe-'));
  const stale = path.join(dir, 'mendkit-wipe-0123abcd');
  fs.mkdirSync(stale);
  fs.writeFileSync(path.join(stale, 'fill-0'), Buffer.alloc(1024 * 1024));
  fs.mkdirSync(path.join(dir, 'mendkit-wipe-notes')); // not one of ours: left alone
  await wipe.wipeFreeSpace(dir, () => undefined, () => false, 0, 1024 * 1024);
  assert(!fs.existsSync(stale) && fs.existsSync(path.join(dir, 'mendkit-wipe-notes')), 'leftover fill files from an interrupted erase were not removed');
  // A Mac's drive ignores letter case: "/users/ann" or "/SYSTEM/Library" are the protected folders themselves.
  if (process.platform !== 'win32') {
    for (const p of ['/users', '/USERS', '/system/library/CoreServices', '/library', '/applications', path.join(os.homedir().toUpperCase())]) assert(wipe.isProtected(p, [], 'darwin'), `on a Mac, "${p}" could be picked for erasing`);
    assert(!wipe.isProtected('/Volumes/USB/old photos', [], 'darwin'), 'an ordinary folder on a USB drive is refused on a Mac');
  }
  console.log('erase: a swapped drive is refused, leftover fill files are removed, protected Mac folders in any letter case OK');
}

/**
 * The release bucket clean-up (.github/scripts/prune-r2.sh) against a stand-in for "aws s3" over a local folder:
 * it never removes the fixed "latest" files, the feeds, version.json, keys or the apt/ and rpm/ folders; it
 * keeps every version a feed or version.json offers (Mac and Linux feeds can lag after a publish that stopped
 * part-way) and the version being published; a feed it cannot read means nothing is removed; DRY_RUN removes nothing.
 */
function testPruneR2(tmp: string): void {
  if (process.platform !== 'linux') return;
  const { spawnSync } = require('child_process');
  const script = path.join(__dirname, '..', '..', '.github', 'scripts', 'prune-r2.sh');
  const dir = fs.mkdtempSync(path.join(tmp, 'r2-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // Written in Node, so it needs nothing the distribution may lack (find is not in every container).
  fs.writeFileSync(path.join(bin, 'aws'), [
    `#!${process.execPath}`,
    "const fs = require('fs'), path = require('path');",
    "const B = process.env.FAKE_BUCKET, [, cmd, arg] = process.argv.slice(2), key = (arg || '').replace(/^s3:\\/\\/[^/]*\\/?/, '');",
    "const walk = (d, pre = '') => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name), pre + e.name + '/') : [pre + e.name]));",
    "if (cmd === 'ls') for (const k of walk(B).sort()) process.stdout.write(`2026-01-01 00:00:00 ${String(fs.statSync(path.join(B, k)).size).padStart(10)} ${k}\\n`);",
    "else if (cmd === 'cp') { if (key === process.env.FAIL_READ || !fs.existsSync(path.join(B, key))) process.exit(1); process.stdout.write(fs.readFileSync(path.join(B, key))); }",
    "else if (cmd === 'rm') fs.rmSync(path.join(B, key), { force: true });",
  ].join('\n') + '\n', { mode: 0o755 });
  const bucket = path.join(dir, 'bucket');
  const fill = (feeds: Record<string, string>) => {
    fs.rmSync(bucket, { recursive: true, force: true });
    for (const d of ['apt/dists', 'rpm']) fs.mkdirSync(path.join(bucket, d), { recursive: true });
    for (const v of ['0.19.5', '0.19.6', '0.20.0'])
      for (const f of [`MendKit-Setup-${v}.exe`, `MendKit-Setup-${v}.exe.blockmap`, `MendKit-${v}-arm64.dmg`, `MendKit-${v}-x86_64.AppImage`, `MendKit-Portable-${v}.exe`]) fs.writeFileSync(path.join(bucket, f), 'x'.repeat(100));
    for (const f of ['MendKit-Setup-latest.exe', 'MendKit-latest-arm64.dmg', 'apt/dists/Release', 'rpm/repomd.xml', 'mendkit-archive-keyring.gpg', 'KEY.asc']) fs.writeFileSync(path.join(bucket, f), 'x');
    for (const [f, v] of Object.entries(feeds)) fs.writeFileSync(path.join(bucket, f), f.endsWith('.json') ? `{\n  "version": "${v}"\n}\n` : `version: ${v}\npath: x\n`);
  };
  const run = (env: Record<string, string>) => {
    const r = spawnSync('bash', [script], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, FAKE_BUCKET: bucket, R2_ACCOUNT_ID: 'x', R2_BUCKET: 'b', KEEP: '1', ...env } });
    assert(r.status === 0, `prune-r2.sh failed: ${r.stdout}${r.stderr}`);
    return { out: `${r.stdout}${r.stderr}`, left: new Set(fs.readdirSync(bucket)) };
  };
  const fixed = ['MendKit-Setup-latest.exe', 'MendKit-latest-arm64.dmg', 'apt', 'rpm', 'mendkit-archive-keyring.gpg', 'KEY.asc', 'latest.yml', 'latest-mac.yml', 'latest-linux.yml', 'version.json'];
  // An earlier publish stopped after latest.yml: the Mac and Linux feeds still offer 0.19.6.
  const lagging = { 'latest.yml': '0.20.0', 'latest-mac.yml': '0.19.6', 'latest-linux.yml': '0.19.6', 'version.json': '0.19.6' };
  fill(lagging);
  const a = run({ VERSION: '0.20.1' });
  for (const f of fixed) assert(a.left.has(f), `prune-r2.sh removed ${f}`);
  assert(a.left.has('MendKit-0.19.6-arm64.dmg') && a.left.has('MendKit-0.19.6-x86_64.AppImage') && a.left.has('MendKit-Setup-0.20.0.exe'), `prune-r2.sh removed a version an update feed offers: ${[...a.left]}`);
  assert(!a.left.has('MendKit-Setup-0.19.5.exe') && !a.left.has('MendKit-0.19.5-arm64.dmg'), 'prune-r2.sh kept a version nothing offers');
  // A feed that cannot be read: nothing is removed, and the release goes on.
  fill(lagging);
  const b = run({ FAIL_READ: 'latest-mac.yml' });
  assert(b.left.has('MendKit-Setup-0.19.5.exe') && /nothing|no old versions are removed/i.test(b.out), `prune-r2.sh removed files although a feed could not be read: ${b.out}`);
  // DRY_RUN only says what it would do.
  fill(lagging);
  const c = run({ DRY_RUN: 'true' });
  assert(c.left.has('MendKit-Setup-0.19.5.exe') && /Dry run/.test(c.out), 'DRY_RUN removed files');
  // The version being published is kept even when it is older than another one in the bucket.
  fill({ 'latest.yml': '0.20.0', 'latest-mac.yml': '0.20.0', 'latest-linux.yml': '0.20.0', 'version.json': '0.20.0' });
  const d = run({ VERSION: '0.19.6' });
  assert(d.left.has('MendKit-Setup-0.19.6.exe') && !d.left.has('MendKit-Setup-0.19.5.exe'), 'prune-r2.sh removed the version being published');
  // An empty bucket (the first release) is not an error.
  fs.rmSync(bucket, { recursive: true, force: true });
  fs.mkdirSync(bucket);
  run({ VERSION: '0.20.0' });
  console.log('release bucket clean-up: fixed files, feeds, keys and repositories kept; every offered version and the one being published kept; unreadable feed and DRY_RUN remove nothing OK');
}

/**
 * Removing a tool with dnf or zypper: rpm's own test removal decides whether anything else would go with it,
 * so a package that needs one of the tool's libraries (not its name) stops the removal too.
 */
function testToolRemovalGuard(tmp: string): void {
  if (process.platform === 'win32') return;
  const { spawnSync } = require('child_process');
  const { toolCommand } = require('../engine/runner');
  const dir = fs.mkdtempSync(path.join(tmp, 'rpmguard-'));
  const log = path.join(dir, 'removed.log');
  const put = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // rpm -q --whatrequires only knows the package name: nothing asks for "smartmontools" by name here.
  put('rpm', `case "$1" in -q) echo "no package requires $3" ;; -e) [ -n "$FAKE_NEEDED" ] && { echo "error: Failed dependencies:"; printf '\\tlibsmart.so.7()(64bit) is needed by (installed) %s\\n' "$FAKE_NEEDED"; exit 1; } ;; esac; exit 0`);
  put('dnf', `echo "dnf $*" >> '${log}'`);
  put('zypper', `echo "zypper $*" >> '${log}'`);
  const tool = { id: 'smart', name: 'smartmontools', job: '', description: '', license: 'open-source', packages: { dnf: 'smartmontools', zypper: 'smartmontools' } };
  for (const m of ['dnf', 'zypper']) {
    const cmd = toolCommand(tool, 'remove', m);
    for (const needed of ['udisks2-smart-2.10-1.x86_64', '']) {
      fs.rmSync(log, { force: true });
      const r = spawnSync(cmd.exec, cmd.args, { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}`, FAKE_NEEDED: needed } });
      const removed = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
      if (needed) assert(!removed && r.status !== 0 && /MK_NEEDED_BY: .*udisks2-smart/.test(r.stdout), `${m}: removing a tool another package needs went ahead: ${removed} ${r.stdout}`);
      else assert(/remove|smartmontools/.test(removed) && r.status === 0, `${m}: removing a tool nothing needs did not run: ${r.stdout}${r.stderr}`);
    }
  }
  console.log('tool removal (dnf, zypper): a package that needs the tool\'s files or libraries stops the removal OK');
}

export async function bugHuntTests(defs: string, tmp: string): Promise<void> {
  const tests: [string, () => void | Promise<void>][] = [
    ['parsers', () => testParsers(defs)],
    ['windows languages', () => testWindowsLanguages(defs)],
    ['temp clean-up', () => testTempKeepsSelf(defs, tmp)],
    ['erase', () => testWipeGuards(tmp)],
    ['log', () => testLogFailure()],
    ['cancel', () => testActionCancel(tmp)],
    ['backup', () => testBackupKeeps(tmp)],
    ['migration', () => testMigrateKeeps(tmp)],
    ['names', () => testOddNames(tmp)],
    ['same size', () => testSameSizeDifferent(tmp)],
    ['remote audit', () => testRemoteLooseCopies(defs, tmp)],
    ['old kernels', () => testOldKernels(defs, tmp)],
    ['channel', () => testChannelClose()],
    ['root shell', () => testRootShellStops(tmp)],
    ['release bucket', () => testPruneR2(tmp)],
    ['tool removal', () => testToolRemovalGuard(tmp)],
  ];
  // MENDKIT_TEST_KEEP_GOING=1 runs every test and lists all the failures, instead of stopping at the first.
  const failed: string[] = [];
  for (const [name, run] of tests) {
    try {
      await run();
    } catch (err) {
      if (!process.env.MENDKIT_TEST_KEEP_GOING) throw err;
      failed.push(`${name}: ${(err as Error).message}`);
    }
  }
  if (failed.length) throw new Error(`${failed.length} failed:\n  ${failed.join('\n  ')}`);
}

if (require.main === module) {
  const defs = path.join(__dirname, '..', '..', 'definitions');
  bugHuntTests(defs, fs.mkdtempSync(path.join(os.tmpdir(), 'mk-bugs-'))).then(
    () => console.log('Bug hunt tests passed.'),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
