/**
 * New build check: the mistakes a freshly built (or freshly repaired) desktop computer often has, found in
 * one read-only pass. Memory running below its rated speed (XMP or EXPO left off), two memory sticks on one
 * channel, the monitor plugged into the motherboard instead of the graphics card, no graphics driver, a new
 * drive that is not set up yet, unused space left at the end of a cloned drive, devices without a driver,
 * Secure Boot or the security chip off, a wired network stuck at 100 Mbps, and an old firmware version.
 *
 * src/main/newbuild.ts reads the computer (Windows and Linux); this file judges it. Nothing changes.
 */
import { Level } from './types';

export interface MemoryStick {
  slot: string;
  bank: string;
  sizeGb: number;
  /** The module's own rated speed in MT/s as the firmware reports it (usually the standard JEDEC speed). */
  speed: number | null;
  /** The speed it runs at now, in MT/s. */
  configured: number | null;
  part: string;
  maker: string;
}

export interface BuildFacts {
  platform: 'win32' | 'linux';
  /** MendKit has administrator rights (Linux: dmidecode can be used). */
  elevated?: boolean;
  laptop: boolean | null;
  memory: MemoryStick[] | null;
  slots: number | null;
  gpus: { name: string; driver: string; vendor: string; error: number; active: boolean | null; basic: boolean }[] | null;
  disks: { id: string; name: string; sizeGb: number; style: string; unallocatedGb: number; system: boolean; media: string }[] | null;
  devices: { name: string; code: number }[] | null;
  firmware: { vendor: string; version: string; date: string | null; board: string; boardMaker: string } | null;
  secureBoot: boolean | null;
  tpm: { present: boolean; version: string } | null;
  virtualization: boolean | null;
  activated: boolean | null;
  links: { name: string; speedMbps: number }[] | null;
}

export type BuildAction = 'disk-management' | 'device-manager' | 'stress' | 'memtest' | 'firmware-help' | 'drivers';

export interface BuildCheck {
  id: string;
  level: Level;
  title: string;
  message: string;
  items?: string[];
  actions?: BuildAction[];
}

const SPEEDS = [1600, 1866, 2133, 2400, 2666, 2800, 2933, 3000, 3200, 3333, 3466, 3600, 3733, 3866, 4000, 4133, 4266, 4400, 4600, 4800, 5200, 5600, 6000, 6200, 6400, 6600, 6800, 7000, 7200, 7600, 8000, 8200, 8400];

/**
 * The speed a memory kit is sold at, read from its part number where makers write it there:
 * "CMK32GX4M2E3200C16" (3200), "F4-3600C16-16GVKC" (3600), "KF560C36BBEK2-32" (Kingston: 6000),
 * "BL2K16G36C16U4B" (Crucial Ballistix: 3600). Null when the part number does not say.
 */
export function partNumberSpeed(part: string): number | null {
  const p = part.toUpperCase().replace(/\s+/g, '');
  // Two digits for hundreds of MT/s, with the odd standard speeds spelled out.
  const hundreds = (d: string): number | null => {
    const odd: Record<string, number> = { '18': 1866, '21': 2133, '26': 2666, '29': 2933, '34': 3466, '37': 3733, '38': 3866, '41': 4133, '42': 4266 };
    const v = odd[d] ?? Number(d) * 100;
    return SPEEDS.includes(v) ? v : null;
  };
  const kingston = /^KF[3-5](\d{2})C/.exec(p) ?? /^KVR(\d{2})/.exec(p);
  if (kingston) return hundreds(kingston[1]);
  const four = [...p.matchAll(/(\d{4})/g)].map((m) => Number(m[1])).filter((n) => SPEEDS.includes(n));
  if (four.length) return Math.max(...four);
  const ballistix = /G(\d{2})C\d{2}/.exec(p);
  return ballistix ? hundreds(ballistix[1]) : null;
}

