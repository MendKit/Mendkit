import * as fs from 'fs';
import * as https from 'https';
import * as path from 'path';
import { loadCatalog, PLATFORMS } from '../engine/catalog';
import { coverage, exitCodeLabel, explainCode, explainFailure, explainInstallerCode, HRESULTS, INSTALLER_CODES, PHRASES, PROGRAM_EXIT_CODES, SHELL_EXIT_CODES, toHex, toSigned, WIN32_CODES, WINGET_CODES, withReason } from '../engine/failures';
import { friendlyFor, toolCommand } from '../engine/runner';
import { appUpdateCommands } from '../engine/appupdates';
import { CommandDef } from '../engine/types';

/**
 * Tests for the shared list of well-known failures (src/engine/failures.ts) and the way the runner uses it.
 * Run on its own with `node dist/scripts/failures-test.js`, or with `--live` to also compare the winget codes
 * with the copy of returnCodes.md that is on github.com/microsoft/winget-cli today.
 */

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

const UPSTREAM = 'https://raw.githubusercontent.com/microsoft/winget-cli/master/doc/windows/package-manager/winget/returnCodes.md';

/** Rows of winget's returnCodes.md: | 0x8A150001 | -1978335231 | SYMBOL | Description | */
export function parseReturnCodes(md: string): { hex: string; decimal: number; symbol: string; description: string }[] {
  const rows = [];
  for (const line of md.split(/\r?\n/)) {
    const m = /^\|\s*(0x[0-9A-Fa-f]{8})\s*\|\s*(-?\d+)\s*\|\s*([A-Z0-9_]+)\s*\|\s*(.*?)\s*\|\s*$/.exec(line);
    if (m) rows.push({ hex: m[1].toUpperCase().replace('0X', '0x'), decimal: Number(m[2]), symbol: m[3], description: m[4] });
  }
  return rows;
}

function compareWithUpstream(md: string, where: string): number {
  const up = parseReturnCodes(md);
  assert(up.length >= 180, `${where}: only ${up.length} winget codes could be read; the file's layout has changed`);
  const mine = new Map(WINGET_CODES.map((c) => [c.hex, c]));
  assert(mine.size === WINGET_CODES.length, 'a winget code is listed twice');
  const upByHex = new Map(up.map((r) => [r.hex, r]));
  const problems: string[] = [];
  for (const r of up) {
    const c = mine.get(r.hex);
    if (!c) problems.push(`${r.hex} ${r.symbol} is in ${where} but has no explanation`);
    else if (c.symbol !== r.symbol) problems.push(`${r.hex} is ${r.symbol} in ${where} but ${c.symbol} here`);
    if (toSigned(parseInt(r.hex, 16)) !== r.decimal) problems.push(`${r.hex}: ${where} gives ${r.decimal}, which is not the same number`);
  }
  for (const c of WINGET_CODES) if (!upByHex.has(c.hex)) problems.push(`${c.hex} ${c.symbol} is explained here but is not in ${where}`);
  assert(!problems.length, `winget codes do not match ${where}:\n  ${problems.join('\n  ')}`);
  return up.length;
}

function fetchText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { 'User-Agent': 'mendkit-tests' } }, (res) => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve(body));
      })
      .on('error', reject)
      .setTimeout(30000, function (this: import('http').ClientRequest) {
        this.destroy(new Error('timed out'));
      });
  });
}

