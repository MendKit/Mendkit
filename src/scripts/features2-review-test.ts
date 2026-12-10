/**
 * Tests added by the review of Hijacked settings, Drive encryption and the New build check: each guards one
 * bug found in review (REVIEW.md on the review branch). Run by features2-test (npm test).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Engine } from '../engine/runner';
import { Catalog, CommandDef } from '../engine/types';
import * as H from '../engine/hijack';
import * as E from '../engine/encryption';
import * as B from '../engine/newbuild';
import { WIN_BUILD } from '../main/newbuildprobe';
import { hostsFolderFact, macDhcp, nmDhcp, WIN_HIJACK } from '../main/hijackprobe';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`features2 review: ${msg}`);
};

function base(platform: H.HijackFacts['platform']): H.HijackFacts {
  return { platform, elevated: true, hostname: 'shop-pc', hosts: { file: '/etc/hosts', text: '127.0.0.1 localhost\n', admin: true }, proxies: [], envProxies: [], dns: [], defender: { exclusions: [], policyOff: [], running: true }, ifeo: [], winlogon: [], appinit: [], shortcuts: [], certs: [], wmi: [], ssh: [], cron: [], preload: [] };
}
const findings = (checks: H.CheckResult[], id: H.CheckId) => checks.find((c) => c.id === id)!.findings;
const regOps = (f: H.Finding | undefined) => (f?.fix as Extract<H.Fix, { kind: 'reg' }>).ops;

/** H1, M2: Userinit is put back to the userinit.exe of this Windows folder, and a fake userinit.exe is caught. */
function userinit(lists: H.HijackLists): void {
  const f = base('win32');
  f.systemRoot = 'D:\\Windows';
  const W = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon';
  const one = (v: string) => {
    f.winlogon = [{ hive: 'HKLM', key: W, name: 'Userinit', value: { v, t: 'String' } }];
    return findings(H.analyse(f, lists), 'winlogon').find((x) => x.id === 'winlogon:userinit');
  };
  must(!one('D:\\Windows\\system32\\userinit.exe,'), 'the normal Userinit of Windows on D: was flagged');
  must(!one('userinit.exe'), 'a bare userinit.exe was flagged');
  const added = one('D:\\Windows\\system32\\userinit.exe,C:\\ProgramData\\svc\\run.exe,');
  must(regOps(added)[0].to === 'D:\\Windows\\system32\\userinit.exe,', `Userinit on D: put back to ${regOps(added)[0].to}: the next sign-in would log straight off`);
  const replaced = one('C:\\ProgramData\\svc\\run.exe');
  must(regOps(replaced)[0].to === 'D:\\Windows\\system32\\userinit.exe,', `a replaced Userinit put back to ${regOps(replaced)[0].to}, not this Windows folder`);
  const fake = one('C:\\Users\\Public\\userinit.exe,');
  must(fake?.level === 'problem' && regOps(fake)[0].to === 'D:\\Windows\\system32\\userinit.exe,', 'a userinit.exe outside the Windows folder was accepted as normal');
  f.winlogon = [{ hive: 'HKLM', key: W, name: 'Shell', value: { v: 'D:\\Windows\\explorer.exe', t: 'String' } }];
  must(!findings(H.analyse(f, lists), 'winlogon').length, 'explorer.exe in the Windows folder on D: was flagged');
}