/**
 * The channel a slot belongs to, from names such as "DIMM_A2", "ChannelB-DIMM0", "A1" or "P0 CHANNEL B".
 * Intel boards since 12th gen name DDR5 slots per memory controller: "Controller0-ChannelA-DIMM1" and
 * "Controller1-ChannelA-DIMM1" are two different channels (0A and 1A), which is how two sticks run dual channel.
 */
export function channelOf(slot: string, bank = ''): string | null {
  for (const s of [slot, bank]) {
    const m = /channel\s*([A-H])\b|channel([A-H])/i.exec(s) ?? /DIMM[_\s-]?([A-H])\d/i.exec(s) ?? /^([A-H])\d$/i.exec(s.trim()) ?? /\bCHANNEL\s+([A-H])\b/i.exec(s);
    if (m) {
      const ctl = /controller\s*(\d+)/i.exec(s)?.[1] ?? '';
      return `${ctl}${(m[1] ?? m[2]).toUpperCase()}`;
    }
  }
  return null;
}

/** SMBIOS chassis types: portable ones (laptop, notebook, tablet...), and ones that are clearly desktops. */
const PORTABLE_CHASSIS = [8, 9, 10, 11, 14, 30, 31, 32];
const DESKTOP_CHASSIS = [3, 4, 5, 6, 7, 13, 15, 16, 24, 35, 36];
/** A laptop has a portable chassis; a battery alone is not enough, because a UPS on USB reports one too. */
export function isPortable(chassis: number[], battery: boolean): boolean {
  if (chassis.some((c) => PORTABLE_CHASSIS.includes(c))) return true;
  if (chassis.some((c) => DESKTOP_CHASSIS.includes(c))) return false;
  return battery;
}

export const GPU_VENDOR = (name: string, vendor: string) => {
  const t = `${name} ${vendor}`;
  if (/nvidia|geforce|quadro|rtx|gtx/i.test(t)) return 'nvidia';
  // Arc cards have a model number (A380, A770, B580); "Intel Arc Graphics" alone is a Core Ultra's built-in graphics.
  if (/intel/i.test(t) && /arc(\(tm\))?\s*(pro\s*)?[ab]\d{2,3}\b/i.test(name)) return 'intel-arc';
  if (/intel/i.test(t)) return 'intel';
  // Built into Ryzen processors: "AMD Radeon(TM) Graphics", "Radeon Vega 8 Graphics", "AMD Radeon 780M Graphics".
  if (/radeon\s*(\(tm\)\s*)?(graphics|vega \d+ graphics)$|radeon\(tm\) graphics|amd radeon graphics|radeon\s*(\(tm\)\s*)?\d{3}m\b/i.test(name)) return 'amd-igpu';
  if (/amd|radeon|ati/i.test(t)) return 'amd';
  return 'other';
};
const discrete = (v: string) => v === 'nvidia' || v === 'amd' || v === 'intel-arc';

