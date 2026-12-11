import * as zlib from 'zlib';
import { CommandDef } from './types';
import { findKey, Hive, textValue } from './regf';

/**
 * The MendKit Rescue USB, for computers that will not start: the Technician USB (Ventoy) gains SystemRescue,
 * the MendKit AppImage, and a small injection that starts MendKit by itself once SystemRescue's desktop is up.
 *
 * Why SystemRescue: it is official and free, about 1 GB, starts on UEFI and older BIOS computers, is listed by
 * Ventoy as supported, and already holds the tools the rescue work needs without internet: ddrescue,
 * smartmontools, memtester, TestDisk and PhotoRec, ntfs-3g, cryptsetup and dislocker. It also has what an
 * Electron AppImage needs to run (FUSE 2, GTK 3, NSS, libcups, ALSA). It does not start with Secure Boot on, and
 * has no ClamAV until it is added with pacman (which needs internet, as fresh malware signatures do anyway).
 *
 * Nothing large is hosted by MendKit: the technician downloads the SystemRescue ISO from its site, and the
 * AppImage is the same file every Linux user downloads from MendKit's releases, checked against its SHA-256.
 */

/** Ventoy's LiveInjection folder name: Ventoy runs hook.sh in a folder with exactly this name after it injects. */
export const INJECTION_DIR = 'live_injection_7ed136ec_7a61_4b54_adc3_ae494d5106ea';

// ---------- A small tar writer for the injection archive ----------

export interface TarEntry {
  path: string;
  /** File content; omit for a folder. */
  data?: Buffer | string;
  mode?: number;
}

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, '0') + '\0';
}