/** H5, M1: registry types are kept: DataBasePath is written expandable, an expandable redirect keeps its type. */
function regTypes(lists: H.HijackLists): void {
  const db = hostsFolderFact({ v: 'C:\\ProgramData\\evil', t: 'String' }, 'C:\\Windows', {});
  const op = regOps({ fix: db!.fix } as H.Finding)[0];
  must(op.t === 'String' && op.tt === 'ExpandString' && op.to === '%SystemRoot%\\System32\\drivers\\etc', `DataBasePath fix types wrong: ${JSON.stringify(op)}`);
  const apply = H.regScript([op], 'apply');
  const undo = H.regScript([op], 'undo');
  must(/pt='ExpandString'; p='%SystemRoot%/.test(apply) && /pt='String'; p='C:\\ProgramData\\evil'/.test(undo), 'DataBasePath is not written as REG_EXPAND_SZ, or the undo does not write the old type back');
  must(hostsFolderFact({ v: '%SystemRoot%\\System32\\drivers\\etc', t: 'ExpandString' }, 'D:\\Windows', {}) === null, 'the usual DataBasePath on a Windows on D: was flagged');
  const f = base('win32');
  f.ifeo = [{ key: 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\sethc.exe', exe: 'sethc.exe', name: 'Debugger', value: '%windir%\\system32\\cmd.exe', t: 'ExpandString' }];
  const io = regOps(findings(H.analyse(f, lists), 'ifeo')[0])[0];
  must(io.t === 'ExpandString' && io.from === '%windir%\\system32\\cmd.exe', `an expandable redirect is fixed with the wrong type or value: ${JSON.stringify(io)}`);
  f.ifeo = [{ key: 'k', exe: 'taskmgr.exe', name: 'Debugger', value: '"C:\\Program Files\\SystemInformer\\SystemInformer.exe"', t: 'String' }];
  const si = findings(H.analyse(f, lists), 'ifeo')[0];
  must(si.level === 'info' && !si.ticked, 'System Informer replacing Task Manager is ticked for removal');
  must(/Get-MkRegValue "\$base\\\$\(\$k\.PSChildName\)" 'Debugger'/.test(WIN_HIJACK) && !/GetValue\('Debugger'\)/.test(WIN_HIJACK), 'the probe reads Debugger expanded, so the fix never finds the same value');
}

/** M3: a registry fix that fails half-way puts back what it already wrote. */
function rollback(): void {
  const s = H.regScript([{ key: 'HKCU:\\x', name: 'A', t: 'DWord', from: 1, to: 0 }, { key: 'HKCU:\\x', name: 'B', t: 'String', from: 'b', to: null }], 'apply');
  must(/try \{ foreach \(\$o in \$ops\) \{ Set-MkValue \$o\.k \$o\.n \$o\.pt \$o\.p; \[void\]\$done\.Add\(\$o\) \} \} catch \{/.test(s) && /Set-MkValue \$o\.k \$o\.n \$o\.et \$o\.e/.test(s) && /'ROLLED_BACK'; exit 4/.test(s), 'a failed registry write does not put back the values already written');
}

/** M5, M6: what is ticked by default. */
function ticking(lists: H.HijackLists): void {
  const hf = H.hostsFindings('127.0.0.1 localhost\n203.0.113.5 intranet.example.com\n198.51.100.2 www.paypal.com\n', lists, { file: 'h', hostname: 'pc', admin: true });
  const other = hf.find((x) => x.id === 'hosts:other');
  must(other && other.level === 'attention' && !other.ticked && other.fix, 'a company name sent to its own server is ticked for removal');
  must(hf.find((x) => x.id === 'hosts:redirect')?.ticked, 'PayPal sent to another server is not ticked');
  const wp = H.hostsFindings('203.0.113.9 wpad wpad.lan\n127.0.0.1 wpad\n192.168.1.2 wpad.corp.example\n', lists, { file: 'h', hostname: 'pc', admin: true });
  must(wp.find((x) => x.id === 'hosts:redirect')?.items.join() === 'Line 1: 203.0.113.9 wpad wpad.lan' && wp.find((x) => x.id === 'hosts:redirect')?.ticked && wp.find((x) => x.id === 'hosts:local'), `wpad sent to a server on the internet is not a ticked problem: ${JSON.stringify(wp.map((x) => [x.id, x.items]))}`);
  const sf = base('win32');
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  sf.shortcuts = [
    { file: 'C:\\Users\\Ann\\Desktop\\Netflix.lnk', name: 'Netflix', target: chrome, args: 'https://www.netflix.com', admin: false },
    { file: 'C:\\Users\\Ann\\Desktop\\Ann - Chrome.lnk', name: 'Ann - Chrome', target: chrome, args: '--profile-directory="Profile 1" http://search.hijack.example.com', admin: false },
  ];
  const sc = findings(H.analyse(sf, lists), 'shortcuts').sort((a, b) => a.id.localeCompare(b.id));
  must(sc[0].level === 'attention' && !sc[0].ticked && sc[0].fix && sc[1].level === 'problem' && sc[1].ticked, `a shortcut the customer made for a site is ticked, or the browser's own is not: ${sc.map((x) => `${x.title}=${x.level}/${x.ticked}`)}`);
  const lf = base('linux');
  lf.shortcuts = [
    { file: '/home/a/.local/share/applications/gmail.desktop', name: 'Gmail', target: 'firefox', args: 'https://mail.google.com', admin: false },
    { file: '/home/a/.local/share/applications/firefox.desktop', name: 'Web', target: 'firefox', args: '%u http://evil.example.com', admin: false },
  ];
  const ls = findings(H.analyse(lf, lists), 'shortcuts').sort((a, b) => a.id.localeCompare(b.id));
  must(!ls[0].ticked && ls[0].level === 'attention' && ls[1].ticked && ls[1].level === 'problem', `Linux launcher ticking wrong: ${ls.map((x) => `${x.title}=${x.level}/${x.ticked}`)}`);
}

/** H2: DNS on a connection whose address is typed in by hand is never "put back to automatic". */
function staticDns(lists: H.HijackLists): void {
  const f = base('win32');
  f.dns = [{ id: 'Ethernet', where: 'Ethernet', manual: ['85.255.112.9'], auto: [], dhcp: false, fix: { kind: 'win-dns', alias: 'Ethernet', servers: ['85.255.112.9'] }, admin: true }];
  const d = findings(H.analyse(f, lists), 'dns')[0];
  must(d.level === 'problem' && !d.fix && !d.ticked && /typed in by hand/.test(d.message) && !/Put DNS back to automatic/.test(d.message), `DNS on a static address is offered for automatic: ${JSON.stringify(d)}`);
  must(macDhcp('DHCP Configuration\nIP address: 192.168.1.5\n') === true && macDhcp('Manual Configuration\nIP address: 10.0.0.5\n') === false && macDhcp('') === null, 'networksetup -getinfo read wrong');
  must(nmDhcp(true, false, 'manual', 'auto') === false && nmDhcp(true, false, 'auto', 'ignore') === true && nmDhcp(false, true, 'manual', 'auto') === true && nmDhcp(true, false) === null, 'NetworkManager method read wrong');
  must(/dhcp4 = \[string\]\(Get-NetIPInterface -InterfaceIndex \$a\.ifIndex -AddressFamily IPv4/.test(WIN_HIJACK), 'the Windows probe does not read whether the adapter gets its address automatically');
}

/** H4: a hosts fix built from an old scan does not touch a file that has changed since. */
async function staleHosts(lists: H.HijackLists, tmp: string, runOne: (s: CommandDef | ReturnType<typeof H.undoStep>) => Promise<{ status: string; friendly: { message: string } }>): Promise<void> {
  const hosts = path.join(tmp, 'hosts-stale');
  const scanned = '127.0.0.1 localhost\n203.0.113.7 www.paypal.com\n';
  fs.writeFileSync(hosts, scanned);
  const finding = H.hostsFindings(scanned, lists, { file: hosts, hostname: 'pc', admin: true }).find((x) => x.id === 'hosts:redirect')!;
  // After the scan, the customer adds a line at the top: line 2 is now their printer.
  const edited = '192.168.1.9 printer\n127.0.0.1 localhost\n203.0.113.7 www.paypal.com\n';
  fs.writeFileSync(hosts, edited);
  // Written in place: the same file (owner, permissions, Windows hidden and system marks), cut to the new length.
  const inPlace = path.join(tmp, 'in-place');
  fs.writeFileSync(inPlace, 'a much longer text than the next one\n');
  fs.chmodSync(inPlace, 0o640);
  const ino = fs.statSync(inPlace).ino;
  H.writeInPlace(inPlace, Buffer.from('short\n'));
  must(fs.readFileSync(inPlace, 'utf8') === 'short\n' && fs.statSync(inPlace).ino === ino && (fs.statSync(inPlace).mode & 0o777) === 0o640, 'the hosts file is not written in place');
  must(!/writeFileSync\(file, fs\.readFileSync\(put\)\)/.test(fs.readFileSync(path.join(__dirname, '..', 'engine', 'hijack.js'), 'utf8')), 'the Windows hosts step creates the file again (refused when it is hidden or system)');
  for (const platform of ['win32', 'linux']) {
    const r = await runOne(H.fixStep(platform, finding, 9, tmp).step);
    must(r.status !== 'ok' && /no longer what MendKit saw/.test(r.friendly.message) && fs.readFileSync(hosts, 'utf8') === edited, `${platform}: a hosts fix from an old scan changed the file: ${fs.readFileSync(hosts, 'utf8')}`);
  }
}

/** M7: the other fixes check the setting is still as scanned, and their undo that it is still as MendKit left it. */
async function stillAsScanned(tmp: string, runOne: (s: CommandDef | ReturnType<typeof H.undoStep>) => Promise<{ status: string; friendly: { message: string } }>): Promise<void> {
  if (process.platform === 'win32') return;
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const state = path.join(tmp, 'state');
  fs.mkdirSync(state, { recursive: true });
  const put = (name: string, script: string) => {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nS=${state}\n${script}\n`);
    fs.chmodSync(path.join(bin, name), 0o755);
  };
  // gsettings get/set on one key; nmcli -g dns and modify; networksetup DNS; kreadconfig/kwriteconfig.
  put('gsettings', `if [ "$1" = get ]; then printf "'%s'\\n" "$(cat $S/gmode)"; else printf '%s' "$4" > $S/gmode; fi`);
  put('nmcli', `case "$*" in *"-g ipv4.dns"*) cat $S/nm4 2>/dev/null; echo;; *"connection modify"*) shift 3; while [ $# -gt 1 ]; do [ "$1" = ipv4.dns ] && printf '%s' "$2" > $S/nm4; shift 2; done;; esac; exit 0`);
  put('networksetup', `case "$1" in -getdnsservers) if [ -s $S/mdns ]; then tr ' ' '\\n' < $S/mdns; else echo "There aren't any DNS Servers set on $2."; fi;; -setdnsservers) shift 2; if [ "$1" = empty ]; then : > $S/mdns; else echo "$*" > $S/mdns; fi;; esac`);
  put('dscacheutil', 'exit 0');
  put('killall', 'exit 0');
  put('kreadconfig6', `cat $S/kde`);
  put('kwriteconfig6', `eval "v=\\\${$#}"; printf '%s' "$v" > $S/kde`);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  const st = (n: string, v: string) => fs.writeFileSync(path.join(state, n), v);
  const rd = (n: string) => fs.readFileSync(path.join(state, n), 'utf8').trim();
  const f = (fix: H.Fix): H.Finding => ({ id: 'x', check: 'proxy', level: 'problem', title: 't', message: '', items: [], fix, admin: false, ticked: true });
  try {
    const cases: { what: string; fix: H.Fix; file: string; scanned: string; other: string; fixed: string }[] = [
      { what: 'GNOME proxy', fix: { kind: 'gsettings', schema: 'org.gnome.system.proxy', key: 'mode', from: 'manual', to: 'none' }, file: 'gmode', scanned: 'manual', other: 'auto', fixed: 'none' },
      { what: 'NetworkManager DNS', fix: { kind: 'nm-dns', uuid: 'u-1', name: 'Home', device: 'eth0', v4: { dns: '203.0.113.53', ignore: 'yes' } }, file: 'nm4', scanned: '203.0.113.53', other: '9.9.9.9', fixed: '' },
      { what: 'Mac DNS', fix: { kind: 'mac-dns', service: "Bob's Wi-Fi", servers: ['203.0.113.53', '203.0.113.54'] }, file: 'mdns', scanned: '203.0.113.53 203.0.113.54', other: '9.9.9.9', fixed: '' },
      { what: 'KDE proxy', fix: { kind: 'kde-proxy', tool: path.join(bin, 'kwriteconfig6'), from: '1', to: '0' }, file: 'kde', scanned: '1', other: '2', fixed: '0' },
    ];
    for (const c of cases) {
      // Changed after the scan: the fix leaves it alone.
      st(c.file, c.other);
      const { step, record } = H.fixStep('linux', f(c.fix), 0, tmp);
      const r1 = await runOne(step);
      must(r1.status !== 'ok' && /no longer what MendKit saw/.test(r1.friendly.message) && rd(c.file) === c.other, `${c.what}: the fix overwrote a setting changed after the scan (${rd(c.file)})`);
      // As scanned: fixed; changed again after the fix: the undo leaves it alone; as MendKit left it: put back.
      st(c.file, c.scanned);
      must((await runOne(step)).status === 'ok' && rd(c.file) === c.fixed, `${c.what}: the fix did not work (${rd(c.file)})`);
      st(c.file, c.other);
      const r2 = await runOne(H.undoStep(record));
      must(r2.status !== 'ok' && /changed again after MendKit/.test(r2.friendly.message) && rd(c.file) === c.other, `${c.what}: the undo overwrote a later change (${rd(c.file)})`);
      st(c.file, c.fixed);
      must((await runOne(H.undoStep(record))).status === 'ok' && rd(c.file).replace(/,/g, ' ') === c.scanned, `${c.what}: the undo did not put it back (${rd(c.file)})`);
    }
  } finally {
    process.env.PATH = oldPath;
  }
  const win = H.undoStep({ id: 'x', when: '', check: 'dns', title: 't', platform: 'win32', fix: { kind: 'win-dns', alias: 'Ethernet', servers: ['1.2.3.4'] } }) as CommandDef;
  must(/NOT_AS_MENDKIT_LEFT_IT: DNS servers'; exit 3/.test(win.args.join(' ')), 'the Windows DNS undo overwrites servers set after the fix');
}

/** H3, M4: the journal only drives undos MendKit's own fixes could have written; a broken file is kept aside. */
function journal(lists: H.HijackLists, tmp: string): void {
  const backupDir = path.join(tmp, 'jb');
  fs.mkdirSync(backupDir, { recursive: true });
  const home = path.join(tmp, 'home');
  const hostsFile = path.join(tmp, 'hosts-j');
  fs.writeFileSync(hostsFile, '203.0.113.7 www.paypal.com\n');
  const ctx: H.JournalContext = { platform: 'linux', backupDir, home, hostsFile };
  const good = H.fixStep('linux', H.hostsFindings('203.0.113.7 www.paypal.com\n', lists, { file: hostsFile, hostname: 'pc', admin: true })[0], 0, backupDir).record;
  must(H.validUndoRecord(good, ctx), 'a record MendKit wrote itself was refused');
  const launcher: H.UndoRecord = { id: '1', when: 'w', check: 'shortcuts', title: 't', platform: 'linux', fix: { kind: 'desktop-file', file: path.join(home, '.local', 'share', 'applications', 'firefox.desktop'), from: 'firefox x', to: 'firefox' }, backup: path.join(backupDir, 'launcher-1.desktop') };
  must(H.validUndoRecord(launcher, ctx), 'a launcher record was refused');
  const bad: [string, H.UndoRecord][] = [
    ['hosts record writing /etc/passwd', { ...good, fix: { kind: 'hosts', file: '/etc/passwd', lines: [0] } }],
    ['hosts copy from outside the backup folder', { ...good, backup: '/tmp/evil' }],
    ['KDE tool that is a shell command', { ...good, fix: { kind: 'kde-proxy', tool: 'rm -rf ~; kwriteconfig6', from: '1', to: '0' } }],
    ['gsettings schema with shell', { ...good, fix: { kind: 'gsettings', schema: 'x; rm -rf ~', key: 'mode', from: 'manual', to: 'none' } }],
    ['Defender type with PowerShell', { ...good, platform: 'linux', fix: { kind: 'defender', type: "Path 'x'; Remove-Item C:\\ -Recurse; #" as any, value: 'x' } }],
    ['registry key MendKit never changes', { ...good, fix: { kind: 'reg', ops: [{ key: 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\WinDefend', name: 'Start', t: 'DWord', from: 4, to: 3 }] } }],
    ['launcher outside the home folders', { ...launcher, fix: { ...(launcher.fix as any), file: '/usr/share/applications/firefox.desktop' } }],
    ['set-aside of another file', { ...good, fix: { kind: 'set-aside', file: path.join(home, '.bashrc') }, backup: path.join(home, '.bashrc.mendkit-aside-x') }],
    ['record from another system', { ...good, platform: 'win32' }],
  ];
  for (const [what, r] of bad) must(!H.validUndoRecord(r, ctx), `a tampered journal record was accepted: ${what}`);
  const winCtx: H.JournalContext = { platform: 'win32', backupDir: 'C:\\Users\\Ann\\AppData\\Roaming\\MendKit\\hijack-backups', home: 'C:\\Users\\Ann', hostsFile: 'C:\\Windows\\System32\\drivers\\etc\\hosts' };
  const reg: H.UndoRecord = { id: '2', when: 'w', check: 'ifeo', title: 't', platform: 'win32', fix: { kind: 'reg', ops: [{ key: 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\sethc.exe', name: 'Debugger', t: 'String', from: 'cmd.exe', to: null }] } };
  must(H.validUndoRecord(reg, winCtx) && H.validUndoRecord({ ...reg, fix: { kind: 'reg', ops: [{ key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Connections', name: 'DefaultConnectionSettings', t: 'Binary', from: 'AAAA', to: 'AAAB' }] } }, winCtx), 'a Windows registry record MendKit wrote was refused');
  must(H.undoDetails(reg)[0].includes('sethc.exe\\Debugger = cmd.exe'), 'the undo question does not say what is written back');
  // A broken journal is kept beside it, not overwritten by the next fix.
  const jf = path.join(tmp, 'hijack-undo.json');
  fs.writeFileSync(jf, '[{"id": "cut off');
  must(H.readUndoJournal(jf, ctx).length === 0 && !fs.existsSync(jf) && fs.readdirSync(tmp).some((n) => n.startsWith('hijack-undo.json.unreadable-')), 'an unreadable journal was not kept aside');
  H.writeUndoJournal(jf, [good, { ...good, id: 'x', fix: { kind: 'hosts', file: '/etc/passwd', lines: [0] } }]);
  must(H.readUndoJournal(jf, ctx).length === 1 && !fs.existsSync(`${jf}.writing`), 'the journal kept a tampered record, or left its temporary file');
}

/** E1-E4: where the key may be saved, the added key's ID, removing it by ID, btrfs on LUKS. */
function encryption(): void {
  must(E.saveKeyRefusal('C:', 'C:\\', null) && E.saveKeyRefusal('c:', 'C:\\', null), 'the key could be saved on the drive it unlocks');
  must(E.saveKeyRefusal('C:', 'D:\\', { encrypted: true, autoUnlock: true, system: false }), 'the key could be saved on a drive that only unlocks once C: is open');
  must(E.saveKeyRefusal('D:', 'C:\\', { encrypted: true, autoUnlock: false, system: true }), 'a data drive key could be saved on the encrypted Windows drive');
  must(!E.saveKeyRefusal('C:', 'E:\\', { encrypted: true, autoUnlock: false, system: false }) && !E.saveKeyRefusal('C:', 'E:\\', null) && !E.saveKeyRefusal('C:', '\\\\nas\\share\\', null), 'a USB stick or a network folder was refused');
  const w = E.keyIdWatcher();
  w.feed('...\r\nNEW_KEY_ID: {1234ABCD-00');
  w.feed('00-0000-0000-000000000000}\r\n');
  must(w.id() === '{1234ABCD-0000-0000-0000-000000000000}', 'the added key ID is lost when its line arrives in two pieces');
  const rm = E.removeAddedKeyCommand('E:', '{12345678-1234-1234-1234-123456789ABC}').args.join(' ');
  must(/Get-BitLockerVolume -ErrorAction Stop \| Where-Object/.test(rm) && /KEY_DRIVE_MISSING'; exit 3/.test(rm) && /-MountPoint \$v\.MountPoint/.test(rm) && /'RecoveryPassword'/.test(rm), 'removing the added key looks only at the drive letter it had, or could remove another kind of protector');
  const ls = JSON.stringify({ blockdevices: [{ name: 'nvme0n1p3', path: '/dev/nvme0n1p3', type: 'part', fstype: 'crypto_LUKS', children: [{ name: 'luks-1', path: '/dev/mapper/luks-1', type: 'crypt', fstype: 'btrfs', mountpoints: ['/home', '/'] }] }] });
  must(E.luksFromLsblk(ls)[0].mount === '/', 'a btrfs system drive on LUKS was not recognised');
  const vol = (o: Partial<E.WinVolume>): E.WinVolume => ({ mount: 'E:', type: 'Data', status: 'FullyEncrypted', protection: 'Off', percent: 100, method: 'XtsAes128', lock: 'Unlocked', autoUnlock: false, protectors: [{ type: 'RecoveryPassword', id: '{B}' }], suspendCount: 1, ...o });
  const titles = E.encryptionChecks({ platform: 'win32', elevated: true, win: { quick: [], volumes: [vol({}), vol({ mount: 'F:', protectors: [] })], backups: [], microsoftAccount: false, workAccount: false, domain: false } }).map((c) => c.title);
  must(!titles.some((t) => /::/.test(t)), `a drive title reads "E::": ${titles}`);
  const keyed = (type: string) => E.encryptionChecks({ platform: 'win32', elevated: true, win: { quick: [], volumes: [vol({ mount: 'D:', type, protection: 'On', suspendCount: null })], backups: [], microsoftAccount: false, workAccount: false, domain: false } }).flatMap((c) => c.actions);
  must(!keyed('Data').includes('suspend') && keyed('OperatingSystem').includes('suspend') && /NOT_WINDOWS_DRIVE'; exit 3/.test(E.suspendCommand('D:').args.join(' ')), 'a data drive can be "paused for one restart", which Windows only counts for the Windows drive');
  const probe = fs.readFileSync(path.join(__dirname, '..', 'main', 'encryptionprobe.js'), 'utf8');
  must(/MOUNTPOINTS/.test(probe), 'the probe asks lsblk for one mount point only');
}

/** N1-N6: Intel DDR5 channel names, wired links only, Linux driver wording, chassis over battery, built-in GPUs. */
function newBuild(): void {
  const stick = (slot: string, bank = 'BANK 0'): B.MemoryStick => ({ slot, bank, sizeGb: 16, speed: 4800, configured: 6000, part: 'CMK32GX5M2B6000C30', maker: 'Corsair' });
  const facts = (memory: B.MemoryStick[], o: Partial<B.BuildFacts> = {}): B.BuildFacts => ({ platform: 'win32', laptop: false, memory, slots: 4, gpus: [], disks: [], devices: [], firmware: null, secureBoot: null, tpm: null, virtualization: null, activated: null, links: [], ...o });
  const ch = (m: B.MemoryStick[]) => B.buildChecks(facts(m)).find((c) => c.id === 'memory-channels');
  must(ch([stick('Controller0-ChannelA-DIMM1'), stick('Controller1-ChannelA-DIMM1')])?.level !== 'attention', 'two DDR5 sticks on an Intel board, correctly in A2 and B2, are called single channel');
  const one = ch([stick('Controller0-ChannelA-DIMM0'), stick('Controller0-ChannelA-DIMM1')]);
  must(one?.level === 'attention' && !/0A/.test(one.title), `two DDR5 sticks on one Intel memory controller are not flagged in plain words: ${one?.title}`);
  must(ch([stick('DIMM 1', 'P0 CHANNEL A'), stick('DIMM 1', 'P0 CHANNEL B')])?.level !== 'attention' && B.channelOf('DIMM_A2') === 'A', 'AMD and older channel names broke');
  must(/NdisPhysicalMedium -eq 14/.test(WIN_BUILD) && !/NdisPhysicalMedium -ne 9/.test(WIN_BUILD), 'Bluetooth, mobile broadband or VPN adapters are judged as wired links');
  const lin = B.buildChecks(facts([], { platform: 'linux', gpus: [{ name: 'NVIDIA GA104', driver: '', vendor: '', error: 0, active: null, basic: true }] })).find((c) => c.id === 'graphics-driver');
  must(lin && !/Windows/.test(lin.message), 'the Linux graphics driver message talks about Windows');
  must(!B.isPortable([3], true) && B.isPortable([10], false) && B.isPortable([], true) && !B.isPortable([], false), 'a desktop with a UPS is treated as a laptop');
  must(B.GPU_VENDOR('Intel(R) Arc(TM) Graphics', 'Intel Corporation') === 'intel' && B.GPU_VENDOR('Intel(R) Arc(TM) A770 Graphics', 'Intel Corporation') === 'intel-arc' && B.GPU_VENDOR('AMD Radeon 780M Graphics', 'Advanced Micro Devices, Inc.') === 'amd-igpu' && B.GPU_VENDOR('AMD Radeon RX 7800 XT', 'Advanced Micro Devices, Inc.') === 'amd', 'built-in and separate graphics told apart wrongly');
  must(/UEFISecureBootEnabled/.test(WIN_BUILD) && /PNPClass='SecurityDevices'/.test(WIN_BUILD), 'Secure Boot and the TPM are not read without administrator rights');
}

/** G1-G3: the phone guides warn before steps that delete for good, and give only Google's own way past FRP. */
function guides(root: string): void {
  const g = new Map<string, string>((JSON.parse(fs.readFileSync(path.join(root, 'definitions', 'guides.json'), 'utf8')) as { id: string }[]).map((x) => [x.id, JSON.stringify(x)]));
  must(/Storage saver[^"]*deletes the originals/.test(g.get('phone-storage')!), 'Free up space in Google Photos has no warning about Storage saver backups');
  must(/Keep Messages[^"]*deletes every older message/.test(g.get('phone-storage')!), 'Keep Messages is suggested without saying it deletes older messages');
  must(!/24 hours|Your devices/.test(g.get('phone-reset')!), 'the reset guide gives a way past factory reset protection Google does not document');
}

/** M8: values with %windir% reach the command as they are (the engine expands %NAME% in other commands' arguments). */
async function literal(runOne: (s: CommandDef) => Promise<{ status: string }>, tmp: string): Promise<void> {
  const out = path.join(tmp, 'literal.txt');
  process.env.MK_REVIEW_VAR = 'expanded';
  try {
    const echo = (literalArgs: boolean): CommandDef => ({ id: 'echo', name: 'echo', description: '', exec: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh', args: process.platform === 'win32' ? ['/d', '/c', `echo %MK_REVIEW_VAR%> "${out}"`] : ['-c', `echo '%MK_REVIEW_VAR%' > '${out}'`], admin: false, literalArgs });
    await runOne(echo(false));
    const plain = fs.readFileSync(out, 'utf8').trim();
    if (process.platform !== 'win32') {
      await runOne(echo(true));
      must(plain === 'expanded' && fs.readFileSync(out, 'utf8').trim() === '%MK_REVIEW_VAR%', `literalArgs does not keep %NAME% as written (${plain}, ${fs.readFileSync(out, 'utf8')})`);
    }
  } finally {
    delete process.env.MK_REVIEW_VAR;
  }
  const f: H.Finding = { id: 'x', check: 'ifeo', level: 'problem', title: 't', message: '', items: [], admin: true, ticked: true, fix: { kind: 'reg', ops: [{ key: 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\sethc.exe', name: 'Debugger', t: 'ExpandString', from: '%windir%\\system32\\cmd.exe', to: null }] } };
  const { step, record } = H.fixStep('win32', f, 0, tmp);
  must((step as CommandDef).literalArgs && (H.undoStep(record) as CommandDef).literalArgs, 'registry fixes let the engine replace %windir% in the values before PowerShell sees them');
}

export async function features2ReviewTests(root: string): Promise<void> {
  const lists = H.loadHijackLists(path.join(root, 'definitions'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-f2r-'));
  const cat: Catalog = { platform: 'linux', manager: null, recipes: [], tools: [], commands: new Map() };
  const eng = new Engine(cat, path.join(tmp, 'logs'));
  const runOne = async (s: CommandDef | ReturnType<typeof H.undoStep>) => (await eng.runSteps('t', 't', 'command', [s], { elevated: true })).steps[0];
  try {
    userinit(lists);
    regTypes(lists);
    rollback();
    ticking(lists);
    staticDns(lists);
    await staleHosts(lists, tmp, runOne);
    await stillAsScanned(tmp, runOne);
    await literal(runOne as any, tmp);
    journal(lists, tmp);
    encryption();
    newBuild();
    guides(root);
    console.log('features2 review: Userinit on any drive, registry types kept, all-or-nothing registry fixes, default ticks, static DNS left alone, stale scans refused, undo checks, journal validated; recovery key saved only where it can be read, added key found by ID; DDR5 channels, wired links, built-in graphics and chassis judged; phone guides warn before deleting OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
