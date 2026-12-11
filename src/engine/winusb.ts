import * as path from 'path';

/**
 * A Windows 10 or 11 install USB from Microsoft's ISO, with MendKit's answer file.
 *
 * Two ways, both chosen for reliability:
 *  - A dedicated stick: erased (typed confirmation, drive checked again just before), one FAT32 partition, the
 *    ISO's files copied, and an install.wim over 4 GB split into install.swm pieces of 3,800 MB, which Windows
 *    Setup reads as one (Microsoft's own method for FAT32 media). FAT32 starts with Secure Boot on every UEFI
 *    computer, the boot files on Microsoft's ISO are signed, and Windows, macOS and Linux can all write it.
 *    Rufus's NTFS layout needs its own extra boot partition (UEFI:NTFS) and cannot be written from a Mac.
 *  - The Technician USB (Ventoy): nothing is erased. The ISO goes on the stick as it is (exFAT has no 4 GB
 *    limit) and Ventoy's auto-install plugin hands Setup the answer file.
 *
 * Kept free of Electron so the checks and the scripts can be tested.
 */

/** FAT32 cannot hold a file of 4 GiB or more. */
export const FAT32_MAX_FILE = 4 * 1024 ** 3 - 1;
/** Size of each install.swm piece, in MB: well under the limit. */
export const SPLIT_MB = 3800;
/** FAT32 partitions Windows itself will format: up to 32 GB. A Windows install needs under 8 GB. */
export const FAT32_PART_MAX = 32 * 1024 ** 3;

export interface IsoFile {
  /** Relative path inside the ISO, with forward slashes. */
  path: string;
  size: number;
}

export interface IsoCheck {
  ok: boolean;
  problems: string[];
  arch: 'amd64' | 'arm64' | '';
  /** sources/install.wim or install.esd. */
  image: IsoFile | null;
  /** The image is a .wim over FAT32's limit, so it is split. */
  split: boolean;
  /** Total of everything copied as it is (all but a split install.wim). */
  copyBytes: number;
  /** The legacy BIOS boot sector tool is on the ISO (Windows can make the stick start older computers too). */
  bootsect: boolean;
}

/** What is inside the ISO: is it Windows installation media, and does its install image fit FAT32. */
export function checkIso(files: IsoFile[]): IsoCheck {
  const has = (p: string) => files.find((f) => f.path.toLowerCase() === p.toLowerCase()) ?? null;
  const problems: string[] = [];
  const image = has('sources/install.wim') ?? has('sources/install.esd') ?? has('sources/install.swm');
  if (!has('setup.exe') || !has('sources/boot.wim')) problems.push('This ISO is not Windows installation media (setup.exe or sources/boot.wim is missing). Download the ISO from Microsoft again.');
  if (!image) problems.push('The ISO has no install image (sources/install.wim or install.esd).');
  const arch = has('efi/boot/bootx64.efi') ? 'amd64' : has('efi/boot/bootaa64.efi') ? 'arm64' : '';
  if (!arch) problems.push('The ISO has no UEFI start-up file (efi/boot/bootx64.efi), so it would not start a modern computer.');
  const big = files.filter((f) => f.size > FAT32_MAX_FILE);
  const split = !!image && /\.wim$/i.test(image.path) && image.size > FAT32_MAX_FILE;
  for (const f of big) if (!(split && f === image)) problems.push(`${f.path} is larger than 4 GB and cannot be split. Use the Technician USB (Ventoy) instead, which has no such limit.`);
  const copyBytes = files.filter((f) => !(split && f === image)).reduce((n, f) => n + f.size, 0);
  return { ok: !problems.length, problems, arch, image, split, copyBytes, bootsect: !!has('boot/bootsect.exe') };
}