/** The writing rules every message follows. Returns what is wrong with it, or nothing. */
export function styleFault(message: string): string | null {
  if (!message.trim()) return 'is empty';
  // "winget" is a name that is written in small letters.
  if (!/^(["']?[A-Z]|winget\b|macOS\b)/.test(message)) return 'does not start with a capital letter';
  if (!/[.)]$/.test(message)) return 'does not end with a full stop';
  if (message.includes('!')) return 'has an exclamation mark';
  if (message.length > 380) return `is ${message.length} characters long`;
  if (/\bplease\b|\boops\b|\bsorry\b|\bsimply\b|\bjust (run|click|restart)\b/i.test(message)) return 'has filler or apology words';
  if (/\byou (failed|forgot|did not|didn't|entered the wrong|typed the wrong|should have)\b|\byour (fault|mistake|error)\b/i.test(message)) return 'blames the person';
  // Never a routine fix: uninstalling, formatting, erasing or deleting someone's data.
  const risky = message.replace(/Do not format it\./g, '').replace(/It is not uninstalled/g, '');
  if (/\buninstall(ing)? (it|the app|and)\b|\bremove (it|the app) and (re)?install\b|\b(re)?format (it|the|this|your)\b|\b(erase|wipe) (it|the|this|your)\b|\bfactory reset\b|\bdelete (your|the|all|these|those) (files|data|documents|photos|profile|account)\b|\bclean install\b|\breset this PC\b/i.test(risky)) return 'suggests uninstalling, formatting or deleting data';
  if (/\b(HRESULT|stderr|stdout|null|undefined|exception|errno|syscall|stack trace)\b/.test(message)) return 'has jargon';
  return null;
}

export async function testFailures(root: string, live = false): Promise<void> {
  const defs = path.join(root, 'definitions');

  // --- 1. Signed and unsigned: 2316632070 == 0x8A150006 == -1978335226 ---
  assert(toHex(2316632070) === '0x8A150006' && toHex(-1978335226) === '0x8A150006', 'exit code not turned into hex');
  assert(toSigned(2316632070) === -1978335226 && toSigned(-1978335226) === -1978335226, 'exit code not turned into a signed number');
  assert(toHex(5) === '0x00000005' && toHex(0) === '0x00000000', 'small codes not padded');
  const unsigned = explainFailure('', 2316632070);
  const signed = explainFailure('', -1978335226);
  assert(unsigned && signed && unsigned.message === signed.message && unsigned.key === '0x8A150006', 'signed and unsigned exit codes are not read as the same code');
  assert(explainCode(2316632070)?.message === explainCode('-1978335226')?.message && explainCode('0x8a150006')?.key === '0x8A150006', 'explainCode does not accept every way of writing a code');
  assert(exitCodeLabel(2316632070) === 'Exit code 2316632070 (0x8A150006)' && exitCodeLabel(-1978335226) === 'Exit code -1978335226 (0x8A150006)' && exitCodeLabel(1) === 'Exit code 1', 'exit code label wrong');
  // Every winget code is found from its signed and its unsigned exit code.
  for (const c of WINGET_CODES) {
    const n = parseInt(c.hex, 16);
    for (const code of [n, toSigned(n)]) {
      const e = explainFailure('', code);
      assert(e && e.message === c.message, `${c.symbol}: exit code ${code} is not explained`);
    }
  }

  // --- 2. Codes written in the output ---
  const inText = (out: string, code: number | null = 1) => explainFailure(out, code);
  assert(inText('An unexpected error occurred while executing the command:\n0x80072ee7 : unknown error')?.key === '0x80072EE7', 'lower-case hex in the output is not read');
  assert(inText('Download request status is not success.\n0x80190194 : Not found (404).')?.key === '0x80190194', '404 code not read');
  assert(inText('winget exited with -1978335215')?.key === '0x8A150011', 'a signed code written in the output is not read');
  assert(inText('code 2316632081 returned')?.key === '0x8A150011', 'an unsigned code written in the output is not read');
  assert(inText('ERROR: Signature Update failed with hr=80070652')?.key === '0x80070652', 'a code written as hr= is not read');
  assert(/Another installation is running/.test(inText('failed 0x80070652')?.message ?? ''), '0x8007nnnn is not read as a Windows error number');
  // The last code printed is the one that ended the step.
  assert(inText('0x80072EE7 first\nthen a retry\n0x80070070 at the end')?.key === '0x80070070', 'the last code printed should win');
  // An unknown code is left alone instead of guessed at.
  assert(inText('0xDEADBEEF') === null && explainFailure('', 0xdeadbeef | 0) === null, 'an unknown code was explained');
  // Ordinary numbers are not mistaken for codes.
  assert(inText('Copied 2316639999 files, 3000000000 bytes; version 1.2316632070.1 build x2316632070') === null, 'ordinary numbers were read as error codes');
  for (const hex of ['0x80070005', '0x80070020', '0x80070070', '0x800F081F', '0x80072EE7', '0x80072EFD', '0x80072F8F', '0x80190194', '0x80004004']) {
    const viaText = inText(`Failed: ${hex}`);
    const viaExit = explainFailure('', parseInt(hex, 16));
    assert(viaText && viaExit && viaText.message === viaExit.message, `${hex} is not explained`);
  }
  assert(/refused access/.test(explainCode('0x80070005')!.message) && /in use/.test(explainCode('0x80070020')!.message) && /drive is full/.test(explainCode('0x80070070')!.message), 'access, in-use and disk-full codes say the wrong thing');
  assert(/date and time/.test(explainCode('0x80072F8F')!.message) && /no longer on the server/.test(explainCode('0x80190194')!.message), 'clock and 404 codes say the wrong thing');

  // --- 3. Installer exit codes inside winget's output ---
  for (const code of [1602, 1603, 1605, 1618, 1619, 1620, 1625, 1633, 1638, 1639, 1641, 3010]) {
    const e = explainFailure(`Starting package install...\nInstaller failed with exit code: ${code}\n`, 2316632070);
    assert(e && e.key === `installer exit ${code}` && e.message === WIN32_CODES[code].message, `installer exit code ${code} is not explained`);
  }
  assert(explainFailure('Installer failed with exit code: 3010', 1)?.level === 'attention' && explainFailure('Installer failed with exit code: 1641', 1)?.level === 'attention', 'a restart being needed is not a fault');
  assert(/restart/i.test(explainInstallerCode('3010')!.message) && /cancelled/.test(explainInstallerCode('1602')!.message) && /Another installation/.test(explainInstallerCode('1618')!.message), 'installer codes say the wrong thing');
  for (const code of Object.keys(INSTALLER_CODES)) assert(explainInstallerCode(code)?.message === INSTALLER_CODES[Number(code)].message, `NSIS/Inno code ${code} not explained`);
  // The installer's own code says more than winget's "the installer failed", so it wins.
  const both = explainFailure('Installer failed with exit code: 1603', -1978335226);
  assert(both?.key === 'installer exit 1603' && both.message !== unsigned.message, "the installer's own code should win over winget's general one");
  // Codes written as hex or as a large number are decoded the same way.
  assert(explainInstallerCode('0x80070005')?.message === WIN32_CODES[5].message && explainInstallerCode('2147942405')?.message === WIN32_CODES[5].message && explainInstallerCode('-2147024891')?.message === WIN32_CODES[5].message, 'an installer code written as a Windows error code is not decoded');
  // A code nobody knows still gets a next step, with the number kept for the maker's support.
  const odd = explainFailure('Installer failed with exit code: 4711', 1);
  assert(odd && /4711/.test(odd.message) && /maker's website/.test(odd.message), 'an unknown installer code gets no advice');
  assert(explainFailure('Uninstall failed with exit code: 1605', 1)?.key === 'installer exit 1605', 'an uninstaller code is not read');

  // --- 4. Phrases, one real sample for each kind of failure ---
  const samples: [string, string, NodeJS.Platform?][] = [
    ['Stopped: no result after 20 minutes.', 'timeout'],
    ["The term 'winget.exe' is not recognized as the name of a cmdlet", 'winget-missing'],
    ['No package found matching input criteria.', 'winget-no-package'],
    ['Failed when searching source: winget', 'winget-source'],
    ['Installer hash does not match; this cannot be overridden when running as admin', 'winget-hash'],
    ['A newer version was found, but the install technology is different from the current version installed.', 'winget-technology'],
    ['Deployment Image Servicing and Management tool\n\nError: 0x800f081f\n\nThe source files could not be found.', '0x800F081F'],
    ['Deployment Image Servicing and Management tool\nVersion: 10.0\n\nError: 87\n\nThe cleanup-image option is unknown.', 'error 87'],
    ['Deployment Image Servicing and Management tool\n\nError: 740\n\nElevated permissions are required to run DISM.', 'error 740'],
    ['System error 5 has occurred.\n\nAccess is denied.', 'error 5'],
    ['Windows Resource Protection could not perform the requested operation.', 'sfc-blocked'],
    ['Windows Resource Protection could not start the repair service.', 'sfc-service'],
    ['There is a system repair pending which requires reboot to complete.', 'dism-pending'],
    ['The type of the file system is RAW.\nCHKDSK is not available for RAW drives.', 'chkdsk-raw'],
    ['Cannot open volume for direct access.', 'chkdsk-in-use'],
    ['Windows has found problems and some were fixed online; the remaining problems must be fixed offline. Please run "chkdsk /spotfix" to fix the issues.', 'chkdsk-queued'],
    ['The requested operation requires elevation.', 'win-elevation'],
    ['The process cannot access the file because it is being used by another process.', 'win-in-use'],
    ['There is not enough space on the disk.', 'win-disk-full'],
    ['File C:\\x.ps1 cannot be loaded because running scripts is disabled on this system.', 'ps-policy'],
    ['Checkpoint-Computer : A new system restore point cannot be created because one has already been created within the past 1440 minutes.', 'restore-point-recent'],
    ['Error: The following directories are not writable by your user:\n/opt/homebrew/share/zsh', 'brew-not-writable', 'darwin'],
    ['sudo: a terminal is required to read the password; either use the -S option', 'brew-password', 'darwin'],
    ['xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun', 'brew-clt', 'darwin'],
    ['Error: homebrew-core is a shallow clone.', 'brew-tap', 'darwin'],
    ['Error: Cask \'nosuch\' is unavailable: No Cask with this name exists.', 'brew-unavailable', 'darwin'],
    ['Error: It seems there is already an App at \'/Applications/Firefox.app\'.', 'brew-app-exists', 'darwin'],
    ['Error: Another active Homebrew update process is already in progress.', 'brew-lock', 'darwin'],
    ['"Example.app" is damaged and can\'t be opened. You should move it to the Trash.', 'mac-quarantine', 'darwin'],
    ['xattr: [Errno 1] Operation not permitted: \'/Applications/Example.app\' com.apple.quarantine', 'mac-quarantine', 'darwin'],
    ['rm: /Users/a/Library/Mail/x: Operation not permitted', 'mac-fda', 'darwin'],
    ["Can't connect to the Apple Software Update server", 'mac-update-server', 'darwin'],
    ['Error: No destinations configured', 'tmutil-destination', 'darwin'],
    ['E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1234 (unattended-upgr)', 'apt-lock', 'linux'],
    ["E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a' to correct the problem.", 'apt-interrupted', 'linux'],
    ['E: Unmet dependencies. Try \'apt --fix-broken install\' with no packages', 'apt-broken', 'linux'],
    ['W: GPG error: https://example.org stable InRelease: The following signatures couldn\'t be verified because the public key is not available: NO_PUBKEY 1234', 'apt-key', 'linux'],
    ["E: The repository 'http://ppa.example jammy Release' does not have a Release file.", 'apt-source-gone', 'linux'],
    ['E: Unable to locate package nosuch', 'apt-no-package', 'linux'],
    ["Err:1 http://archive.ubuntu.com noble InRelease\n  Temporary failure resolving 'archive.ubuntu.com'", 'apt-net', 'linux'],
    ["E: You don't have enough free space in /var/cache/apt/archives/.", 'apt-space', 'linux'],
    ['gzip: stdout: No space left on device\nupdate-initramfs: failed for /boot/initrd.img-6.8.0-31-generic', 'disk-full', 'linux'],
    ['E: Release file for http://x/InRelease is not valid yet (invalid for another 3h). Updates for this repository will not be applied.', 'apt-clock', 'linux'],
    ['Error: Failed to download metadata for repo \'fedora\': Cannot download repomd.xml', 'dnf-net', 'linux'],
    ['Error: GPG check FAILED', 'dnf-key', 'linux'],
    ['Waiting for process with pid 4321 to finish.', 'dnf-lock', 'linux'],
    ['Error: \n Problem: conflicting requests\n  - nothing provides libfoo.so needed by bar', 'dnf-conflict', 'linux'],
    ['Error: Unable to find a match: nosuch', 'dnf-no-package', 'linux'],
    ['Error: Transaction test error:\n  installing package kernel needs 20MB more space on the /boot filesystem', 'dnf-conflict', 'linux'],
    ['error: failed to init transaction (unable to lock database)\nerror: could not lock database: File exists\n  if you\'re sure a package manager is not already running, you can remove /var/lib/pacman/db.lck', 'pacman-lock', 'linux'],
    ['error: firefox: signature from "Someone <a@b.c>" is unknown trust', 'pacman-key', 'linux'],
    ['error: failed to synchronize all databases (unable to connect)', 'pacman-net', 'linux'],
    ['error: target not found: nosuch', 'pacman-no-package', 'linux'],
    ['error: failed to commit transaction (conflicting files)\nfoo: /usr/bin/foo exists in filesystem', 'pacman-conflict', 'linux'],
    ['System management is locked by the application with pid 999 (zypper).', 'zypper-lock', 'linux'],
    ['error: No remote refs found for \'flathub\'', 'flatpak-remote', 'linux'],
    ['error: Nothing matches org.example.App in remote flathub', 'flatpak-no-app', 'linux'],
    ['error: GPG signatures found, but none are in trusted keyring', 'flatpak-key', 'linux'],
    ['error: cannot refresh "firefox": snap "firefox" has running apps (firefox)', 'snap-busy', 'linux'],
    ['E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), are you root?', 'apt-lock', 'linux'],
    ['dnf: This command has to be run with superuser privileges (under the root user on most systems).', 'linux-root', 'linux'],
    ['Error executing command as another user: Request dismissed', 'auth-dismissed', 'linux'],
    ['sudo: 3 incorrect password attempts', 'auth-failed', 'linux'],
    ['First run mode (config file not found)\nSelect backup device', 'timeshift-setup', 'linux'],
    ['cp: error writing \'/mnt/x\': No space left on device', 'disk-full', 'linux'],
    ['touch: cannot touch \'/x\': Read-only file system', 'read-only', 'linux'],
    ['cp: error reading \'/mnt/a\': Input/output error', 'io-error', 'linux'],
    ['umount: /mnt/x: target is busy.', 'busy', 'linux'],
    ['curl: (6) Could not resolve host: example.org', 'network', 'linux'],
    ['curl: (60) SSL certificate problem: certificate is not yet valid', 'cert-clock', 'linux'],
    ['Error: connect ETIMEDOUT 1.2.3.4:443', 'timed-out', 'linux'],
    ['rm: cannot remove \'/x\': Permission denied', 'permission', 'linux'],
    ["Error: EACCES: permission denied, open '/x'", 'permission', 'linux'],
    ['Remove-Item : Access to the path \'C:\\x\' is denied.', 'access-denied-win', 'win32'],
    ['sh: 1: nosuch: command not found', 'not-found', 'linux'],
    ["'nosuch' is not recognized as an internal or external command", 'not-found', 'win32'],
    ['MK_NOT_ADMIN', 'not-admin', 'win32'],
  ];
  for (const [out, key, platform] of samples) {
    const e = explainFailure(out, 1, { platform: platform ?? 'win32' });
    assert(e?.key === key, `"${out.slice(0, 70)}" was read as ${e?.key ?? 'nothing'}, not ${key}`);
  }
  const seen = new Set(samples.map((x) => x[1]));
  const areas = ['winget-', 'dism-', 'sfc-', 'chkdsk-', 'brew-', 'mac-', 'apt-', 'dnf-', 'pacman-', 'zypper-', 'flatpak-', 'snap-', 'permission', 'disk-full', 'timed-out', 'not-found'];
  for (const a of areas) assert([...seen].some((k) => k.startsWith(a)), `no sample tests the ${a} phrases`);
  assert(explainFailure('Operation not permitted', 1, { platform: 'linux' })?.key === 'permission', 'a macOS-only phrase was used on Linux');
  assert(/20 minutes/.test(explainFailure('Stopped: no result after 20 minutes.', null)!.message), '$1 is not filled in');
  assert(explainFailure('Everything went well.\nDone.', 1) === null && explainFailure('', 1) === null && explainFailure('', null) === null, 'a failure with nothing recognisable was explained');

  // --- 5. Exit codes that belong to one program ---
  assert(explainFailure('', 7, { exec: 'zypper', args: ['--non-interactive', 'update'], platform: 'linux' })?.key === 'exit 7', 'zypper exit code not read');
  assert(explainFailure('', 7, { exec: 'env', args: ['LANG=C', 'zypper', 'update'], platform: 'linux' })?.key === 'exit 7', 'zypper behind env not recognised');
  assert(explainFailure('', 7, { exec: 'apt-get', args: ['update'], platform: 'linux' }) === null, "zypper's code used for another program");
  assert(explainFailure('', 3, { exec: 'chkdsk.exe', args: ['C:', '/scan'], platform: 'win32' })?.key === 'exit 3', 'chkdsk exit code not read');
  assert(explainFailure('', 1618, { exec: 'C:\\Windows\\System32\\msiexec.exe', platform: 'win32' })?.message === WIN32_CODES[1618].message && explainFailure('', 87, { exec: 'DISM.exe', platform: 'win32' })?.key === 'exit 87', 'msiexec and DISM exit codes not read as Windows error numbers');
  assert(explainFailure('', 5, { exec: 'powershell.exe', platform: 'win32' }) === null, 'a small exit code from a script was read as a Windows error number');
  assert(explainFailure('', 137, { exec: 'sh', platform: 'linux' })?.key === 'exit 137' && explainFailure('', 137, { exec: 'powershell.exe', platform: 'win32' }) === null, 'shell exit codes not kept to Unix');

  // --- 6. winget codes match microsoft/winget-cli's returnCodes.md ---
  const count = compareWithUpstream(fs.readFileSync(path.join(root, 'test', 'fixtures', 'winget-returnCodes.md'), 'utf8'), 'the saved returnCodes.md');
  let liveNote = '';
  if (live) {
    let md: string | null = null;
    try {
      md = await fetchText(UPSTREAM);
    } catch (err) {
      console.log(`::warning::winget's returnCodes.md could not be downloaded (${(err as Error).message}); compared with the saved copy only`);
    }
    if (md !== null) {
      compareWithUpstream(md, "today's returnCodes.md on GitHub");
      liveNote = ' and with the copy on GitHub today';
    }
  }

  // --- 7. Every message follows the writing rules ---
  const all: [string, string][] = [
    ...WINGET_CODES.map((c): [string, string] => [c.symbol, c.message]),
    ...Object.entries(WIN32_CODES).map(([k, v]): [string, string] => [`Windows error ${k}`, v.message]),
    ...Object.entries(INSTALLER_CODES).map(([k, v]): [string, string] => [`installer code ${k}`, v.message]),
    ...Object.entries(HRESULTS).map(([k, v]): [string, string] => [k, v.message]),
    ...Object.entries(PROGRAM_EXIT_CODES).flatMap(([prog, t]) => Object.entries(t).map(([k, v]): [string, string] => [`${prog} exit ${k}`, v.message])),
    ...Object.entries(SHELL_EXIT_CODES).map(([k, v]): [string, string] => [`exit ${k}`, v.message]),
    ...PHRASES.map((ph): [string, string] => [ph.key, ph.message.replace(/\$\d/g, 'x')]),
    ['unknown installer code', explainInstallerCode('4711')!.message],
  ];
  for (const [name, message] of all) {
    const fault = styleFault(message);
    assert(!fault, `The message for ${name} ${fault}: ${message}`);
  }
  assert(new Set(PHRASES.map((ph) => ph.key)).size === PHRASES.length, 'two phrases share a key');
  for (const k of Object.keys(HRESULTS)) assert(/^0x[0-9A-F]{8}$/.test(k), `${k} is not written as 0x and eight capital hex digits`);
  for (const c of WINGET_CODES) assert(/^0x[0-9A-F]{8}$/.test(c.hex), `${c.hex} is not written as 0x and eight capital hex digits`);

  // --- 8. The runner: a step's own notes win, then the shared list, then the step's own "problem" line ---
  const def: CommandDef = {
    id: 't', name: 'T', description: '', exec: 'powershell.exe', args: [], admin: false,
    friendly: { title: 'Firefox', ok: 'Firefox was installed.', problem: 'Firefox could not be installed. The log has more.', notes: [{ pattern: 'MK_GONE', level: 'attention', message: 'Specific note.' }] },
  };
  const f1 = friendlyFor(def, 'failed', 'Installer failed with exit code: 1618', 2316632070);
  assert(f1.level === 'attention' && f1.message === `Firefox could not be installed. ${WIN32_CODES[1618].message}`, `the shared explanation is not shown: ${f1.message}`);
  assert(friendlyFor(def, 'failed', 'MK_GONE\n0x80190194', 1).message === 'Specific note.', "the step's own note should win");
  assert(friendlyFor(def, 'failed', 'nothing recognisable', 1).message === def.friendly!.problem && friendlyFor(def, 'failed', 'nothing recognisable', 1).level === 'problem', "the step's own problem line should be kept when nothing is recognised");
  assert(friendlyFor(def, 'ok', 'warning 0x80070005 was ignored', 0).message === 'Firefox was installed.', 'a step that worked must not be explained as a failure');
  assert(friendlyFor(def, 'failed', '', -1978335226).message === friendlyFor(def, 'failed', '', 2316632070).message, 'signed and unsigned exit codes give different results');
  assert(friendlyFor(def, 'needs-admin', '0x80070005', null).level === 'skipped' && friendlyFor(def, 'cancelled', '0x80070005', null).level === 'skipped', 'skipped and cancelled steps must stay as they are');
  assert(withReason('X could not be installed. More.', { message: 'Why.', level: 'problem', key: 'k' }) === 'X could not be installed. Why.' && withReason('No full stop', { message: 'Why.', level: 'problem', key: 'k' }) === 'No full stop Why.', 'the lead sentence is not picked out');

  // Real commands: the install and update wrappers and a few definitions.
  const tool = { id: 'x', name: 'Example', job: '', description: '', license: 'free' as const, packages: { winget: 'Vendor.Example', apt: 'example', brew: 'cask:example', zypper: 'example' } };
  const install = toolCommand(tool, 'install', 'winget');
  const before = 'Example could not be installed.';
  const shown = friendlyFor(install, 'failed', 'Found Example [Vendor.Example]\nInstaller failed with exit code: 1603', 2316632070);
  assert(shown.message.startsWith(before) && shown.message.length > before.length + 40 && /restart the computer/i.test(shown.message), `a failed install still shows a bare line: ${shown.message}`);
  assert(/drive is full/.test(friendlyFor(install, 'failed', '', 0x8a150105 | 0).message), 'winget disk-full code not explained for an install');
  assert(/already installed/.test(friendlyFor(install, 'failed', 'Found an existing package already installed.', 0x8a150061 | 0).message), "the install's own already-installed note should still win");
  assert(/Another program is installing/.test(friendlyFor(toolCommand(tool, 'install', 'apt'), 'failed', 'E: Could not get lock /var/lib/dpkg/lock-frontend', 100).message), 'apt lock not explained for an install');
  assert(/password/.test(friendlyFor(toolCommand(tool, 'install', 'brew'), 'failed', 'sudo: a terminal is required to read the password', 1).message), 'brew password prompt not explained for an install');
  assert(friendlyFor(toolCommand(tool, 'remove', 'winget'), 'failed', 'No installed package found matching input criteria.', 0x8a150014 | 0).level === 'good', 'removing something that is not installed is not a fault');
  const update = appUpdateCommands('win32', [{ id: 'Vendor.Example', name: 'Example', current: '1', available: '2' }])[0];
  assert(/Example is open/.test(friendlyFor(update, 'failed', 'MK_IN_USE\nMK_NOT_ADMIN', 0x8a150101 | 0).message), "the update's own notes should still win");
  assert(/date and time/.test(friendlyFor(update, 'failed', '0x80072f8f : unknown error\nMK_NOT_ADMIN', 0x80072f8f | 0).message), 'a known code should be explained before guessing at administrator rights');
  assert(/administrator rights/.test(friendlyFor(update, 'failed', 'Something odd happened\nMK_NOT_ADMIN', 1).message) && friendlyFor(update, 'failed', 'Something odd happened\nMK_NOT_ADMIN', 1).level === 'attention', 'the administrator hint was lost');

  // --- 9. Catalog validation still passes, and every note in every definition is well formed ---
  let notes = 0;
  for (const plat of PLATFORMS) {
    const c = loadCatalog(defs, plat, () => true);
    for (const cmd of c.commands.values()) {
      assert(cmd.friendly?.problem, `${plat} ${cmd.id} has no problem line`);
      for (const n of cmd.friendly?.notes ?? []) {
        notes++;
        new RegExp(n.pattern, 'i');
        assert(['good', 'info', 'attention', 'problem'].includes(n.level), `${plat} ${cmd.id}: bad level ${n.level}`);
        const fault = styleFault(n.message.replace(/\$\d/g, 'x'));
        // Older notes are allowed their length and wording; nothing may ever suggest uninstalling or erasing.
        assert(!fault || !/suggests|exclamation|is empty/.test(fault), `${plat} ${cmd.id}: the note for "${n.pattern}" ${fault}: ${n.message}`);
      }
    }
    const get = (id: string) => c.commands.get(id)!;
    if (plat === 'win32') {
      assert(friendlyFor(get('driver-backup'), 'failed', 'DRIVERS_SAVED: 0 in C:\\Users\\Public\\Documents\\MendKit Driver Backup', 1).level === 'problem', 'saving no drivers is reported as good');
      assert(friendlyFor(get('driver-backup'), 'ok', 'DRIVERS_SAVED: 40 in C:\\Users\\Public', 0).level === 'good', 'a driver backup that worked is not good');
      assert(/Updates will not install/.test(friendlyFor(get('dism-restore'), 'failed', 'Error: 0x800f081f\n\nThe source files could not be found.', 0x800f081f | 0).message), 'DISM missing source not explained');
      assert(/restart/i.test(friendlyFor(get('sfc'), 'failed', 'There is a system repair pending which requires reboot to complete.  Restart Windows and run sfc again.', 1).message), 'sfc pending restart not explained');
      assert(friendlyFor(get('sfc'), 'ok', 'Windows Resource Protection did not find any integrity violations.', 0).level === 'good', 'a clean sfc run is not good');
      assert(friendlyFor(get('chkdsk-scan'), 'ok', 'Windows has scanned the file system and found no problems.\nNo further action is required.', 0).level === 'good', 'a clean disk check is not good');
      assert(/restart the computer/.test(friendlyFor(get('chkdsk-scan'), 'failed', 'Windows has found problems and some were fixed online; the remaining problems must be fixed offline. Please run "chkdsk /spotfix" to fix the issues.', 3).message), 'chkdsk offline repair not explained');
      assert(/normal/.test(friendlyFor(get('ip-reset'), 'failed', 'Resetting Compartment Forwarding, OK!\nResetting , failed.\nAccess is denied.\n\nResetting , OK!\nRestart the computer to complete this action.', 1).message), 'the usual netsh refusal is reported as a fault');
      assert(/administrator/.test(friendlyFor(get('ip-reset'), 'failed', 'The requested operation requires elevation (Run as administrator).', 1).message), 'netsh without rights not explained');
      assert(/another antivirus/.test(friendlyFor(get('defender-update'), 'failed', 'ERROR: Signature Update failed with hr=800106ba', 2).message), 'Defender being off not explained');
      assert(/one at a time/.test(friendlyFor(get('app-updates-install'), 'failed', '(1/2) Found A\nInstaller failed with exit code: 1603\n(2/2) Found B\nSuccessfully installed', 0x8a15002c | 0).message), 'update-all failure should point to updating one at a time');
      assert(/catalog/.test(friendlyFor(get('app-updates-list'), 'failed', 'Failed when searching source: winget\n0x8a15000f : Data required by the source is missing', 0x8a15000f | 0).message), 'winget source failure not explained');
    }
    if (plat === 'darwin') {
      assert(friendlyFor(get('brew-outdated'), 'failed', "Error: The following directories are not writable by your user:\n/opt/homebrew", 1).level === 'problem', 'a Homebrew error is reported as updates being available');
      assert(friendlyFor(get('brew-outdated'), 'ok', 'wget (1.24) < 1.25', 0).level === 'attention', 'Homebrew updates not reported');
      assert(/password/.test(friendlyFor(get('brew-upgrade'), 'failed', 'sudo: a terminal is required to read the password', 1).message), 'brew upgrade password prompt not explained');
      assert(/free space/i.test(friendlyFor(get('os-updates-install'), 'failed', 'Not enough free disk space to install', 1).message), 'macOS update space not explained');
    }
    if (plat === 'linux') {
      assert(/Turn off broken software sources/.test(friendlyFor(get('apt-update'), 'failed', 'W: GPG error: NO_PUBKEY 1234', 100).message), 'apt broken source not explained');
      assert(/Another program is installing/.test(friendlyFor(get('apt-upgrade'), 'failed', 'E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 99', 100).message), 'apt lock not explained');
      assert(/signing key/.test(friendlyFor(get('dnf-upgrade'), 'failed', 'Error: GPG check FAILED', 1).message), 'dnf key failure not explained');
      assert(/Fix package signing keys/.test(friendlyFor(get('pacman-upgrade'), 'failed', 'error: x: signature from "A" is unknown trust', 1).message), 'pacman key failure not explained');
      assert(/Another program is installing/.test(friendlyFor(get('zypper-upgrade'), 'failed', '', 7).message), 'zypper lock exit code not explained');
      assert(/Turn on Flathub/.test(friendlyFor(get('flatpak-update'), 'failed', "error: Unable to load summary from remote flathub: While fetching https://dl.flathub.org", 1).message), 'flatpak remote failure not explained');
      assert(/set up yet/.test(friendlyFor(get('snapshot'), 'failed', 'First run mode (config file not found)\nSelect backup device', 1).message), 'Timeshift not being set up is not explained');
    }
  }

  const cov = coverage();
  console.log(`failures: ${cov.total} codes and phrases explained (${cov.winget} winget codes checked against returnCodes.md${liveNote} [${count} rows], ${cov.windowsErrors} Windows error numbers, ${cov.hresults} Windows error codes, ${cov.installer} installer codes, ${cov.programExitCodes + cov.shellExitCodes} program exit codes, ${cov.phrases} phrases); ${samples.length} sample outputs, ${notes} notes in the definitions OK`);
}

if (require.main === module) {
  testFailures(path.join(__dirname, '..', '..'), process.argv.includes('--live')).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