export function buildChecks(f: BuildFacts, now = new Date()): BuildCheck[] {
  const out: BuildCheck[] = [];
  const add = (c: BuildCheck) => out.push(c);
  const desktop = f.laptop === false;

  // Memory: speed, then channels.
  if (f.memory === null) add({ id: 'memory', level: 'skipped', title: 'Memory', message: f.platform === 'linux' ? (f.elevated ? 'The memory details could not be read: install the dmidecode package, then check again.' : 'The memory details could not be read without administrator rights on this system. Start MendKit with sudo, or install dmidecode and check again.') : 'The memory details could not be read.' });
  else if (f.memory.length) {
    const sticks = f.memory;
    const total = sticks.reduce((n, s) => n + s.sizeGb, 0);
    const items = sticks.map((s) => `${s.slot || s.bank || 'Slot'}: ${s.sizeGb} GB${s.configured ? ` at ${s.configured} MT/s` : ''}${s.speed ? ` (module standard ${s.speed})` : ''}${s.part ? `, ${s.maker ? `${s.maker} ` : ''}${s.part}` : ''}`);
    const kit = Math.max(0, ...sticks.map((s) => partNumberSpeed(s.part) ?? 0));
    const running = Math.min(...sticks.map((s) => s.configured ?? Infinity));
    const standard = Math.min(...sticks.map((s) => s.speed ?? Infinity));
    if (Number.isFinite(running) && kit && desktop && running < kit * 0.92)
      add({ id: 'memory-speed', level: 'attention', title: `Memory runs at ${running} MT/s, but the kit looks rated for ${kit}`, message: 'The part number says this memory is sold to run faster than it does now. Turn on its speed profile in the firmware settings (called XMP on Intel boards, EXPO or DOCP on AMD), save, and run the memory and stress tests afterwards to make sure it is stable.', items, actions: ['firmware-help', 'memtest'] });
    else if (Number.isFinite(running) && Number.isFinite(standard) && running < standard * 0.92)
      add({ id: 'memory-speed', level: 'attention', title: `Memory runs at ${running} MT/s, below its standard ${standard}`, message: 'The memory runs slower than even its own standard speed. Mixed sticks run at the speed of the slowest; otherwise check the firmware memory settings, or update the firmware.', items, actions: ['firmware-help'] });
    else add({ id: 'memory-speed', level: 'good', title: `Memory: ${total} GB${Number.isFinite(running) ? ` at ${running} MT/s` : ''}`, message: kit && running >= kit * 0.92 ? 'Running at the speed the kit is sold at.' : 'Running at its rated speed.', items });

    const chans = sticks.map((s) => channelOf(s.slot, s.bank));
    const slots = f.slots ?? 0;
    if (sticks.length === 2 && slots >= 4 && chans[0] && chans[0] === chans[1] && desktop)
      add({ id: 'memory-channels', level: 'attention', title: /^[A-H]$/.test(chans[0]) ? `Both memory sticks are on channel ${chans[0]}` : 'Both memory sticks are on the same memory channel', message: 'Two sticks on one channel run at half the bandwidth. Move one to the other channel; the board manual names the slots to use for two sticks (usually the second and fourth slot from the processor, often labelled A2 and B2).', items });
    else if (sticks.length === 1 && slots >= 2)
      add({ id: 'memory-channels', level: 'info', title: 'One memory stick', message: `It works, but a second matching stick (in the slot the board manual names) doubles the memory bandwidth, which helps games and the built-in graphics. ${slots} slots in total.` });
    else if (new Set(sticks.map((s) => `${s.sizeGb}|${s.part}`)).size > 1)
      add({ id: 'memory-channels', level: 'info', title: 'The memory sticks are not a matched set', message: 'Different sizes or models usually work, but all run at the speed of the slowest, and some boards are less stable with mixed memory. Run the memory test.', items, actions: ['memtest'] });
    else if (slots) add({ id: 'memory-channels', level: 'good', title: `${sticks.length} of ${slots} memory slots used`, message: sticks.length > 1 ? 'A matched set.' : 'One stick.' });
  }

  // Graphics.
  if (f.gpus === null) add({ id: 'graphics', level: 'skipped', title: 'Graphics', message: f.platform === 'linux' ? 'The graphics cards could not be read: the lspci program (in the pciutils package) is missing. Install pciutils, then check again.' : 'The graphics cards could not be read.' });
  else {
    const basic = f.gpus.filter((g) => g.basic);
    const broken = f.gpus.filter((g) => !g.basic && g.error);
    if (basic.length)
      add({
        id: 'graphics-driver',
        level: 'problem',
        title: 'The graphics card has no driver',
        message:
          f.platform === 'win32'
            ? `${basic.map((g) => g.name).join(', ')}: Windows is using its basic display driver, so games, video and extra monitors will not work properly. Install the driver from NVIDIA, AMD or Intel (or the maker's tool on the Updates screen).`
            : `${basic.map((g) => g.name).join(', ')}: no graphics driver is in use, so games, video and extra monitors will not work properly. Install one: on Ubuntu and Mint, Additional Drivers (or Driver Manager); for NVIDIA, the recommended nvidia driver package.`,
        actions: ['drivers'],
      });
    if (broken.length) add({ id: 'graphics-error', level: 'problem', title: 'The graphics card reports a problem', message: `${broken.map((g) => `${g.name} (Device Manager code ${g.error})`).join(', ')}. Reinstall its driver; if that does not help, reseat the card and check its power cables.`, actions: ['device-manager', 'drivers'] });
    const vendors = f.gpus.map((g) => ({ ...g, kind: GPU_VENDOR(g.name, g.vendor) }));
    const dgpu = vendors.filter((g) => discrete(g.kind));
    const igpuActive = vendors.filter((g) => !discrete(g.kind) && g.active === true);
    if (desktop && dgpu.length && igpuActive.length && dgpu.every((g) => g.active === false))
      add({ id: 'graphics-port', level: 'problem', title: 'The monitor is plugged into the motherboard', message: `The screen is driven by ${igpuActive[0].name}, not the graphics card (${dgpu[0].name}). Move the monitor cable to a port on the graphics card itself, lower down at the back.` });
    if (!f.gpus.length) add({ id: 'graphics', level: 'info', title: 'No graphics adapter was listed', message: 'Normal on a virtual machine or a server. On a desktop, check the graphics card is seated and powered.' });
    else if (!basic.length && !broken.length) add({ id: 'graphics', level: 'good', title: `Graphics: ${f.gpus.map((g) => g.name).join(', ')}`, message: `Driver ${f.gpus.map((g) => g.driver).filter(Boolean).join(', ') || 'installed'}.` });
  }

  // Drives.
  if (f.disks === null) add({ id: 'drives', level: 'skipped', title: 'Drives', message: 'The drives could not be read.' });
  else {
    const raw = f.disks.filter((d) => /raw|unknown|^$/i.test(d.style) && !d.system && d.sizeGb > 1);
    if (raw.length) add({ id: 'drives-new', level: 'attention', title: `${raw.length} drive${raw.length === 1 ? ' is' : 's are'} not set up yet`, message: f.platform === 'win32' ? 'A new drive does not show in File Explorer until it is set up. Open Disk Management, choose GPT when it asks to initialise the disk, then right-click the unallocated space and make a New Simple Volume.' : 'A new drive needs a partition table and a file system before it can be used. Use the Disks app (or GParted) to create them.', items: raw.map((d) => `${d.name}, ${d.sizeGb} GB`), actions: ['disk-management'] });
    const spare = f.disks.filter((d) => !raw.includes(d) && d.unallocatedGb >= 1);
    for (const d of spare)
      add({ id: `drives-spare-${d.id}`, level: 'attention', title: `${d.unallocatedGb} GB of ${d.name} is not used`, message: d.system ? 'There is unused space on the system drive, usually left after copying a smaller drive to a bigger one. Extend the system partition into it (Disk Management can when the space is right after it; otherwise a partition tool is needed because the recovery partition is in the way).' : 'Part of this drive is not in any partition. Make a new partition in it, or extend the one beside it.', items: [`${d.name}: ${d.sizeGb} GB, ${d.unallocatedGb} GB not used`], actions: ['disk-management'] });
    const hdd = f.disks.find((d) => d.system && /hdd|rotational/i.test(d.media));
    if (hdd) add({ id: 'drives-hdd', level: 'info', title: 'The system is on a hard drive', message: 'A solid-state drive (SSD) starts and runs the computer several times faster. Worth suggesting.' });
    if (!raw.length && !spare.length) add({ id: 'drives', level: 'good', title: `${f.disks.length} drive${f.disks.length === 1 ? '' : 's'} set up`, message: 'Every drive has partitions and no large unused space.', items: f.disks.map((d) => `${d.name}, ${d.sizeGb} GB${d.media ? `, ${d.media}` : ''}`) });
  }

  // Devices without a driver.
  if (f.devices === null) add({ id: 'devices', level: 'skipped', title: 'Devices', message: f.platform === 'linux' ? 'The device list could not be read: the lspci program (in the pciutils package) is missing.' : 'The device list could not be read.' });
  else if (f.devices.length) add({ id: 'devices', level: 'problem', title: `${f.devices.length} device${f.devices.length === 1 ? ' has' : 's have'} no working driver`, message: f.platform === 'win32' ? 'Install the motherboard chipset, network and audio drivers from the board maker\'s support page, then check Device Manager again.' : 'Check for a driver package for these (on Ubuntu and Mint: Driver Manager or Additional Drivers).', items: f.devices.slice(0, 20).map((d) => (d.code ? `${d.name} (code ${d.code})` : d.name)), actions: ['device-manager', 'drivers'] });
  else add({ id: 'devices', level: 'good', title: 'Every device has a driver', message: 'Nothing in Device Manager reports a problem.' });

  // Firmware, Secure Boot, TPM, virtualization, activation.
  if (f.firmware) {
    // A date alone is read as midnight UTC, which shows as the day before west of Greenwich: read it as midday.
    const d = f.firmware.date ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(f.firmware.date) ? `${f.firmware.date}T12:00:00` : f.firmware.date) : null;
    const months = d && !isNaN(d.getTime()) ? (now.getTime() - d.getTime()) / (30.44 * 86400000) : null;
    const who = [f.firmware.boardMaker, f.firmware.board].filter(Boolean).join(' ');
    add({ id: 'firmware', level: months !== null && months > 18 ? 'info' : 'good', title: `Firmware ${f.firmware.version}${d && !isNaN(d.getTime()) ? `, ${d.toLocaleDateString()}` : ''}`, message: months !== null && months > 18 ? `This firmware is ${Math.floor(months / 12) >= 2 ? `more than ${Math.floor(months / 12)} years` : 'over a year'} old. Check the support page for ${who ? `the ${who}` : 'the motherboard'} for a newer one, especially with a newer processor or memory problems. Save the BitLocker key first if the drive is encrypted.` : `${who ? `${who}. ` : ''}Recent enough.`, actions: months !== null && months > 18 ? ['firmware-help'] : [] });
  }
  if (f.secureBoot === false) add({ id: 'secure-boot', level: 'attention', title: 'Secure Boot is off', message: 'Windows 11 and the anti-cheat in many games need it. Turn it on in the firmware settings (Boot or Security section); the drive must use GPT and the firmware must be in UEFI mode.', actions: ['firmware-help'] });
  else if (f.secureBoot === true) add({ id: 'secure-boot', level: 'good', title: 'Secure Boot is on', message: 'As Windows 11 and game anti-cheat expect.' });
  if (f.tpm && !f.tpm.present) add({ id: 'tpm', level: 'attention', title: 'The security chip (TPM) is off', message: 'Windows 11 needs it. Turn on Intel PTT or AMD fTPM in the firmware settings.', actions: ['firmware-help'] });
  else if (f.tpm?.present) {
    const v = f.tpm.version.split(',')[0].trim();
    add({ id: 'tpm', level: v && Number(v) < 2 ? 'attention' : 'good', title: `Security chip (TPM${v ? ` ${v}` : ''}) is on`, message: v && Number(v) < 2 ? 'Windows 11 needs version 2.0. Some boards can switch to 2.0 in the firmware settings or with a firmware update.' : 'Ready for Windows 11 and BitLocker.' });
  }
  if (f.virtualization === false) add({ id: 'virtualization', level: 'info', title: 'Virtualization is off in the firmware', message: 'Only needed for virtual machines, Android apps and some security features. Turn on Intel VT-x or AMD SVM in the firmware settings if the customer wants those.' });
  if (f.activated === false) add({ id: 'activation', level: 'attention', title: 'Windows is not activated', message: 'Activate it in Settings, System, Activation with the customer\'s product key, or by signing in with the Microsoft account that holds a digital licence.' });
  else if (f.activated === true) add({ id: 'activation', level: 'good', title: 'Windows is activated', message: '' });

  // Wired network speed.
  for (const l of f.links ?? []) {
    if (l.speedMbps > 0 && l.speedMbps < 1000) add({ id: `link-${l.name}`, level: 'attention', title: `${l.name} is connected at ${l.speedMbps} Mbps`, message: 'A wired connection normally runs at 1000 Mbps or more. 100 Mbps usually means a damaged or old cable (only four of its eight wires work), or an old switch. Try another cable.' });
  }
  const order: Level[] = ['problem', 'attention', 'skipped', 'info', 'good'];
  return out.sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
}

