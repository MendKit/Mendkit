/**
 * Reads what the new build check (src/engine/newbuild.ts) judges, on Windows and Linux. Only reads; no
 * Electron, so the real-machine checks in CI run it as the app does.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { BuildFacts, isPortable, lspciDevices, memoryFromDmidecode, memoryFromUdev } from '../engine/newbuild';
import { psList } from './hijackprobe';
import { powershellScript } from './system';

const run = (file: string, args: string[], timeout = 30000): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve) => execFile(file, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (e, out) => resolve({ code: e ? (typeof (e as any).code === 'number' ? (e as any).code : null) : 0, out: String(out ?? '') })));
const list = psList;
const read = (f: string): string | null => {
  try {
    return fs.readFileSync(f, 'utf8').trim();
  } catch {
    return null;
  }
};

export const WIN_BUILD = `
$ErrorActionPreference = 'SilentlyContinue'
$o = @{}
$o.memory = @(foreach ($m in @(Get-CimInstance Win32_PhysicalMemory)) { @{ slot = [string]$m.DeviceLocator; bank = [string]$m.BankLabel; size = [int64]$m.Capacity; speed = [int]$m.Speed; configured = [int]$m.ConfiguredClockSpeed; part = ([string]$m.PartNumber).Trim(); maker = ([string]$m.Manufacturer).Trim() } })
$o.slots = [int](@(Get-CimInstance Win32_PhysicalMemoryArray | Where-Object { $_.Use -eq 3 }) | Measure-Object -Property MemoryDevices -Sum).Sum
$o.chassis = @((Get-CimInstance Win32_SystemEnclosure).ChassisTypes | ForEach-Object { [int]$_ })
$o.battery = [bool](Get-CimInstance Win32_Battery)
$o.gpus = @(foreach ($g in @(Get-CimInstance Win32_VideoController)) { @{ name = [string]$g.Name; driver = [string]$g.DriverVersion; vendor = [string]$g.AdapterCompatibility; error = [int]$g.ConfigManagerErrorCode; res = [int]$g.CurrentHorizontalResolution } })
$media = @{}
foreach ($p in @(Get-PhysicalDisk)) { $media[[string]$p.DeviceId] = [string]$p.MediaType }
$o.disks = @(foreach ($d in @(Get-Disk)) { $parts = [int64](@(Get-Partition -DiskNumber $d.Number) | Measure-Object -Property Size -Sum).Sum; @{ number = [string]$d.Number; name = [string]$d.FriendlyName; size = [int64]$d.Size; style = [string]$d.PartitionStyle; parts = $parts; system = ([bool]$d.IsSystem -or [bool]$d.IsBoot); media = $media[[string]$d.Number]; bus = [string]$d.BusType } })
$o.devices = @(foreach ($p in @(Get-CimInstance Win32_PnPEntity | Where-Object { $_.ConfigManagerErrorCode -ne 0 -and $_.ConfigManagerErrorCode -ne 22 })) { @{ name = [string]$(if ($p.Name) { $p.Name } else { $p.PNPDeviceID }); code = [int]$p.ConfigManagerErrorCode } })
$b = Get-CimInstance Win32_BIOS
$bb = Get-CimInstance Win32_BaseBoard
$date = $null
if ($b.ReleaseDate) { $date = $b.ReleaseDate.ToString('yyyy-MM-dd') }
$o.firmware = @{ vendor = [string]$b.Manufacturer; version = [string]$b.SMBIOSBIOSVersion; date = $date; board = [string]$bb.Product; boardMaker = [string]$bb.Manufacturer }
$o.secureBoot = $null
try { $o.secureBoot = [bool](Confirm-SecureBootUEFI -ErrorAction Stop) } catch { }
# Without administrator rights Confirm-SecureBootUEFI is refused; Windows keeps the state where anyone can read it.
if ($null -eq $o.secureBoot) { $sbs = (Get-ItemProperty -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\SecureBoot\\State' -Name UEFISecureBootEnabled -ErrorAction SilentlyContinue).UEFISecureBootEnabled; if ($null -ne $sbs) { $o.secureBoot = ($sbs -eq 1) } }
$o.tpm = $null
$t = Get-CimInstance -Namespace 'root\\cimv2\\Security\\MicrosoftTpm' -ClassName Win32_Tpm
if ($t) { $o.tpm = @{ present = [bool]$t.IsEnabled_InitialValue; version = [string]$t.SpecVersion } }
# With administrator rights, no Win32_Tpm means no chip switched on. Without them Win32_Tpm is refused, but Device
# Manager lists the chip (with its version in its name) for anyone.
elseif (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { $o.tpm = @{ present = $false; version = '' } }
else { $tp = @(Get-CimInstance Win32_PnPEntity -Filter "PNPClass='SecurityDevices'" | Where-Object { $_.Name -match 'Trusted Platform Module' -and $_.ConfigManagerErrorCode -eq 0 })[0]; if ($tp) { $o.tpm = @{ present = $true; version = [string]([regex]::Match([string]$tp.Name, '\\d+\\.\\d+').Value) } } }
$cs = Get-CimInstance Win32_ComputerSystem
$cpu = @(Get-CimInstance Win32_Processor)[0]
$o.virt = $null
if ($cs.HypervisorPresent) { $o.virt = $true } elseif ($null -ne $cpu.VirtualizationFirmwareEnabled) { $o.virt = [bool]$cpu.VirtualizationFirmwareEnabled }
$lic = @(Get-CimInstance SoftwareLicensingProduct -Filter "ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f' AND PartialProductKey IS NOT NULL")
$o.activated = $null
if ($lic.Count) { $o.activated = [bool]($lic | Where-Object { $_.LicenseStatus -eq 1 }) }
# Wired Ethernet only (NdisPhysicalMedium 14, 802.3): not Wi-Fi, Bluetooth, mobile broadband or VPN adapters.
$o.links = @(foreach ($n in @(Get-NetAdapter -Physical | Where-Object { $_.Status -eq 'Up' -and $_.NdisPhysicalMedium -eq 14 })) { @{ name = [string]$n.Name; speed = [int64]$n.ReceiveLinkSpeed } })
$o | ConvertTo-Json -Depth 5 -Compress
`;

async function windowsFacts(): Promise<BuildFacts> {
  const r = await powershellScript(WIN_BUILD, 120000);
  const f: BuildFacts = { platform: 'win32', laptop: null, memory: null, slots: null, gpus: null, disks: null, devices: null, firmware: null, secureBoot: null, tpm: null, virtualization: null, activated: null, links: null };
  if (!r) return f;
  f.laptop = isPortable(list(r.chassis).map(Number), !!r.battery);
  f.memory = list(r.memory).map((m: any) => ({ slot: String(m.slot ?? ''), bank: String(m.bank ?? ''), sizeGb: Math.round(Number(m.size) / 1024 ** 3), speed: Number(m.speed) || null, configured: Number(m.configured) || null, part: String(m.part ?? ''), maker: String(m.maker ?? '') }));
  f.slots = Number(r.slots) || null;
  const gpus = list(r.gpus);
  // On a desktop only the adapter driving a screen has a current resolution.
  f.gpus = gpus.map((g: any) => ({ name: String(g.name), driver: String(g.driver ?? ''), vendor: String(g.vendor ?? ''), error: Number(g.error) || 0, active: Number(g.res) > 0, basic: /Microsoft Basic Display|Microsoft Basic Render/i.test(String(g.name)) }));
  f.disks = list(r.disks).map((d: any) => {
    const size = Number(d.size) || 0;
    const free = Math.max(0, size - (Number(d.parts) || 0));
    // GPT keeps about 1 MB at each end; anything under a gigabyte is not worth mentioning.
    return { id: String(d.number), name: String(d.name), sizeGb: Math.round(size / 1e9), style: String(d.style ?? ''), unallocatedGb: free > 1.5e9 && !/raw/i.test(String(d.style)) ? Math.round(free / 1e9) : 0, system: !!d.system, media: String(d.media ?? '') };
  });
  f.devices = list(r.devices).map((d: any) => ({ name: String(d.name), code: Number(d.code) || 0 }));
  f.firmware = r.firmware ? { vendor: String(r.firmware.vendor ?? ''), version: String(r.firmware.version ?? ''), date: r.firmware.date ? String(r.firmware.date) : null, board: String(r.firmware.board ?? ''), boardMaker: String(r.firmware.boardMaker ?? '') } : null;
  f.secureBoot = typeof r.secureBoot === 'boolean' ? r.secureBoot : null;
  f.tpm = r.tpm ? { present: !!r.tpm.present, version: String(r.tpm.version ?? '') } : null;
  f.virtualization = typeof r.virt === 'boolean' ? r.virt : null;
  f.activated = typeof r.activated === 'boolean' ? r.activated : null;
  f.links = list(r.links).map((l: any) => ({ name: String(l.name), speedMbps: Math.round(Number(l.speed) / 1e6) }));
  return f;
}

async function linuxFacts(elevated: boolean): Promise<BuildFacts> {
  const f: BuildFacts = { platform: 'linux', elevated, laptop: null, memory: null, slots: null, gpus: null, disks: null, devices: null, firmware: null, secureBoot: null, tpm: null, virtualization: null, activated: null, links: null };
  const dmi = (n: string) => read(path.join('/sys/class/dmi/id', n));
  let battery = false;
  try {
    battery = fs.readdirSync('/sys/class/power_supply').some((n) => /^BAT/i.test(n));
  } catch {
    /* none */
  }
  const chassis = Number(dmi('chassis_type'));
  f.laptop = isPortable(Number.isFinite(chassis) && chassis ? [chassis] : [], battery);
  const udev = await run('udevadm', ['info', '--query=property', '--path=/sys/devices/virtual/dmi/id']);
  const mem = udev.code === 0 ? memoryFromUdev(udev.out) : null;
  if (mem && mem.sticks.length) {
    f.memory = mem.sticks;
    f.slots = mem.slots;
  } else if (elevated) {
    const d = await run('dmidecode', ['-t', '17']);
    if (d.code === 0) {
      const m = memoryFromDmidecode(d.out);
      f.memory = m.sticks;
      f.slots = m.slots;
    }
  }
  const pci = await run('lspci', ['-nnk']);
  if (pci.code === 0) {
    const devs = lspciDevices(pci.out);
    const cards: { vendor: string; connected: boolean; slot: string }[] = [];
    try {
      for (const c of fs.readdirSync('/sys/class/drm').filter((n) => /^card\d+$/.test(n))) {
        const dev = fs.realpathSync(path.join('/sys/class/drm', c, 'device'));
        const connected = fs.readdirSync('/sys/class/drm').filter((n) => n.startsWith(`${c}-`)).some((n) => read(path.join('/sys/class/drm', n, 'status')) === 'connected');
        cards.push({ vendor: read(path.join(dev, 'vendor')) ?? '', connected, slot: path.basename(dev).replace(/^0000:/, '') });
      }
    } catch {
      /* no DRM devices (a container or a server) */
    }
    f.gpus = devs
      .filter((d) => /VGA|3D|Display/i.test(d.cls))
      .map((d) => {
        const card = cards.find((c) => c.slot === d.slot);
        return { name: d.name, driver: d.driver ?? '', vendor: '', error: 0, active: card ? card.connected : null, basic: !d.driver || /^(vesa|fbdev|simpledrm|efifb)$/.test(d.driver) };
      });
    f.devices = devs.filter((d) => !d.driver && /Network|Ethernet|Wireless|VGA|3D|Audio|USB controller|SATA|Non-Volatile|RAID/i.test(d.cls)).map((d) => ({ name: `${d.name} (${d.cls})`, code: 0 }));
  }
  const ls = await run('lsblk', ['-J', '-b', '-o', 'NAME,TYPE,SIZE,PTTYPE,FSTYPE,MOUNTPOINT,ROTA,MODEL']);
  if (ls.code === 0) {
    try {
      const all = JSON.parse(ls.out).blockdevices ?? [];
      const mountsOf = (n: any): string[] => [n.mountpoint, ...(n.children ?? []).flatMap(mountsOf)].filter(Boolean);
      f.disks = all
        .filter((d: any) => d.type === 'disk' && !/^(loop|zram|ram|sr)/.test(d.name) && Number(d.size) > 1e9)
        .map((d: any) => {
          const size = Number(d.size);
          const parts = (d.children ?? []).filter((c: any) => c.type === 'part').reduce((n: number, c: any) => n + Number(c.size), 0);
          const used = !!d.pttype || !!d.fstype || (d.children ?? []).length > 0;
          const free = size - parts;
          return { id: String(d.name), name: `${d.model ? String(d.model).trim() : d.name} (/dev/${d.name})`, sizeGb: Math.round(size / 1e9), style: used ? String(d.pttype || d.fstype || 'used') : 'raw', unallocatedGb: used && d.pttype && free > 1.5e9 ? Math.round(free / 1e9) : 0, system: mountsOf(d).includes('/'), media: d.rota === true || d.rota === '1' || d.rota === 1 ? 'HDD (rotational)' : 'SSD' };
        });
    } catch {
      /* unreadable */
    }
  }
  f.firmware = dmi('bios_version') ? { vendor: dmi('bios_vendor') ?? '', version: dmi('bios_version') ?? '', date: (() => { const d = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(dmi('bios_date') ?? ''); return d ? `${d[3]}-${d[1]}-${d[2]}` : null; })(), board: dmi('board_name') ?? '', boardMaker: dmi('board_vendor') ?? '' } : null;
  try {
    const sb = fs.readdirSync('/sys/firmware/efi/efivars').find((n) => n.startsWith('SecureBoot-'));
    if (sb) f.secureBoot = fs.readFileSync(path.join('/sys/firmware/efi/efivars', sb)).at(-1) === 1;
  } catch {
    /* legacy BIOS start or no access */
  }
  f.tpm = fs.existsSync('/sys/class/tpm/tpm0') ? { present: true, version: read('/sys/class/tpm/tpm0/tpm_version_major') ?? '' } : null;
  try {
    f.links = fs
      .readdirSync('/sys/class/net')
      .filter((n) => fs.existsSync(path.join('/sys/class/net', n, 'device')) && !fs.existsSync(path.join('/sys/class/net', n, 'wireless')) && read(path.join('/sys/class/net', n, 'operstate')) === 'up')
      .map((n) => ({ name: n, speedMbps: Number(read(path.join('/sys/class/net', n, 'speed'))) || 0 }));
  } catch {
    f.links = null;
  }
  return f;
}

export async function readBuildFacts(opts: { elevated: boolean }): Promise<BuildFacts> {
  if (process.platform === 'win32') return windowsFacts();
  if (process.platform === 'linux') return linuxFacts(opts.elevated);
  throw new Error('The new build check is for Windows and Linux computers.');
}
