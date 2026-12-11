import { DiskFacts, diskLine, gbs, layoutEnd, usedBytes } from './disks';

/**
 * The SSD upgrade assistant: moving a computer from its old drive (usually a hard disk) to a new SSD.
 *
 * Two ways, and MendKit picks one from the facts:
 *  - Clone with Rescuezilla (or Clonezilla) from the Technician USB, when the old drive is healthy and every
 *    partition fits on the SSD as it is. Rescuezilla copies partitions at their sizes, so the SSD must be at
 *    least as large as where the last partition ends, not only as large as the files.
 *  - Install Windows fresh on the SSD and bring the files and settings across with MendKit's migration, when the
 *    old drive is failing (a clone stops at read errors; image it first), the SSD is too small for the layout,
 *    or the old installation is not worth keeping.
 *
 * MendKit does not clone partition by partition itself: Rescuezilla already does that well, checks what it
 * wrote, and handles the file systems. MendKit checks both drives, tells the technician exactly which is which
 * in Rescuezilla, and checks the result afterwards.
 */

export type Level = 'good' | 'info' | 'attention' | 'problem';
export interface CheckLine {
  level: Level;
  text: string;
}

export interface UpgradeChoice {
  method: 'clone' | 'fresh' | 'stop';
  headline: string;
  checks: CheckLine[];
  steps: string[];
}

/** Room on the SSD beyond the files, for Windows to work in and update: 10 GB. */
export const MARGIN = 10 * 1000 ** 3;

