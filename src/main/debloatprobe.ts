import { InstalledPackage } from '../engine/debloat';
import { psList } from './hijackprobe';
import { powershellScript } from './system';

/** This account's Store apps, and (as administrator) the apps set up for every new account. */
export const WIN_APPS_SCAN = `
$ErrorActionPreference = 'SilentlyContinue'
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$u = @(Get-AppxPackage | ForEach-Object { @{ name = [string]$_.Name; full = [string]$_.PackageFullName; system = ([string]$_.SignatureKind -eq 'System' -or [bool]$_.IsFramework); nonRemovable = [bool]$_.NonRemovable } })
$pv = @()
if ($admin) { $pv = @(Get-AppxProvisionedPackage -Online | ForEach-Object { [string]$_.DisplayName }) }
@{ user = $u; provisioned = $pv; admin = $admin } | ConvertTo-Json -Depth 4 -Compress
`;

/** The installed packages, from the scan's JSON: this account's apps and the ones set up for new accounts. */
export function installedFromScan(r: any): InstalledPackage[] {
  const out: InstalledPackage[] = psList(r?.user).map((p: any) => ({ name: String(p.name), fullName: String(p.full), user: true, provisioned: false, system: !!p.system, nonRemovable: !!p.nonRemovable }));
  for (const n of psList(r?.provisioned).map(String)) {
    const have = out.find((p) => p.name === n);
    if (have) have.provisioned = true;
    else out.push({ name: n, fullName: '', user: false, provisioned: true, system: false, nonRemovable: false });
  }
  return out;
}

export async function scanInstalledApps(): Promise<InstalledPackage[] | null> {
  const r = await powershellScript(WIN_APPS_SCAN, 120000);
  return r ? installedFromScan(r) : null;
}
