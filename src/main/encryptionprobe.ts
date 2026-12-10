/**
 * Reads drive encryption and recovery key facts for src/engine/encryption.ts. Only reads; no Electron, so the
 * real-machine checks in CI run it as the app does.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import { cryptoUserTypes, EncryptionFacts, isMount, luksFromLsblk, parseFdesetup, tpmLines } from '../engine/encryption';
import { psList } from './hijackprobe';
import { powershellScript } from './system';

const run = (file: string, args: string[], timeout = 30000): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve) => execFile(file, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (e, out) => resolve({ code: e ? (typeof (e as any).code === 'number' ? (e as any).code : null) : 0, out: String(out ?? '') })));
const list = psList;

export const WIN_ENCRYPTION = `
$ErrorActionPreference = 'SilentlyContinue'
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$o = @{ admin = $admin }
$sh = New-Object -ComObject Shell.Application
$o.quick = @(foreach ($d in @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3')) { @{ mount = [string]$d.DeviceID; state = [int]$sh.NameSpace("$($d.DeviceID)\\").Self.ExtendedProperty('System.Volume.BitLockerProtection') } })
$o.volumes = $null
if ($admin -and (Get-Command Get-BitLockerVolume -ErrorAction SilentlyContinue)) {
  $counts = @{}
  foreach ($e in @(Get-CimInstance -Namespace 'root\\cimv2\\Security\\MicrosoftVolumeEncryption' -ClassName Win32_EncryptableVolume)) { if ($e.DriveLetter) { $r = Invoke-CimMethod -InputObject $e -MethodName GetSuspendCount; $counts[[string]$e.DriveLetter] = [int]$r.SuspendCount } }
  $o.volumes = @(foreach ($v in @(Get-BitLockerVolume)) { $m = [string]$v.MountPoint; @{ mount = $m; type = [string]$v.VolumeType; status = [string]$v.VolumeStatus; protection = [string]$v.ProtectionStatus; percent = [double]$v.EncryptionPercentage; method = [string]$v.EncryptionMethod; lock = [string]$v.LockStatus; autoUnlock = [bool]$v.AutoUnlockEnabled; suspend = $counts[$m]; protectors = @(foreach ($k in @($v.KeyProtector)) { @{ type = [string]$k.KeyProtectorType; id = [string]$k.KeyProtectorId } }) } })
}
$o.backups = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-BitLocker/BitLocker Management'; Id = 845, 784 } -MaxEvents 10 | ForEach-Object { @{ when = $_.TimeCreated.ToString('o'); text = (($_.Message -split '\\r?\\n')[0]).Trim() } })
$o.msa = @(Get-ChildItem 'HKCU:\\Software\\Microsoft\\IdentityCRL\\StoredIdentities').Count -gt 0
$o.aad = ((dsregcmd.exe /status) -join ' ') -match 'AzureAdJoined\\s*:\\s*YES'
$o.domain = [bool](Get-CimInstance Win32_ComputerSystem).PartOfDomain
$o | ConvertTo-Json -Depth 5 -Compress
`;

/** The recovery passwords of one drive (administrator only). */
export async function windowsRecoveryKeys(mount: string): Promise<{ id: string; password: string }[]> {
  if (!isMount(mount)) throw new Error('Not a drive letter');
  const r = await powershellScript(`$ErrorActionPreference = 'Stop'; @((Get-BitLockerVolume -MountPoint '${mount}').KeyProtector | Where-Object { $_.KeyProtectorType -eq 'RecoveryPassword' } | ForEach-Object { @{ id = [string]$_.KeyProtectorId; password = [string]$_.RecoveryPassword } }) | ConvertTo-Json -Compress`, 60000);
  return list(r).map((k: any) => ({ id: String(k.id), password: String(k.password) })).filter((k) => /^\d{6}(-\d{6}){7}$/.test(k.password));
}