export function planUpgrade(source: DiskFacts, target: DiskFacts | null, o: { messy?: boolean } = {}): UpgradeChoice {
  const checks: CheckLine[] = [];
  const stop = (headline: string): UpgradeChoice => ({ method: 'stop', headline, checks, steps: [] });
  const used = usedBytes(source);
  const known = source.parts.every((p) => p.offset >= 0);
  const end = known ? layoutEnd(source) : source.parts.reduce((t, p) => t + p.size, 0) + 2 * 1024 ** 2;
  checks.push({ level: 'info', text: `Old drive: ${diskLine(source)}. ${gbs(used)} in use; its partitions end at ${gbs(end)}${known ? '' : ' (estimated)'}.` });
  const h = source.health;
  if (h?.failing) checks.push({ level: 'problem', text: `The old drive is failing: ${h.reasons.join(' ')}` });
  else if (h?.warning) checks.push({ level: 'attention', text: `The old drive needs watching: ${h.reasons.join(' ')}` });
  else if (h) checks.push({ level: 'good', text: 'The old drive reports that it is healthy.' });
  else checks.push({ level: 'info', text: 'The old drive\'s health could not be read (install smartmontools from Tools for a full reading).' });
  if (source.style === 'MBR') checks.push({ level: 'info', text: 'The old drive uses the older MBR layout (legacy start-up). A clone keeps it; Windows 11 needs GPT and UEFI, which the Windows 11 upgrade screen can convert to later (MBR2GPT).' });
  const bl = source.parts.filter((p) => p.bitlocker && p.bitlocker !== 'off');
  for (const p of bl) {
    if (p.bitlocker === 'locked') checks.push({ level: 'problem', text: `${p.mount || 'A partition'} is locked by BitLocker. Unlock it with its recovery key first.` });
    else if (p.bitlocker === 'on') checks.push({ level: 'attention', text: `BitLocker is on for ${p.mount || 'a partition'}. Save the recovery key, then pause protection before cloning (Drive encryption, Pause for one restart), or the new drive will ask for the key at its first start.` });
    else if (p.bitlocker === 'suspended') checks.push({ level: 'good', text: `BitLocker protection is paused for ${p.mount || 'a partition'}; the clone will start without asking for the key. Turn it back on afterwards.` });
    else checks.push({ level: 'attention', text: `BitLocker is ${p.bitlocker === 'encrypting' ? 'still encrypting' : 'still decrypting'} ${p.mount || 'a partition'}. Wait until it finishes before cloning.` });
  }

  if (!target) {
    checks.push({ level: 'attention', text: 'Connect the new SSD (in a second slot, or with a USB adapter or enclosure), then check again.' });
    return stop('Connect the new SSD');
  }
  checks.push({ level: 'info', text: `New drive: ${diskLine(target)}.` });
  if (target.id === source.id) {
    checks.push({ level: 'problem', text: 'The new drive and the old drive are the same drive. Choose the SSD.' });
    return stop('Choose a different drive as the new one');
  }
  if (target.system) {
    checks.push({ level: 'problem', text: 'The chosen new drive holds the running system. MendKit never offers it as a target.' });
    return stop('Choose a different drive as the new one');
  }
  if (target.health?.failing) {
    checks.push({ level: 'problem', text: `The new drive itself reports a problem: ${target.health.reasons.join(' ')} Return it.` });
    return stop('The new drive is faulty');
  }
  if (target.media === 'HDD') checks.push({ level: 'attention', text: 'The new drive reports that it is a hard disk, not an SSD. Check it is the right drive.' });
  if (target.parts.length) checks.push({ level: 'attention', text: `The new drive is not empty: ${target.parts.map((p) => `${p.label || p.type || 'partition'} ${gbs(p.size)}${p.mount ? ` (${p.mount})` : ''}`).join(', ')}. Everything on it will be replaced.` });
  if (target.size < used + MARGIN) {
    checks.push({ level: 'problem', text: `The new drive (${gbs(target.size)}) is too small for the ${gbs(used)} in use on the old one plus room to work. Use a larger SSD, or move some files off first.` });
    return stop('The new drive is too small');
  }
  checks.push({ level: 'good', text: `The files fit: ${gbs(used)} in use, ${gbs(target.size)} on the new drive.` });
  const blocked = bl.some((p) => p.bitlocker === 'locked' || p.bitlocker === 'encrypting' || p.bitlocker === 'decrypting');

  const fresh = (headline: string, why: string): UpgradeChoice => {
    checks.push({ level: 'info', text: why });
    return {
      method: 'fresh',
      headline,
      checks,
      steps: [
        h?.failing ? 'Image the old drive first (Image a failing drive), so nothing more is lost if it stops working.' : 'Check the customer\'s backup, or make one (Migrate, Back up to a drive).',
        'Make a Windows install USB (Windows install USB), with the drivers from this computer if it needs any to see the SSD.',
        'Fit the SSD in place of the old drive. Keep the old drive aside, untouched.',
        'Start from the install USB and install Windows on the SSD.',
        `Connect the old drive${h?.failing ? ' (or open its image read-only)' : ''} with a USB adapter, and use Migrate, Copy from an old drive, to bring the files and settings across.`,
        'Come back to this screen and run the checks on the new drive.',
      ],
    };
  };
  if (h?.failing) return fresh('Install fresh on the SSD and copy from an image', 'A clone reads every sector and stops when the failing drive cannot read one. Image it with ddrescue first, then install fresh and copy the files from the image.');
  if (blocked) return stop('Sort out BitLocker first');
  if (o.messy) return fresh('Install fresh on the SSD, then migrate', 'You said the old installation is not worth keeping (slow, full of leftovers or infected), so a fresh Windows with the files and settings brought across is better than copying it.');
  if (target.size < end) return fresh('Install fresh on the SSD, then migrate', `The old drive's partitions end at ${gbs(end)}, beyond the ${gbs(target.size)} SSD. Cloning tools copy partitions at their sizes, so a clone would not fit even though the files do.`);
  checks.push({ level: 'good', text: `Every partition fits on the SSD as it is (they end at ${gbs(end)}).` });
  const spare = target.size - end;
  const steps = [
    bl.some((p) => p.bitlocker === 'on') ? 'Save the BitLocker recovery key and pause protection (Drive encryption screen).' : 'Check the customer\'s backup, or make one first.',
    'Put Rescuezilla on the Technician USB (ISO Library), and start the computer from the stick with both drives connected.',
    `In Rescuezilla choose Clone. Source: ${diskLine(source)}. Destination: ${diskLine(target)}. Check the sizes and serial numbers match before you click Next: the destination is erased.`,
    'When it finishes, shut down, fit the SSD in place of the old drive (or set it first in the start-up order), and start Windows.',
    spare > 1000 ** 3 ? `The SSD has ${gbs(spare)} more than the old layout. Afterwards, give it to the Windows partition: Disk Management, right-click C:, Extend Volume (if the recovery partition is in the way, see the guide).` : 'The SSD is about the same size as the old layout, so there is nothing to extend afterwards.',
    'Come back to this screen and run the checks on the new drive.',
  ];
  return { method: 'clone', headline: 'Clone the old drive onto the SSD with Rescuezilla', checks, steps };
}