/** Memory from systemd's udev database (no administrator rights needed): MEMORY_DEVICE_n_* properties. */
export function memoryFromUdev(text: string): { sticks: MemoryStick[]; slots: number | null } | null {
  const props: Record<string, string> = {};
  for (const l of text.split('\n')) {
    const m = /^(?:E: )?(MEMORY_[A-Z0-9_]+)=(.*)$/.exec(l.trim());
    if (m) props[m[1]] = m[2];
  }
  const ids = [...new Set(Object.keys(props).map((k) => /^MEMORY_DEVICE_(\d+)_/.exec(k)?.[1]).filter(Boolean))] as string[];
  if (!ids.length) return null;
  const sticks: MemoryStick[] = [];
  for (const i of ids.sort((a, b) => Number(a) - Number(b))) {
    const g = (k: string) => props[`MEMORY_DEVICE_${i}_${k}`];
    if (g('PRESENT') === '0' || !Number(g('SIZE'))) continue;
    sticks.push({ slot: g('LOCATOR') ?? '', bank: g('BANK_LOCATOR') ?? '', sizeGb: Math.round(Number(g('SIZE')) / 1024 ** 3), speed: Number(g('SPEED_MTS')) || null, configured: Number(g('CONFIGURED_SPEED_MTS')) || null, part: (g('PART_NUMBER') ?? '').trim(), maker: (g('MANUFACTURER') ?? '').trim() });
  }
  return { sticks, slots: Number(props.MEMORY_ARRAY_NUM_DEVICES) || ids.length };
}