/** A POSIX (ustar) tar of the entries, folders first as given. Paths over 100 characters use the prefix field. */
export function tar(entries: TarEntry[], mtime = 1700000000): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const isDir = e.data === undefined;
    const data = isDir ? Buffer.alloc(0) : Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data!, 'utf8');
    let name = e.path.replace(/^\/+/, '') + (isDir && !e.path.endsWith('/') ? '/' : '');
    let prefix = '';
    if (Buffer.byteLength(name) > 100) {
      const cut = name.lastIndexOf('/', name.length - 2 > 155 ? 155 : name.length - 2);
      prefix = name.slice(0, cut);
      name = name.slice(cut + 1);
      if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`Path too long for tar: ${e.path}`);
    }
    const h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write(octal(e.mode ?? (isDir ? 0o755 : 0o644), 8), 100, 8, 'ascii');
    h.write(octal(0, 8), 108, 8, 'ascii');
    h.write(octal(0, 8), 116, 8, 'ascii');
    h.write(octal(data.length, 12), 124, 12, 'ascii');
    h.write(octal(mtime, 12), 136, 12, 'ascii');
    h.write('        ', 148, 8, 'ascii');
    h.write(isDir ? '5' : '0', 156, 1, 'ascii');
    h.write('ustar\0', 257, 6, 'ascii');
    h.write('00', 263, 2, 'ascii');
    h.write('root', 265, 32, 'ascii');
    h.write('root', 297, 32, 'ascii');
    h.write(prefix, 345, 155, 'utf8');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(octal(sum, 7) + ' ', 148, 8, 'ascii');
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** Reads a tar back (for the tests and the check after writing): path, folder or not, content. */
export function untar(buf: Buffer): { path: string; dir: boolean; data: Buffer; mode: number }[] {
  const out: { path: string; dir: boolean; data: Buffer; mode: number }[] = [];
  let at = 0;
  while (at + 512 <= buf.length) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const field = (o: number, l: number) => h.toString('utf8', o, o + l).replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (sum !== parseInt(field(148, 8).trim(), 8)) throw new Error('tar checksum mismatch');
    const prefix = field(345, 155);
    const name = (prefix ? `${prefix}/` : '') + field(0, 100);
    out.push({ path: name, dir: field(156, 1) === '5', data: buf.subarray(at + 512, at + 512 + size), mode: parseInt(field(100, 8).trim() || '0', 8) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

// ---------- What goes into the live system ----------

/** Finds the stick, opens it read-only, and starts MendKit from it as root. Installed as /usr/local/bin/mendkit-rescue. */
export const RESCUE_LAUNCHER = `#!/bin/sh
# MendKit Rescue: finds the MendKit folder on the USB stick, opens the stick read-only, and starts MendKit.
# Made by MendKit. Log: /tmp/mendkit-rescue.log
log=/tmp/mendkit-rescue.log
mnt=/run/mendkit-stick
say() { echo "$1"; echo "$1" >>"$log"; }
found() { [ -f "$mnt/MendKit/mendkit-rescue.txt" ]; }
mkdir -p "$mnt"
if ! found; then
  umount "$mnt" 2>/dev/null
  # Ventoy 1.1.18 and later offers its own partition as /dev/mapper/VentoyPart; otherwise look at USB partitions.
  for dev in /dev/mapper/VentoyPart $(lsblk -nrpo PATH,TYPE,TRAN,RM | awk '$2=="disk" && ($3=="usb" || $4=="1") {print $1}' | while read -r d; do lsblk -nrpo PATH,TYPE "$d" | awk '$2=="part"{print $1}'; done); do
    [ -b "$dev" ] || continue
    # Read-only in the kernel before mounting: a plain read-only mount still replays an ext4 or XFS journal, which
    # writes to the drive, and this may be the customer's (failing) drive in a USB dock, not the stick.
    was=$(blockdev --getro "$dev" 2>/dev/null)
    blockdev --setro "$dev" 2>/dev/null || continue
    if mount -o ro "$dev" "$mnt" 2>/dev/null; then
      found && break
      umount "$mnt" 2>/dev/null
    fi
    [ "$was" = 0 ] && blockdev --setrw "$dev" 2>/dev/null
  done
fi
if ! found; then
  # Ventoy holds its own partition while the ISO runs from it: read it through a read-only map instead.
  for part in $(lsblk -nrpo PATH,LABEL | awk '$2=="Ventoy"{print $1}'); do
    dmsetup remove mendkit-stick 2>/dev/null
    dmsetup create mendkit-stick --readonly --table "0 $(blockdev --getsz "$part") linear $part 0" 2>/dev/null || continue
    mount -o ro /dev/mapper/mendkit-stick "$mnt" 2>/dev/null && found && break
    umount "$mnt" 2>/dev/null
  done
fi
if ! found; then
  say "MendKit Rescue: the MendKit folder was not found on any USB stick. Check the stick is plugged in, then type: mendkit-rescue"
  exit 1
fi
app=$(ls "$mnt"/MendKit/MendKit-*.AppImage 2>/dev/null | sort | tail -n 1)
[ -n "$app" ] || { say "MendKit Rescue: no MendKit AppImage in the MendKit folder on the stick."; exit 1; }
if [ ! -x "$app" ]; then cp "$app" /tmp/MendKit.AppImage && chmod +x /tmp/MendKit.AppImage && app=/tmp/MendKit.AppImage; fi
say "MendKit Rescue: starting $app"
# MendKit runs as root here, so Chromium's own sandbox has to be off; graphics run in software for older machines.
exec "$app" --no-sandbox --disable-gpu --rescue >>"$log" 2>&1
`;

/** Starts the desktop by itself on the first console, once, unless the technician presses Ctrl+C. */
export const RESCUE_PROFILE = `# MendKit Rescue: start the desktop (and with it MendKit) by itself, once, on the first console.
if [ "$(tty 2>/dev/null)" = /dev/tty1 ] && [ -z "$DISPLAY" ] && [ ! -e /run/mendkit-desktop-started ] && command -v startx >/dev/null 2>&1; then
  : > /run/mendkit-desktop-started
  echo
  echo "MendKit Rescue: the desktop and MendKit start in 10 seconds. Press Ctrl+C to stay at this prompt."
  echo "(To start them later, type: startx)"
  if sleep 10; then startx; fi
fi
`;

const DESKTOP_ENTRY = (autostart: boolean) => `[Desktop Entry]
Type=Application
Name=MendKit Rescue
Comment=Copy files, test drives and memory, image a failing drive, scan for malware
Exec=/usr/local/bin/mendkit-rescue
Terminal=false
Categories=System;
${autostart ? 'X-GNOME-Autostart-enabled=true\n' : ''}`;

/**
 * hook.sh, run by Ventoy inside the start-up system before SystemRescue switches to its real root. SystemRescue
 * uses Arch's archiso start-up, which runs "late hooks" just before the switch: a line is added after that call
 * so the files are copied into the new root. The same way Ventoy's own LiveInjection handles Arch-based systems.
 */
export const INJECTION_HOOK = `#!/bin/sh
PATH=/ventoy/busybox:$PATH
d=/${INJECTION_DIR}
[ -d "$d" ] || exit 0
tar -xzf "$d/sysroot.tar.gz" -C "$d" && rm -f "$d/sysroot.tar.gz"
cat > "$d/copy.sh" <<'MKEOF'
PATH=/ventoy/busybox:$PATH
d=/${INJECTION_DIR}
[ -f "$d/done" ] && exit 0
echo done > "$d/done"
[ -d "$1/etc" ] && cp -a "$d/sysroot/." "$1/"
MKEOF
if grep -q 'run_latehook' /init; then
  sed "/run_latehook/a sh $d/copy.sh /new_root" -i /init
fi
`;

/** The injection archive: Ventoy extracts it into the start-up system, then runs hook.sh in INJECTION_DIR. */
export function injectionArchive(): Buffer {
  const sysroot = tar([
    { path: 'sysroot' },
    { path: 'sysroot/usr' },
    { path: 'sysroot/usr/local' },
    { path: 'sysroot/usr/local/bin' },
    { path: 'sysroot/usr/local/bin/mendkit-rescue', data: RESCUE_LAUNCHER, mode: 0o755 },
    { path: 'sysroot/usr/share' },
    { path: 'sysroot/usr/share/applications' },
    { path: 'sysroot/usr/share/applications/mendkit-rescue.desktop', data: DESKTOP_ENTRY(false) },
    { path: 'sysroot/etc' },
    { path: 'sysroot/etc/xdg' },
    { path: 'sysroot/etc/xdg/autostart' },
    { path: 'sysroot/etc/xdg/autostart/mendkit-rescue.desktop', data: DESKTOP_ENTRY(true) },
    { path: 'sysroot/etc/profile.d' },
    { path: 'sysroot/etc/profile.d/zz-mendkit-rescue.sh', data: RESCUE_PROFILE, mode: 0o644 },
  ]);
  return zlib.gzipSync(tar([{ path: INJECTION_DIR }, { path: `${INJECTION_DIR}/hook.sh`, data: INJECTION_HOOK, mode: 0o755 }, { path: `${INJECTION_DIR}/sysroot.tar.gz`, data: zlib.gzipSync(sysroot) }]));
}

// ---------- The layout on the stick ----------

export interface RescueLayoutInput {
  /** The stick's top folder. */
  root: string;
  /** Ventoy is on the stick (its ventoy folder or label was found). */
  ventoy: boolean;
  /** File name of the SystemRescue ISO, as it will be on the stick. */
  isoName: string;
  isoSize: number;
  /** Already on the stick with the same size: not copied again. */
  isoThere: boolean;
  appImageName: string;
  appImageSize: number;
  free: number;
  /** The stick's file system: FAT32 cannot hold a file of 4 GB or more. */
  fs: string;
  existingVentoyJson: string | null;
}

export interface RescueLayoutItem {
  path: string;
  what: string;
  size: number;
}

/** What the Rescue USB build will put on the stick, and why it cannot yet (empty problems means it can). */
export function rescueLayout(i: RescueLayoutInput): { items: RescueLayoutItem[]; problems: string[]; notes: string[]; ventoyJson: string | null } {
  const problems: string[] = [];
  const notes: string[] = [];
  if (!i.ventoy) problems.push('Ventoy is not on this stick. Install Ventoy on it first (Tools, Ventoy; it erases the stick once), then choose it again.');
  if (!/^systemrescue.*\.iso$/i.test(i.isoName)) notes.push('MendKit starts by itself only with SystemRescue. With another ISO the stick still works, but you start MendKit from the stick by hand.');
  if (!/^MendKit-[\d.]+-x86_64\.AppImage$/.test(i.appImageName)) problems.push('The MendKit AppImage has an unexpected name. Download it again.');
  const items: RescueLayoutItem[] = [];
  if (!i.isoThere) items.push({ path: i.isoName, what: 'SystemRescue, the live system the computer starts from', size: i.isoSize });
  items.push({ path: `MendKit/${i.appImageName}`, what: 'MendKit for Linux (AppImage)', size: i.appImageSize });
  items.push({ path: 'MendKit/mendkit-rescue.txt', what: 'How to start MendKit by hand, and the marker the starter looks for', size: 2048 });
  items.push({ path: 'MendKit/start-mendkit.sh', what: 'The starter, to run by hand if it did not start by itself', size: RESCUE_LAUNCHER.length });
  items.push({ path: 'ventoy/mendkit-rescue-injection.tar.gz', what: 'Starts MendKit when SystemRescue\'s desktop opens', size: 4096 });
  items.push({ path: 'ventoy/ventoy.json', what: 'Tells Ventoy to add the starter to SystemRescue (your other Ventoy settings are kept)', size: 1024 });
  const need = items.reduce((n, x) => n + x.size, 0);
  if (need > i.free) problems.push(`The stick needs ${Math.ceil(need / 1e9)} GB free and has ${Math.floor(i.free / 1e9)} GB.`);
  if (/^(vfat|fat32|fat|msdos)$/i.test(i.fs) && items.some((x) => x.size >= 4 * 1024 ** 3)) problems.push('The stick is formatted FAT32, which cannot hold a file of 4 GB or more. Ventoy sticks are normally exFAT.');
  let ventoyJson: string | null = null;
  try {
    ventoyJson = mergeInjection(i.existingVentoyJson, `/${i.isoName}`);
  } catch (err) {
    problems.push((err as Error).message);
  }
  return { items, problems, notes, ventoyJson };
}

/** Adds the injection for the SystemRescue ISO to ventoy.json, keeping everything else. */
export function mergeInjection(existing: string | null, image: string): string {
  let j: any = {};
  if (existing !== null && existing.trim()) {
    try {
      j = JSON.parse(existing);
    } catch {
      throw new Error('The stick\'s ventoy/ventoy.json is not valid JSON, so MendKit left it alone. Fix it (or rename it) and try again.');
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('The stick\'s ventoy/ventoy.json is not a Ventoy settings file, so MendKit left it alone.');
  }
  const list: any[] = Array.isArray(j.injection) ? j.injection.filter((e: any) => !(e && e.image === image)) : [];
  list.push({ image, archive: '/ventoy/mendkit-rescue-injection.tar.gz' });
  j.injection = list;
  return JSON.stringify(j, null, 4) + '\n';
}

/** The text file in the MendKit folder on the stick: what it is and how to start MendKit by hand. */
export function rescueReadme(version: string, iso: string): string {
  return [
    `MendKit Rescue (MendKit ${version}, with ${iso})`,
    '',
    'Start the broken computer from this stick, choose SystemRescue in the Ventoy menu, then the first entry.',
    'The desktop and MendKit start by themselves after about 10 seconds.',
    '',
    'If MendKit does not start: at the # prompt type   startx   and press Enter. If the desktop opens but',
    'MendKit does not, open a terminal and type   mendkit-rescue   (or: sh /path/to/this/stick/MendKit/start-mendkit.sh).',
    '',
    'Secure Boot: SystemRescue does not start with Secure Boot on. Turn it off in the firmware settings for this',
    'session and back on afterwards. If the drive uses BitLocker, have its recovery key ready first.',
    '',
    'Inside, the computer\'s own drives are opened read-only unless you choose a repair.',
    '',
  ].join('\r\n');
}

// ---------- Rescue mode: the work done from the stick ----------

export interface RescuePart {
  path: string;
  /** Its whole drive, /dev/sda. */
  disk: string;
  fs: string;
  label: string;
  size: number;
}

/** Mount options that never write: no journal replay (ext4 noload, xfs norecovery, btrfs no log replay). */
export function readOnlyOptions(fs: string): { type?: string; options: string } | null {
  const f = fs.toLowerCase();
  if (f === 'ntfs' || f === 'ntfs3') return { type: 'ntfs3', options: 'ro' };
  if (f === 'ext4' || f === 'ext3') return { type: f, options: 'ro,noload' };
  if (f === 'ext2') return { type: f, options: 'ro' };
  if (f === 'xfs') return { type: 'xfs', options: 'ro,norecovery' };
  if (f === 'btrfs') return { type: 'btrfs', options: 'ro,rescue=nologreplay' };
  if (f === 'vfat' || f === 'exfat') return { type: f, options: 'ro' };
  if (f === 'hfsplus') return { type: 'hfsplus', options: 'ro' };
  return null;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Opens a partition of the computer's own drive. Read-only unless the technician chose a repair: the drive and
 * the partition are first set read-only in the kernel (blockdev --setro), so nothing can write to them, even by
 * mistake, and the file system is mounted without replaying its journal. NTFS tries the kernel driver, then
 * ntfs-3g (also read-only, and never removing a hibernation file).
 */
export function mountStep(p: RescuePart, dir: string, repair: boolean): CommandDef {
  const o = readOnlyOptions(p.fs);
  if (!o && !/bitlocker/i.test(p.fs)) throw new Error(`MendKit cannot open a ${p.fs || 'unknown'} file system.`);
  const opts = repair ? (o?.options ?? 'ro').replace(/^ro,?/, 'rw,').replace(/,(noload|norecovery|rescue=nologreplay)$/, '').replace(/,$/, '') : o!.options;
  const lines = [
    `mkdir -p ${shq(dir)} || exit 1`,
    repair ? `blockdev --setrw ${shq(p.disk)} ${shq(p.path)}` : `blockdev --setro ${shq(p.disk)} ${shq(p.path)} || { echo "The drive could not be set read-only, so it was not opened."; exit 1; }`,
    `mount ${o?.type ? `-t ${o.type} ` : ''}-o ${opts} ${shq(p.path)} ${shq(dir)} 2>/dev/null${o?.type === 'ntfs3' ? ` || ntfs-3g -o ${repair ? 'rw' : 'ro'} ${shq(p.path)} ${shq(dir)}` : ''} || { echo "The partition could not be opened."; exit 1; }`,
    `echo "Opened ${p.path} ${repair ? 'for repair (read and write)' : 'read-only'} at ${dir}."`,
  ];
  return {
    id: repair ? 'rescue-mount-repair' : 'rescue-mount',
    name: `Open ${p.label || p.path}${repair ? ' for repair' : ' read-only'}`,
    description: '',
    exec: 'sh',
    args: ['-c', lines.join('\n')],
    admin: true,
    literalArgs: true,
    typicalMinutes: 1,
    safety: repair ? { level: 'change', warn: 'Opens the drive for writing, so a repair can change it. On a failing drive, image it first.', undo: 'Cannot be undone once a repair writes to the drive; restart without choosing a repair to open it read-only again.' } : { level: 'read' },
    friendly: { title: repair ? 'Opened for repair' : 'Opened read-only', ok: `${p.label || p.path} is open${repair ? '' : ' read-only'} at ${dir}.`, problem: 'The partition could not be opened.', notes: [{ pattern: 'not be set read-only', level: 'problem', message: 'The drive could not be set read-only, so MendKit did not open it.' }] },
  };
}

/**
 * Unlocks a BitLocker partition read-only with cryptsetup's BitLocker support (the recovery key goes in on
 * standard input, so it never appears in a command line or a log), then opens it read-only.
 */
export function bitlockerUnlockArgs(part: string, name: string): string[] {
  if (!/^\/dev\/[\w/-]+$/.test(part) || !/^[a-z0-9-]{1,40}$/.test(name)) throw new Error('Bad device');
  return ['open', '--type', 'bitlk', '--readonly', '--key-file=-', part, name];
}

/** A BitLocker recovery key: eight groups of six digits. */
export function validRecoveryKey(k: string): boolean {
  const g = k.trim().split('-');
  return g.length === 8 && g.every((x) => /^\d{6}$/.test(x) && Number(x) % 11 === 0 && Number(x) / 11 < 65536);
}

/** memtester: the amount of memory to test (it must leave enough for the live system) and its result. */
export function memtesterSize(freeMb: number): number {
  return Math.max(64, Math.floor((freeMb - 600) * 0.9));
}

export function memtesterStep(mb: number, loops: number): CommandDef {
  return {
    id: 'rescue-memtest',
    name: `Test ${mb} MB of memory (${loops} pass${loops === 1 ? '' : 'es'})`,
    description: '',
    exec: 'memtester',
    args: [`${mb}M`, String(loops)],
    admin: true,
    heavy: true,
    typicalMinutes: Math.max(5, Math.round((mb / 1024) * 8 * loops)),
    timeoutMinutes: 24 * 60,
    friendly: {
      title: 'Memory test',
      ok: `No errors in ${mb} MB of memory over ${loops} pass${loops === 1 ? '' : 'es'}.`,
      problem: 'The memory test found errors or did not finish.',
      notes: [
        { pattern: 'FAILURE', level: 'problem', message: 'The memory test found errors. Test each memory module on its own to find the bad one, then replace it.' },
        { pattern: 'got\\s+\\d+MB.*but not', level: 'attention', message: 'Less memory could be locked for the test than asked; the part tested had no errors.' },
        { pattern: 'Done\\.', level: 'good', message: `No errors in ${mb} MB of memory. For a test of all the memory, use Memtest86+ from the ISO Library.` },
      ],
    },
  };
}

/** ClamAV from the rescue stick: fresh signatures first (needs internet), then a scan that only reads. */
export function clamavSteps(dir: string, havePackage: boolean): CommandDef[] {
  const steps: CommandDef[] = [];
  if (!havePackage) steps.push({ id: 'rescue-clamav-add', name: 'Add ClamAV to the rescue system', description: '', exec: 'pacman', args: ['-Sy', '--noconfirm', '--needed', 'clamav'], admin: true, typicalMinutes: 3, friendly: { title: 'ClamAV added', ok: 'ClamAV was added to the rescue system (in memory only; the computer is not changed).', problem: 'ClamAV could not be added. It needs an internet connection: plug in a network cable.' } });
  steps.push({ id: 'rescue-clamav-update', name: 'Download today\'s malware signatures', description: '', exec: 'sh', args: ['-c', 'freshclam --stdout 2>&1 | tail -n 5; for f in /var/lib/clamav/daily.cld /var/lib/clamav/daily.cvd; do [ -f "$f" ] && sigtool --info "$f" | grep -E "^Build time|^Version"; done; true'], admin: true, typicalMinutes: 4, friendly: { title: 'Malware signatures', ok: 'The malware signatures are up to date.', problem: 'The signatures could not be downloaded.', notes: [{ pattern: 'Build time: (.+)', level: 'info', message: 'Signatures dated $1. Signatures older than a few days miss recent malware.' }, { pattern: "Can't connect|Can't download|DNS", level: 'attention', message: 'The signatures could not be downloaded (no internet). A scan with old signatures misses recent malware.' }] } });
  steps.push({ id: 'rescue-clamav-scan', name: `Scan ${dir} for malware (read-only)`, description: '', exec: 'clamscan', args: ['-r', '-i', '--max-filesize=200M', '--max-scansize=400M', dir], admin: true, heavy: true, okExitCodes: [0, 1], typicalMinutes: 60, timeoutMinutes: 24 * 60, friendly: { title: 'Malware scan', ok: 'The scan finished.', problem: 'The scan did not finish.', notes: [{ pattern: 'Infected files: 0\\b', level: 'good', message: 'No malware was found. The drive was only read; nothing was changed or removed.' }, { pattern: 'Infected files: (\\d+)', level: 'problem', message: '$1 infected files were found and listed above. Nothing was removed: the drive was opened read-only. Clean them with the computer\'s own antivirus once it starts, or open the drive for repair and delete them.' }] } });
  return steps;
}

// ---------- Windows facts from an offline drive ----------

export interface OfflineWindows {
  product: string;
  edition: string;
  version: string;
  build: string;
  installed: string;
  owner: string;
  organization: string;
  computerName: string;
  timeZone: string;
  lastShutdown: string;
}

/** FILETIME (100 ns since 1601) to an ISO date, from 8 little-endian bytes. */
export function filetimeToIso(b: Buffer): string {
  if (b.length < 8) return '';
  const t = b.readBigUInt64LE(0);
  if (t === 0n) return '';
  const ms = Number(t / 10000n) - 11644473600000;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : '';
}

/** Reads the Windows version, owner, computer name and so on from the SOFTWARE and SYSTEM hives (copies of them). */
export function offlineWindowsInfo(software: Hive | null, system: Hive | null): OfflineWindows {
  const out: OfflineWindows = { product: '', edition: '', version: '', build: '', installed: '', owner: '', organization: '', computerName: '', timeZone: '', lastShutdown: '' };
  if (software) {
    const cv = findKey(software.root(), 'Microsoft\\Windows NT\\CurrentVersion');
    out.product = textValue(cv, 'ProductName');
    out.edition = textValue(cv, 'EditionID');
    out.version = textValue(cv, 'DisplayVersion') || textValue(cv, 'ReleaseId');
    const build = textValue(cv, 'CurrentBuild') || textValue(cv, 'CurrentBuildNumber');
    const ubr = textValue(cv, 'UBR');
    out.build = build ? `${build}${ubr ? `.${ubr}` : ''}` : '';
    // Windows 11 still calls itself Windows 10 in ProductName; the build tells them apart.
    if (Number(build) >= 22000) out.product = out.product.replace(/^Windows 10/, 'Windows 11');
    const inst = Number(textValue(cv, 'InstallDate'));
    out.installed = inst ? new Date(inst * 1000).toISOString().slice(0, 10) : '';
    out.owner = textValue(cv, 'RegisteredOwner');
    out.organization = textValue(cv, 'RegisteredOrganization');
  }
  if (system) {
    const root = system.root();
    const current = Number(textValue(findKey(root, 'Select'), 'Current')) || 1;
    const cs = `ControlSet${String(current).padStart(3, '0')}`;
    out.computerName = textValue(findKey(root, `${cs}\\Control\\ComputerName\\ComputerName`), 'ComputerName');
    out.timeZone = textValue(findKey(root, `${cs}\\Control\\TimeZoneInformation`), 'TimeZoneKeyName');
    const sd = findKey(root, `${cs}\\Control\\Windows`)?.values.get('shutdowntime')?.value;
    if (sd && Buffer.isBuffer(sd.data)) out.lastShutdown = filetimeToIso(sd.data);
  }
  return out;
}