// ---------- After the move: checks on the computer running from the new drive ----------

export interface AfterFacts {
  platform: string;
  /** The drive the system runs from now. */
  systemDisk: { id: string; name: string; serial: string; size: number; media: string } | null;
  /** The SSD as recorded in the plan, when there was one. */
  planned?: { name: string; serial: string; size: number } | null;
  /** `fsutil behavior query DisableDeleteNotify` (Windows), or for Linux "discard:<bytes>" from lsblk -D and "fstrim:<enabled|disabled>". */
  trimText: string;
  /** Partition offsets on the system drive, in bytes. */
  offsets: number[];
  /** `reagentc /info` (Windows). */
  reagentc?: string;
  /** BitLocker on the system drive now, and before the move. */
  bitlocker?: string;
  bitlockerBefore?: string;
  /** Space left at the end of the system drive with no partition, in bytes. */
  unallocated?: number;
}

/** "NTFS DisableDeleteNotify = 0 (Allows TRIM ...)" means TRIM is on. Older Windows prints "DisableDeleteNotify = 0". */
export function trimOn(text: string): boolean | null {
  const ntfs = /NTFS\s+DisableDeleteNotify\s*=\s*(\d)/i.exec(text) ?? /^\s*DisableDeleteNotify\s*=\s*(\d)/im.exec(text);
  if (ntfs) return ntfs[1] === '0';
  const disc = /discard:(\d+)/.exec(text);
  if (disc) return Number(disc[1]) > 0;
  return null;
}

/** Windows RE (the recovery environment) is set up: "Windows RE status: Enabled". */
export function winreEnabled(text: string): boolean | null {
  const m = /Windows RE status:\s*(\w+)/i.exec(text);
  return m ? /enabled/i.test(m[1]) : null;
}

/** Partitions start on 1 MiB boundaries (ideal) or at least 4 KiB ones (what an SSD needs). */
export function alignment(offsets: number[]): 'ideal' | 'ok' | 'misaligned' | 'unknown' {
  const known = offsets.filter((o) => o >= 0);
  if (!known.length) return 'unknown';
  if (known.some((o) => o % 4096 !== 0)) return 'misaligned';
  return known.every((o) => o % (1024 * 1024) === 0) ? 'ideal' : 'ok';
}

/** The checks after the move, worst first, for the screen and the reports. */
export function afterChecks(f: AfterFacts): CheckLine[] {
  const out: CheckLine[] = [];
  const sd = f.systemDisk;
  if (!sd) out.push({ level: 'attention', text: 'MendKit could not tell which drive the system started from.' });
  else if (f.planned && (f.planned.serial ? sd.serial === f.planned.serial : sd.size === f.planned.size && sd.name === f.planned.name)) out.push({ level: 'good', text: `The computer started from the new drive (${sd.name}).` });
  else if (f.planned) out.push({ level: 'problem', text: `The computer started from ${sd.name}, not the new drive (${f.planned.name}). Change the start-up order in the firmware settings, or take the old drive out.` });
  else out.push({ level: sd.media === 'SSD' ? 'good' : 'attention', text: `The computer started from ${sd.name}${sd.media ? ` (${sd.media})` : ''}.` });
  const t = trimOn(f.trimText);
  if (t === true) out.push({ level: 'good', text: f.platform === 'win32' ? 'TRIM is on: Windows tells the SSD which space is free, which keeps it fast.' : 'The SSD accepts TRIM (discard).' });
  else if (t === false) out.push({ level: 'attention', text: f.platform === 'win32' ? 'TRIM is off. Turn it on as administrator: fsutil behavior set DisableDeleteNotify 0' : 'The drive does not accept TRIM through this connection.' });
  else out.push({ level: 'info', text: 'TRIM could not be checked.' });
  if (f.platform === 'linux' && /fstrim:disabled/.test(f.trimText)) out.push({ level: 'attention', text: 'The weekly TRIM timer is off. Turn it on: sudo systemctl enable --now fstrim.timer' });
  const a = alignment(f.offsets);
  if (a === 'ideal') out.push({ level: 'good', text: 'Every partition starts on a 1 MB boundary (aligned).' });
  else if (a === 'ok') out.push({ level: 'good', text: 'Every partition is aligned to 4 KB, which is what an SSD needs.' });
  else if (a === 'misaligned') out.push({ level: 'problem', text: 'A partition is not aligned to 4 KB, which slows an SSD and wears it faster. This happens when an old drive from before 2010 is cloned; a fresh install fixes it.' });
  if (f.platform === 'win32') {
    const re = winreEnabled(f.reagentc ?? '');
    if (re === true) out.push({ level: 'good', text: 'The Windows recovery environment is set up on this drive.' });
    else if (re === false) out.push({ level: 'attention', text: 'The Windows recovery environment is off. As administrator: reagentc /enable. If that fails, the recovery partition did not come across; see the guide.' });
    const b = String(f.bitlocker ?? '');
    const before = String(f.bitlockerBefore ?? '');
    if (/suspended/i.test(b)) out.push({ level: 'attention', text: 'BitLocker protection is still paused. Turn it back on (Drive encryption, Resume).' });
    else if (/^on$/i.test(b)) out.push({ level: 'good', text: 'BitLocker is on and protecting the drive.' });
    else if (/^on$|suspended/i.test(before) && /off/i.test(b)) out.push({ level: 'attention', text: 'BitLocker was on before the move and is off now. Turn it back on if the customer wants the drive encrypted.' });
  }
  if ((f.unallocated ?? 0) > 1000 ** 3) out.push({ level: 'attention', text: `${gbs(f.unallocated!)} at the end of the drive is not used by any partition. Extend the Windows partition into it (Disk Management, Extend Volume).` });
  const order: Level[] = ['problem', 'attention', 'info', 'good'];
  return out.sort((x, y) => order.indexOf(x.level) - order.indexOf(y.level));
}