/** Memory from "dmidecode -t 17" (needs administrator rights). */
export function memoryFromDmidecode(text: string): { sticks: MemoryStick[]; slots: number } {
  const blocks = text.split(/\n(?=Handle )/).filter((b) => /Memory Device/.test(b));
  const sticks: MemoryStick[] = [];
  for (const b of blocks) {
    const g = (k: string) => new RegExp(`^\\s*${k}:\\s*(.+)$`, 'm').exec(b)?.[1].trim() ?? '';
    const size = g('Size');
    const m = /(\d+)\s*(GB|MB|TB)/i.exec(size);
    if (!m) continue;
    const gb = Number(m[1]) / (m[2].toUpperCase() === 'MB' ? 1024 : m[2].toUpperCase() === 'TB' ? 1 / 1024 : 1);
    const mts = (s: string) => Number(/(\d+)\s*MT\/s|(\d+)\s*MHz/.exec(s)?.slice(1).find(Boolean)) || null;
    sticks.push({ slot: g('Locator'), bank: g('Bank Locator'), sizeGb: Math.round(gb), speed: mts(g('Speed')), configured: mts(g('Configured Memory Speed')) ?? mts(g('Configured Clock Speed')), part: g('Part Number'), maker: g('Manufacturer') });
  }
  return { sticks, slots: blocks.length };
}

/** Graphics, network and storage controllers from "lspci -nnk", with the driver in use (if any). */
export function lspciDevices(text: string): { name: string; cls: string; driver: string | null; slot: string }[] {
  const out: { name: string; cls: string; driver: string | null; slot: string }[] = [];
  for (const block of text.split(/\n(?=\S)/)) {
    const head = /^(\S+)\s+([^:]+?)\s*\[[0-9a-f]{4}\]:\s*(.+)$/i.exec(block.split('\n')[0]);
    if (!head) continue;
    const driver = /Kernel driver in use:\s*(\S+)/.exec(block)?.[1] ?? null;
    out.push({ slot: head[1], cls: head[2], name: head[3].replace(/\s*\[[0-9a-f]{4}:[0-9a-f]{4}\]/i, '').replace(/\s*\(rev [0-9a-f]+\)$/i, ''), driver });
  }
  return out;
}