/** The language of the ISO's Setup, from sources/lang.ini ("en-us = 3"), as en-US. */
export function isoLanguage(langIni: string): string {
  const m = /\[Available UI Languages\][^\[]*?\n\s*([a-z]{2,3}-[a-z]{2,4})\s*=/i.exec(langIni);
  if (!m) return '';
  const [a, b] = m[1].split('-');
  return `${a.toLowerCase()}-${b.length === 2 ? b.toUpperCase() : b[0].toUpperCase() + b.slice(1).toLowerCase()}`;
}

// ---------- Drivers from the old computer ----------

/** Driver classes Setup may need before it can see the drive or the network: storage and network controllers. */
export const SETUP_DRIVER_CLASSES = ['SCSIAdapter', 'HDC', 'Net'];

/** The class an INF file declares in its [Version] section. */
export function infClass(text: string): string {
  const ver = /\[Version\]([\s\S]*?)(\n\s*\[|$)/i.exec(text);
  const m = /^\s*Class\s*=\s*"?([A-Za-z0-9_]+)"?/im.exec(ver ? ver[1] : text);
  return m ? m[1] : '';
}

/** From a driver backup (one folder per driver, each with its .inf), the folders of storage and network controllers. */
export function pickSetupDrivers(infs: { folder: string; text: string }[]): { folder: string; cls: string }[] {
  const out: { folder: string; cls: string }[] = [];
  for (const i of infs) {
    const cls = infClass(i.text);
    if (SETUP_DRIVER_CLASSES.some((c) => c.toLowerCase() === cls.toLowerCase()) && !out.some((o) => o.folder === i.folder)) out.push({ folder: i.folder, cls });
  }
  return out;
}

// ---------- What the stick holds besides the ISO's files ----------

export interface ExtraFile {
  /** Relative path on the stick, with forward slashes. */
  path: string;
  /** Text to write, or a file or folder to copy. */
  text?: string;
  from?: string;
}

/**
 * The files MendKit adds to a stick: the answer file at the root (where Setup looks for autounattend.xml), the
 * chosen drivers in $WinPEDriver$ (Setup loads every driver there, and adds it to the installed Windows), and the
 * setup kit for the first sign-in (the portable MendKit and the profile), found by its kit.txt marker.
 */
export function stickExtras(o: { answerFile: string; kit?: { id: string; exe: string; profile: string; profileName: string; shop: string }; drivers: { folder: string }[]; ventoy: boolean; answerName?: string }): ExtraFile[] {
  const out: ExtraFile[] = [];
  if (o.ventoy) out.push({ path: `ventoy/script/${o.answerName ?? 'mendkit-autounattend.xml'}`, text: o.answerFile });
  else out.push({ path: 'autounattend.xml', text: o.answerFile });
  const driverRoot = o.ventoy && o.kit ? `MendKit-Setup/${o.kit.id}/drivers` : '$WinPEDriver$';
  o.drivers.forEach((d, i) => out.push({ path: `${driverRoot}/${String(i + 1).padStart(2, '0')}-${path.basename(d.folder).replace(/[^A-Za-z0-9._-]+/g, '_')}`, from: d.folder }));
  if (o.kit) {
    const k = `MendKit-Setup/${o.kit.id}`;
    out.push({ path: `${k}/kit.txt`, text: `MendKit setup kit ${o.kit.id}\r\nProfile: ${o.kit.profileName}\r\nMade by: ${o.kit.shop || 'MendKit'}\r\nWindows Setup copies this folder to C:\\MendKit and runs first-logon.cmd once at the first sign-in.\r\n` });
    out.push({ path: `${k}/MendKit.exe`, from: o.kit.exe });
    out.push({ path: `${k}/setup/profile.json`, text: o.kit.profile });
    out.push({ path: `${k}/first-logon.cmd`, text: firstLogonCmd() });
    // A portable copy keeps its data beside it; this marker makes the copied exe one.
    out.push({ path: `${k}/portable`, text: 'MendKit keeps its data in the MendKitData folder beside this program.\r\n' });
  }
  return out;
}

/** Started once by FirstLogonCommands: opens MendKit, which shows the profile and runs it after a short countdown. */
export function firstLogonCmd(): string {
  return [
    '@echo off',
    'rem Made by MendKit: runs the shop setup profile once, at the first sign-in after Windows Setup.',
    'if exist "%~dp0setup\\done.txt" exit /b 0',
    'start "" "%~dp0MendKit.exe" --first-logon="%~dp0setup"',
    'exit /b 0',
    '',
  ].join('\r\n');
}

// ---------- Ventoy ----------

/**
 * Adds or replaces MendKit's entry in a Ventoy stick's ventoy.json, keeping everything else the technician has
 * there. Throws when the file is there but is not valid JSON: MendKit does not guess at a broken file.
 */
export function mergeVentoyJson(existing: string | null, add: { autoInstall?: { image: string; template: string }[]; injection?: { image: string; archive: string }[] }): string {
  let j: any = {};
  if (existing !== null && existing.trim()) {
    try {
      j = JSON.parse(existing);
    } catch {
      throw new Error('The stick\'s ventoy/ventoy.json is not valid JSON, so MendKit left it alone. Fix it (or rename it) and try again.');
    }
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('The stick\'s ventoy/ventoy.json is not a Ventoy settings file, so MendKit left it alone.');
  }
  for (const a of add.autoInstall ?? []) {
    const list: any[] = Array.isArray(j.auto_install) ? j.auto_install : [];
    const at = list.findIndex((e) => e && e.image === a.image);
    if (at >= 0) {
      const tpl: string[] = Array.isArray(list[at].template) ? list[at].template : list[at].template ? [list[at].template] : [];
      if (!tpl.includes(a.template)) tpl.unshift(a.template);
      list[at] = { ...list[at], template: tpl, autosel: 1, timeout: 10 };
    } else list.push({ image: a.image, template: [a.template], autosel: 1, timeout: 10 });
    j.auto_install = list;
  }
  for (const a of add.injection ?? []) {
    const list: any[] = Array.isArray(j.injection) ? j.injection : [];
    const at = list.findIndex((e) => e && e.image === a.image);
    if (at >= 0) list[at] = { image: a.image, archive: a.archive };
    else list.push({ image: a.image, archive: a.archive });
    j.injection = list;
  }
  return JSON.stringify(j, null, 4) + '\n';
}

// ---------- Writing a dedicated stick ----------

export interface StickWrite {
  /** Windows disk number, /dev/sdc, or disk4. */
  disk: string;
  /** What the drive looked like when it was chosen; the script stops if it does not match just before erasing. */
  expect: { size: number; model: string; serial: string };
  iso: string;
  /** Folder MendKit filled with the extra files (answer file, drivers, kit). */
  staging: string;
  label: string;
  /** The ISO's language as the answer file names it: checked against sources/lang.ini before anything is erased. */
  uiLanguage: string;
  /** Split install.wim when it is larger than this (FAT32's limit; smaller only in the tests). */
  splitAbove?: number;
  /** Size of each piece in MB. */
  splitMb?: number;
  /** Tests only: a virtual disk stands in for the stick. Never set by the app. */
  testBus?: string;
}

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Windows: one PowerShell script, as administrator. It checks the disk is still the one chosen (number, size,
 * model, serial), not a system or boot disk, and a USB stick or memory card; opens the ISO read-only and checks
 * it is Windows media in the answer file's language; only then clears the stick, makes one active FAT32
 * partition, copies the ISO's files, splits an install.wim over 4 GB with DISM, adds the extra files, makes it
 * start older (BIOS) computers too with the ISO's bootsect, and checks the copy. Each stage prints "STEP n:".
 */
export function windowsWriteScript(w: StickWrite): string {
  const n = Number(w.disk);
  if (!Number.isInteger(n) || n < 0) throw new Error('Bad disk number');
  const partSize = Math.min(FAT32_PART_MAX, w.expect.size - 2 * 1024 ** 2);
  const buses = w.testBus ? `'${w.testBus.replace(/'/g, '')}'` : "'USB','SD','MMC'";
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$iso = ${psq(w.iso)}
$staging = ${psq(w.staging)}
# The stick as it was chosen (number, size, model, serial, bus, not the Windows disk): checked now, and again just before erasing.
function Test-Stick {
  $d = Get-Disk -Number ${n}
  if (-not $d) { throw 'The stick is no longer connected. Nothing was erased.' }
  if ($d.IsBoot -or $d.IsSystem) { throw 'That disk is the one Windows starts from. Nothing was erased.' }
  if ([int64]$d.Size -ne ${w.expect.size} -or [string]$d.FriendlyName -ne ${psq(w.expect.model)} -or ([string]$d.SerialNumber).Trim() -ne ${psq(w.expect.serial)}) { throw 'The disks changed since the list was shown (a different drive now has this number). Nothing was erased; choose the stick again.' }
  if ([string]$d.BusType -notin ${buses}) { throw "Disk ${n} is not a USB stick or memory card ($($d.BusType)). Nothing was erased." }
  if ($d.IsReadOnly) { throw 'The stick is write-protected. Check for a lock switch on it. Nothing was erased.' }
  $d
}
"STEP 1: checking the stick is still the one chosen"
$d = Test-Stick
"STEP 2: opening the ISO read-only"
$img = Mount-DiskImage -ImagePath $iso -Access ReadOnly -StorageType ISO -PassThru
try {
  $src = $null
  for ($i = 0; $i -lt 20 -and -not $src; $i++) { Start-Sleep -Milliseconds 500; $l = (Get-DiskImage -ImagePath $iso | Get-Volume).DriveLetter; if ($l) { $src = "$($l):\\" } }
  if (-not $src) { throw 'Windows opened the ISO but gave it no drive letter. Nothing was erased.' }
  if (-not (Test-Path -LiteralPath (Join-Path $src 'sources\\boot.wim'))) { throw 'The ISO is not Windows installation media. Nothing was erased.' }
  $lang = Join-Path $src 'sources\\lang.ini'
  if ((Test-Path -LiteralPath $lang) -and -not (Select-String -LiteralPath $lang -SimpleMatch ${psq(w.uiLanguage.toLowerCase())} -Quiet)) { throw 'The ISO is in a different language from the one the answer file names. Nothing was erased; choose the ISO language again.' }
  $wim = Join-Path $src 'sources\\install.wim'
  $esd = Join-Path $src 'sources\\install.esd'
  $split = (Test-Path -LiteralPath $wim) -and ((Get-Item -LiteralPath $wim).Length -gt ${w.splitAbove ?? FAT32_MAX_FILE})
  if ((Test-Path -LiteralPath $esd) -and (Get-Item -LiteralPath $esd).Length -gt ${FAT32_MAX_FILE}) { throw 'install.esd is larger than 4 GB and cannot be split. Use the Technician USB (Ventoy) instead. Nothing was erased.' }
  "STEP 3: erasing the stick (disk ${n})"
  $d = Test-Stick
  if ($d.IsOffline) { Set-Disk -Number ${n} -IsOffline $false }
  if ([string]$d.PartitionStyle -ne 'RAW') { Clear-Disk -Number ${n} -RemoveData -RemoveOEM -Confirm:$false }
  Initialize-Disk -Number ${n} -PartitionStyle MBR
  $p = New-Partition -DiskNumber ${n} -Size ${partSize} -IsActive -AssignDriveLetter
  Start-Sleep -Seconds 2
  $null = Format-Volume -Partition $p -FileSystem FAT32 -NewFileSystemLabel ${psq(w.label.slice(0, 11))} -Confirm:$false -Force
  $dst = ((Get-Partition -DiskNumber ${n} -PartitionNumber $p.PartitionNumber).DriveLetter + ':\\')
  if ($dst -notmatch '^[A-Z]:\\\\$') { throw 'Windows did not give the stick a drive letter.' }
  "STEP 4: copying the Windows files to $dst"
  if ($split) { & robocopy.exe $src $dst /E /R:1 /W:1 /NP /NFL /NDL /NJH /XF install.wim | Out-Null } else { & robocopy.exe $src $dst /E /R:1 /W:1 /NP /NFL /NDL /NJH | Out-Null }
  if ($LASTEXITCODE -ge 8) { throw "Copying the Windows files failed (robocopy code $LASTEXITCODE)." }
  if ($split) {
    "STEP 5: splitting install.wim into pieces FAT32 can hold"
    & dism.exe /English /Split-Image /ImageFile:"$wim" /SWMFile:"$($dst)sources\\install.swm" /FileSize:${w.splitMb ?? SPLIT_MB} | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "DISM could not split install.wim (code $LASTEXITCODE)." }
  }
  "STEP 6: adding the answer file, drivers and setup kit"
  & robocopy.exe $staging $dst /E /R:1 /W:1 /NP /NFL /NDL /NJH | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Copying MendKit's files failed (robocopy code $LASTEXITCODE)." }
  $bs = Join-Path $src 'boot\\bootsect.exe'
  if (Test-Path -LiteralPath $bs) {
    "STEP 7: making it start older (BIOS) computers too"
    & $bs /nt60 $dst.Substring(0,2) /mbr | Out-Null
  }
  "STEP 8: checking the copy"
  $want = @(Get-ChildItem -LiteralPath $src -Recurse -File -Force | Where-Object { -not ($split -and $_.FullName -eq $wim) })
  $missing = @($want | Where-Object { $t = Join-Path $dst $_.FullName.Substring($src.Length); -not (Test-Path -LiteralPath $t) -or (Get-Item -LiteralPath $t -Force).Length -ne $_.Length })
  if ($missing.Count) { throw "$($missing.Count) files did not copy correctly, for example $($missing[0].FullName.Substring($src.Length))." }
  if ($split) {
    $swm = @(Get-ChildItem -LiteralPath (Join-Path $dst 'sources') -Filter 'install*.swm')
    if (-not $swm.Count) { throw 'The split install image is missing.' }
    "Install image split into $($swm.Count) pieces."
  }
  if (-not (Test-Path -LiteralPath (Join-Path $dst 'autounattend.xml'))) { throw 'The answer file is missing from the stick.' }
  "Checked: $($want.Count) Windows files and the answer file are on the stick."
  "Finished. The stick is drive $dst"
} finally {
  Dismount-DiskImage -ImagePath $iso | Out-Null
}
`;
}

/** The part of the Linux and Mac scripts after the stick is erased and mounted at $mu, with the ISO at $mi. */
function posixCopy(w: StickWrite, stat: string, wimlib: string): string {
  return `echo "STEP 4: copying the Windows files"
ex=__none__
[ "$split" = 1 ] && ex=./sources/install.wim
(cd "$mi" && find . -type d | while IFS= read -r d; do mkdir -p "$mu/$d" || exit 1; done) || fail 'Folders could not be made on the stick.'
(cd "$mi" && find . -type f ! -path "$ex" | while IFS= read -r f; do cp "$f" "$mu/$f" || exit 1; done) || fail 'Copying the Windows files failed.'
if [ "$split" = 1 ]; then
  echo "STEP 5: splitting install.wim into pieces FAT32 can hold"
  ${shq(wimlib)} split "$mi/sources/install.wim" "$mu/sources/install.swm" ${w.splitMb ?? SPLIT_MB} >/dev/null || fail 'wimlib could not split install.wim.'
fi
echo "STEP 6: adding the answer file, drivers and setup kit"
cp -R ${shq(w.staging)}/. "$mu/" || fail "Copying MendKit's files failed."
sync
echo "STEP 8: checking the copy"
n=$(cd "$mi" && find . -type f ! -path "$ex" | wc -l | tr -d ' ')
bad=$(cd "$mi" && find . -type f ! -path "$ex" | while IFS= read -r f; do [ "$(${stat} "$f")" = "$(${stat} "$mu/$f" 2>/dev/null)" ] || echo x; done | wc -l | tr -d ' ')
[ "$bad" = 0 ] || fail "$bad files did not copy correctly."
if [ "$split" = 1 ]; then
  ls "$mu/sources/"install*.swm >/dev/null 2>&1 || fail 'The split install image is missing.'
  echo "Install image split into $(ls "$mu/sources/"install*.swm | wc -l | tr -d ' ') pieces."
fi
[ -f "$mu/autounattend.xml" ] || fail 'The answer file is missing from the stick.'
echo "Checked: $n Windows files and the answer file are on the stick."
sync
`;
}

/** Checks on the opened ISO, before anything is erased: Windows media, its language, and whether install.wim needs splitting. */
function posixIsoChecks(w: StickWrite, stat: string, wimlib: string): string {
  return `[ -f "$mi/sources/boot.wim" ] || fail 'The ISO is not Windows installation media. Nothing was erased.'
if [ -f "$mi/sources/lang.ini" ] && ! grep -qi ${shq(w.uiLanguage)} "$mi/sources/lang.ini"; then fail 'The ISO is in a different language from the one the answer file names. Nothing was erased; choose the ISO language again.'; fi
split=0
if [ -f "$mi/sources/install.wim" ] && [ "$(${stat} "$mi/sources/install.wim")" -gt ${w.splitAbove ?? FAT32_MAX_FILE} ]; then split=1; fi
if [ -f "$mi/sources/install.esd" ] && [ "$(${stat} "$mi/sources/install.esd")" -gt ${FAT32_MAX_FILE} ]; then fail 'install.esd is larger than 4 GB and cannot be split. Use the Technician USB (Ventoy) instead. Nothing was erased.'; fi
if [ "$split" = 1 ] && ! command -v ${shq(wimlib)} >/dev/null 2>&1 && [ ! -x ${shq(wimlib)} ]; then fail 'install.wim is larger than 4 GB and wimlib is not installed to split it. Install wimlib from Tools first. Nothing was erased.'; fi
`;
}

/**
 * Linux, as root: the same steps with parted, mkfs.vfat and wimlib. The ISO is opened read-only through a loop
 * device. The drive's size, model, serial and connection are read again at the start and just before it is erased.
 */
export function linuxWriteScript(w: StickWrite, wimlib = 'wimlib-imagex'): string {
  if (!/^\/dev\/[a-z0-9]+$/.test(w.disk)) throw new Error('Bad device');
  const dev = w.disk;
  const p1 = /\d$/.test(dev) ? `${dev}p1` : `${dev}1`;
  const name = dev.slice(5);
  const stat = 'stat -c %s';
  return `set -u
fail() { echo "$1"; exit 1; }
mi=$(mktemp -d /tmp/mendkit-iso.XXXXXX) || exit 1
mu=$(mktemp -d /tmp/mendkit-usb.XXXXXX) || exit 1
cleanup() { umount "$mu" 2>/dev/null; umount "$mi" 2>/dev/null; rmdir "$mu" "$mi" 2>/dev/null; }
trap cleanup EXIT
# The stick as it was chosen (size, model, serial, USB or memory card, not the running system): checked now, and
# again just before erasing, since /dev/sdX moves to another drive when sticks are replugged.
check() {
  [ -b ${shq(dev)} ] || fail 'The stick is no longer connected. Nothing was erased.'
  size=$(( $(cat /sys/block/${name}/size) * 512 ))
  model=$(cat /sys/block/${name}/device/model 2>/dev/null | sed 's/ *$//')
  serial=$(lsblk -dno SERIAL ${shq(dev)} 2>/dev/null | sed 's/^ *//;s/ *$//')
  [ "$size" = ${shq(String(w.expect.size))} ] && [ "$model" = ${shq(w.expect.model)} ] && [ "$serial" = ${shq(w.expect.serial.trim())} ] || fail 'The drives changed since the list was shown. Nothing was erased; choose the stick again.'
${w.testBus ? '' : `  [ "$(lsblk -dno TRAN ${shq(dev)} 2>/dev/null | tr -d ' ')" = usb ] || [ "$(cat /sys/block/${name}/removable 2>/dev/null)" = 1 ] || [ "$(lsblk -dno HOTPLUG ${shq(dev)} 2>/dev/null | tr -d ' ')" = 1 ] || fail 'That drive is not a USB stick or memory card. Nothing was erased.'
`}  for m in $(lsblk -nro MOUNTPOINT ${shq(dev)}); do case "$m" in /|/boot|/boot/*|/home|/usr|/var) fail 'That drive holds the running system. Nothing was erased.';; esac; done
}
echo "STEP 1: checking the stick is still the one chosen"
check
echo "STEP 2: opening the ISO read-only"
mount -o loop,ro ${shq(w.iso)} "$mi" || fail 'The ISO could not be opened. Nothing was erased.'
${posixIsoChecks(w, stat, wimlib)}echo "STEP 3: erasing the stick (${dev})"
check
for part in $(lsblk -nrpo PATH ${shq(dev)} | tail -n +2); do umount "$part" 2>/dev/null; done
wipefs -a ${shq(dev)} >/dev/null || fail 'The stick could not be cleared.'
parted -s ${shq(dev)} mklabel msdos mkpart primary fat32 1MiB 100% set 1 boot on || fail 'The stick could not be partitioned.'
partprobe ${shq(dev)} 2>/dev/null; udevadm settle 2>/dev/null; sleep 1
[ -b ${shq(p1)} ] || fail 'The new partition did not appear.'
mkfs.vfat -F 32 -n ${shq(w.label.slice(0, 11).toUpperCase())} ${shq(p1)} >/dev/null || fail 'The stick could not be formatted.'
mount ${shq(p1)} "$mu" || fail 'The new partition could not be opened.'
${posixCopy(w, stat, wimlib)}echo "Finished. The stick is ready."
`;
}

/** macOS, as root: diskutil makes the FAT32 stick, hdiutil opens the ISO read-only, wimlib splits. */
export function macWriteScript(w: StickWrite, wimlib = 'wimlib-imagex'): string {
  if (!/^disk\d+$/.test(w.disk)) throw new Error('Bad disk');
  const stat = 'stat -f %z';
  return `set -u
fail() { echo "$1"; exit 1; }
mi=$(mktemp -d /tmp/mendkit-iso.XXXXXX) || exit 1
cleanup() { hdiutil detach "$mi" -force >/dev/null 2>&1; rmdir "$mi" 2>/dev/null; }
trap cleanup EXIT
# The stick as it was chosen (size, name, external, not the running system): checked now, and again just before
# erasing, since disk numbers move to another drive when sticks are replugged.
check() {
  info=$(diskutil info ${w.disk}) || fail 'The stick is no longer connected. Nothing was erased.'
  echo "$info" | grep -q "(${w.expect.size} Bytes)" || fail 'The drives changed since the list was shown. Nothing was erased; choose the stick again.'
${w.expect.model.trim() && w.expect.model.trim() !== 'Drive' ? `  [ "$(echo "$info" | sed -n 's/^ *Device \\/ Media Name: *//p' | sed 's/ *$//')" = ${shq(w.expect.model.trim())} ] || fail 'The drives changed since the list was shown. Nothing was erased; choose the stick again.'\n` : ''}${w.testBus ? '' : "  echo \"$info\" | grep -Eq 'Device Location: +External|Removable Media: +Removable|Protocol: +USB' || fail 'That drive is not an external USB drive. Nothing was erased.'\n"}  if echo "$info" | grep -Eq 'Mount Point: +/$'; then fail 'That drive holds the running system. Nothing was erased.'; fi
}
echo "STEP 1: checking the stick is still the one chosen"
check
echo "STEP 2: opening the ISO read-only"
hdiutil attach -readonly -nobrowse -mountpoint "$mi" ${shq(w.iso)} >/dev/null || fail 'The ISO could not be opened. Nothing was erased.'
${posixIsoChecks(w, stat, wimlib)}echo "STEP 3: erasing the stick (${w.disk})"
check
diskutil eraseDisk 'MS-DOS FAT32' ${shq(w.label.slice(0, 11).toUpperCase())} MBR ${w.disk} >/dev/null || fail 'The stick could not be erased and formatted.'
mu=$(diskutil info ${w.disk}s1 | sed -n 's/^ *Mount Point: *//p')
[ -d "$mu" ] || fail 'The new partition did not open.'
${posixCopy(w, stat, wimlib)}dot_clean "$mu" 2>/dev/null
diskutil eject ${w.disk} >/dev/null 2>&1
echo "Finished. The stick is ready and has been ejected."
`;
}

/** The step numbers a write script prints, turned into progress (0 to 1) for the panel. */
export function writeProgress(line: string): number | null {
  const m = /STEP (\d+):/.exec(line);
  return m ? Math.min(1, Number(m[1]) / 8) : null;
}