/** Windows: the facts after the move, as JSON (read-only; reagentc needs administrator rights to answer). */
export const SSD_AFTER_PS = `
$ErrorActionPreference='SilentlyContinue'
$p = Get-Partition -DriveLetter $env:SystemDrive.Substring(0,1)
$d = Get-Disk -Number $p.DiskNumber
$pd = Get-PhysicalDisk | Where-Object { $_.DeviceId -eq [string]$d.Number } | Select-Object -First 1
$parts = @(Get-Partition -DiskNumber $d.Number)
$end = ($parts | ForEach-Object { $_.Offset + $_.Size } | Measure-Object -Maximum).Maximum
$bl = Get-BitLockerVolume -MountPoint $env:SystemDrive
@{ id=[string]$d.Number; name=$d.FriendlyName; serial=([string]$d.SerialNumber).Trim(); size=$d.Size; media=[string]$pd.MediaType;
   trim=((fsutil behavior query DisableDeleteNotify) -join "\`n"); offsets=@($parts | ForEach-Object { $_.Offset });
   reagentc=((reagentc /info) -join "\`n"); bitlocker=$(if ($bl) { if ([string]$bl.VolumeStatus -eq 'FullyDecrypted') { 'off' } elseif ([string]$bl.ProtectionStatus -eq 'On') { 'on' } else { 'suspended' } } else { '' });
   unallocated=[int64]($d.Size - $end - 1MB) } | ConvertTo-Json -Compress -Depth 3`;

/** The JSON SSD_AFTER_PS prints, as the facts afterChecks reads. */
export function afterFactsFromWindows(r: any, planned: AfterFacts['planned'], bitlockerBefore = ''): AfterFacts {
  const offs = Array.isArray(r?.offsets) ? r.offsets : r?.offsets !== undefined ? [r.offsets] : [];
  return {
    platform: 'win32',
    systemDisk: r && r.id !== undefined ? { id: String(r.id), name: String(r.name ?? ''), serial: String(r.serial ?? ''), size: Number(r.size) || 0, media: /^(SSD|HDD)$/i.test(String(r.media ?? '')) ? String(r.media).toUpperCase() : '' } : null,
    planned,
    trimText: String(r?.trim ?? ''),
    offsets: offs.map(Number).filter((x: number) => Number.isFinite(x)),
    reagentc: String(r?.reagentc ?? ''),
    bitlocker: String(r?.bitlocker ?? ''),
    bitlockerBefore,
    unallocated: Math.max(0, Number(r?.unallocated) || 0),
  };
}
