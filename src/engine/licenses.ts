import * as fs from 'fs';
import * as path from 'path';
import { decodeProductKey } from './sysinfo';

/**
 * Licences to deactivate or sign out of on the old computer before a move (definitions/licenses.json), and the
 * Office product keys MendKit can read. A key is only ever returned to the screen on a click, the way System
 * information shows the Windows key: never written to a log, a report or the job history.
 */

export interface LicenseDef {
  id: string;
  name: string;
  match: string[];
  kind: 'sign-out' | 'activation' | 'subscription' | 'key' | 'key-file';
  before: string[];
  after: string[];
  key: 'office-msi' | null;
  keyNote: string;
}

const KINDS = ['sign-out', 'activation', 'subscription', 'key', 'key-file'];

/** Plain-language problems with one licence entry. */
export function licenseProblems(l: LicenseDef): string[] {
  const out: string[] = [];
  const at = `Licence "${l.id}"`;
  if (!/^[a-z0-9-]+$/.test(l.id ?? '')) out.push(`${at}: bad id`);
  if (!l.name) out.push(`${at}: no name`);
  if (!Array.isArray(l.match) || !l.match.length) out.push(`${at}: no match patterns`);
  for (const m of l.match ?? []) {
    try {
      new RegExp(m, 'i');
    } catch {
      out.push(`${at}: the pattern "${m}" is not valid`);
    }
  }
  if (!KINDS.includes(l.kind)) out.push(`${at}: kind must be one of ${KINDS.join(', ')}`);
  if (!Array.isArray(l.before) || !l.before.length) out.push(`${at}: no steps for the old computer`);
  if (!Array.isArray(l.after) || !l.after.length) out.push(`${at}: no steps for the new computer`);
  if (!l.keyNote) out.push(`${at}: must say where the key or licence is kept (keyNote)`);
  for (const t of [...(l.before ?? []), ...(l.after ?? []), l.keyNote ?? '']) {
    if (/!/.test(t)) out.push(`${at}: no exclamation marks`);
    if (t && !/[.)]$/.test(t.trim())) out.push(`${at}: every step ends with a full stop: "${t}"`);
    if (/\b(simply|just|easy|easily)\b/i.test(t)) out.push(`${at}: plain steps, without "simply", "just" or "easy": "${t}"`);
  }
  if (l.key !== null && l.key !== 'office-msi') out.push(`${at}: key must be office-msi or null`);
  return out;
}

export function loadLicenses(definitionsDir: string): LicenseDef[] {
  const d = JSON.parse(fs.readFileSync(path.join(definitionsDir, 'licenses.json'), 'utf8')) as { licenses: LicenseDef[] };
  const ids = new Set<string>();
  for (const l of d.licenses) {
    const p = licenseProblems(l);
    if (p.length || ids.has(l.id)) throw new Error(p.length ? p.join('; ') : `Duplicate licence ${l.id}`);
    ids.add(l.id);
  }
  return d.licenses;
}

export function matchLicense(name: string, list: LicenseDef[]): LicenseDef | null {
  return list.find((l) => l.match.some((m) => new RegExp(m, 'i').test(name))) ?? null;
}

// ---------------------------------------------------------------------------------------------------------
// Office product keys (Windows)
// ---------------------------------------------------------------------------------------------------------

/**
 * Reads, without changing anything: the registration of each Office version installed from a disc
 * (DigitalProductID, encoded), and the Office licensing script's status (which gives the last five
 * characters of the key for Office 2013 and later). The raw answer goes to the main process only.
 */