/** Whether a drive is BitLocker-encrypted, unlocks by itself, or is the Windows drive (administrator only). */
export async function windowsDriveEncryption(letter: string): Promise<{ encrypted: boolean; autoUnlock: boolean; system: boolean } | null> {
  if (!isMount(letter)) return null;
  const r = await powershellScript(`$v = Get-BitLockerVolume -MountPoint '${letter}' -ErrorAction Stop; @{ status = [string]$v.VolumeStatus; auto = [bool]$v.AutoUnlockEnabled; type = [string]$v.VolumeType } | ConvertTo-Json -Compress`, 60000);
  if (!r) return null;
  return { encrypted: !/FullyDecrypted/i.test(String(r.status ?? 'FullyDecrypted')), autoUnlock: !!r.auto, system: /OperatingSystem/i.test(String(r.type ?? '')) };
}

export async function readEncryptionFacts(opts: { elevated: boolean }): Promise<EncryptionFacts> {
  const platform = process.platform as EncryptionFacts['platform'];
  const f: EncryptionFacts = { platform, elevated: opts.elevated };
  if (platform === 'win32') {
    const r = await powershellScript(WIN_ENCRYPTION, 120000);
    f.win = {
      quick: list(r?.quick).map((q: any) => ({ mount: String(q.mount), state: Number(q.state) || 0 })),
      volumes: r?.volumes ? list(r.volumes).map((v: any) => ({ mount: String(v.mount), type: String(v.type), status: String(v.status), protection: String(v.protection), percent: Number(v.percent) || 0, method: String(v.method), lock: String(v.lock), autoUnlock: !!v.autoUnlock, suspendCount: typeof v.suspend === 'number' ? v.suspend : null, protectors: list(v.protectors).map((p: any) => ({ type: String(p.type), id: String(p.id) })) })) : null,
      backups: list(r?.backups).map((b: any) => ({ when: String(b.when), text: String(b.text) })),
      microsoftAccount: !!r?.msa,
      workAccount: !!r?.aad,
      domain: !!r?.domain,
    };
  } else if (platform === 'darwin') {
    const fv = parseFdesetup((await run('/usr/bin/fdesetup', ['status'])).out);
    let users = await run('/usr/sbin/diskutil', ['apfs', 'listCryptoUsers', '/System/Volumes/Data']);
    if (users.code !== 0) users = await run('/usr/sbin/diskutil', ['apfs', 'listCryptoUsers', '/']);
    const hw = (await run('/usr/sbin/system_profiler', ['SPHardwareDataType'], 60000)).out;
    const lock = /Activation Lock Status:\s*(\w+)/i.exec(hw);
    const bridge = (await run('/usr/sbin/system_profiler', ['SPiBridgeDataType'], 60000)).out;
    f.mac = { ...fv, recovery: users.code === 0 ? cryptoUserTypes(users.out) : null, activationLock: lock ? /enabled/i.test(lock[1]) : null, appleSilicon: process.arch === 'arm64' || /Apple M\d/.test(hw), t2: /T2/.test(bridge) };
  } else {
    // MOUNTPOINTS lists every place a device is mounted (btrfs subvolumes: / and /home from one device);
    // older lsblk only knows MOUNTPOINT.
    let ls = await run('lsblk', ['-J', '-o', 'NAME,PATH,TYPE,FSTYPE,MOUNTPOINTS,SIZE']);
    if (ls.code !== 0) ls = await run('lsblk', ['-J', '-o', 'NAME,PATH,TYPE,FSTYPE,MOUNTPOINT,SIZE']);
    if (ls.code !== 0) ls = await run('lsblk', ['-J', '-o', 'NAME,TYPE,FSTYPE,MOUNTPOINT,SIZE']);
    let crypttab = '';
    try {
      crypttab = fs.readFileSync('/etc/crypttab', 'utf8');
    } catch {
      /* none */
    }
    f.linux = { luks: ls.code === 0 ? luksFromLsblk(ls.out) : null, tpmUnlock: tpmLines(crypttab), crypttab: crypttab.split('\n').filter((l) => l.trim() && !l.startsWith('#')) };
  }
  return f;
}