export const OFFICE_KEYS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$regs = New-Object System.Collections.ArrayList
$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64)
foreach ($root in @('SOFTWARE\Microsoft\Office', 'SOFTWARE\WOW6432Node\Microsoft\Office')) {
  $o = $base.OpenSubKey($root)
  if ($null -eq $o) { continue }
  foreach ($ver in @($o.GetSubKeyNames() | Where-Object { $_ -match '^\d+\.0$' })) {
    $reg = $o.OpenSubKey("$ver\Registration")
    if ($null -eq $reg) { continue }
    foreach ($g in $reg.GetSubKeyNames()) {
      $k = $reg.OpenSubKey($g)
      $id = $k.GetValue('DigitalProductID')
      $name = [string]$k.GetValue('ProductName')
      if (-not $name) { $name = [string]$k.GetValue('ConvertToEdition') }
      [void]$regs.Add(@{ version = $ver; product = $name; id = $(if ($id -is [byte[]]) { [Convert]::ToBase64String($id) } else { '' }) })
    }
  }
}
$ospp = ''
$pf86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
foreach ($d in @("$env:ProgramFiles\Microsoft Office\Office16", "$env:ProgramFiles\Microsoft Office\Office15", "$pf86\Microsoft Office\Office16", "$pf86\Microsoft Office\Office15")) {
  $f = Join-Path $d 'OSPP.VBS'
  if (Test-Path -LiteralPath $f) { $ospp = (& cscript.exe //nologo $f /dstatus 2>&1 | Out-String); break }
}
$c2r = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Office\ClickToRun\Configuration'
@{ regs = @($regs); ospp = $ospp; c2r = [string]$c2r.ProductReleaseIds; c2rVersion = [string]$c2r.VersionToReport } | ConvertTo-Json -Depth 4 -Compress
`;

export interface OfficeKey {
  product: string;
  /** The full key, when this Office keeps one MendKit can decode. */
  key: string | null;
  /** The last five characters, as Office reports them. */
  last5: string | null;
  note: string;
}

/** Decodes the 15 key bytes that start at `offset` in a DigitalProductID. */
export function decodeKeyAt(id: Buffer, offset: number): string | null {
  if (id.length < offset + 15) return null;
  const b = Buffer.alloc(67);
  id.copy(b, 52, offset, offset + 15);
  const key = decodeProductKey(b);
  return key && /^[BCDFGHJKMPQRTVWXY2346789N]{5}(-[BCDFGHJKMPQRTVWXY2346789N]{5}){4}$/.test(key) && key !== 'BBBBB-BBBBB-BBBBB-BBBBB-BBBBB' ? key : null;
}

/** Where each Office version keeps its key: 2003 (11.0) and 2007 (12.0) at byte 52, 2010 (14.0) at byte 808. */
const KEY_OFFSET: Record<string, number> = { '11.0': 52, '12.0': 52, '14.0': 808 };
const YEAR: Record<string, string> = { '11.0': '2003', '12.0': '2007', '14.0': '2010', '15.0': '2013', '16.0': '2016 or later' };

/** The licences the Office licensing script lists, with the last five characters of each key. */
export function parseOspp(text: string): { name: string; status: string; last5: string }[] {
  return text
    .split(/-{20,}/)
    .map((b) => ({
      name: /LICENSE NAME:\s*(.+)/i.exec(b)?.[1].trim() ?? '',
      status: /LICENSE STATUS:\s*-*\s*(.+?)\s*-*\s*$/im.exec(b)?.[1].trim() ?? '',
      last5: /Last 5 characters of installed product key:\s*([A-Z0-9]{5})/i.exec(b)?.[1].toUpperCase() ?? '',
    }))
    .filter((x) => x.last5);
}

/** What MendKit can say about each Office licence on this computer, from the raw answer of OFFICE_KEYS_SCRIPT. */
export function describeOfficeKeys(raw: { regs?: { version: string; product: string; id: string }[] | { version: string; product: string; id: string }; ospp?: string; c2r?: string } | null): OfficeKey[] {
  if (!raw) return [];
  const regs = Array.isArray(raw.regs) ? raw.regs : raw.regs ? [raw.regs] : [];
  const out: OfficeKey[] = [];
  const seen = new Set<string>();
  for (const r of regs) {
    const off = KEY_OFFSET[r.version];
    const product = r.product || `Microsoft Office ${YEAR[r.version] ?? r.version}`;
    if (off !== undefined && r.id) {
      const key = decodeKeyAt(Buffer.from(r.id, 'base64'), off);
      if (key && !seen.has(key)) {
        seen.add(key);
        out.push({ product, key, last5: key.slice(-5), note: 'Installed from a disc or download with this key. Write it down before the old computer goes.' });
        continue;
      }
    }
    if (Number.parseFloat(r.version) >= 15) out.push({ product, key: null, last5: null, note: 'Office 2013 and later keep only the last five characters of the key on the computer. The full key is on the card, the box or the order email, or in the Microsoft account it was bought with.' });
  }
  for (const o of parseOspp(raw.ospp ?? '')) {
    if (out.some((x) => x.last5 === o.last5)) continue;
    const sub = /subscription|o365|365/i.test(o.name);
    out.push({ product: o.name.replace(/^Office\s*\d*,?\s*/i, 'Office '), key: null, last5: o.last5, note: sub ? 'A Microsoft 365 subscription: no key is needed, only the account it belongs to.' : `Only the last five characters (${o.last5}) are kept on the computer. Match them against the key on the card or in the Microsoft account.` });
  }
  if (raw.c2r && !out.some((x) => /365|subscription/i.test(x.product + x.note))) {
    out.push({ product: `Office (${raw.c2r.split(',').filter(Boolean).join(', ')})`, key: null, last5: null, note: 'Installed with Click-to-Run, which keeps no key on the computer: it activates through the Microsoft account it was installed with, or a key kept in that account.' });
  }
  return out;
}
