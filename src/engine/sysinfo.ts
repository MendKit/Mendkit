/**
 * System information tools: the Windows product key (decoded from the registry, shown only on a click),
 * saved Wi-Fi networks and their passwords (only on a click, never logged), the installed software list
 * as a spreadsheet file, and the specs as a text file. src/main/sysinfo.ts reads the computer; this file
 * holds the decoding and formatting, so it is tested anywhere.
 */

const KEY_CHARS = 'BCDFGHJKMPQRTVWXY2346789';

/**
 * The product key Windows has installed, from DigitalProductId (the 15 bytes at offset 52). Windows 8 and
 * later mark their keys with bit 3 of the last byte and store the position of the letter N in the first
 * digit. Null when the data is too short.
 */
export function decodeProductKey(digitalProductId: Buffer): string | null {
  if (digitalProductId.length < 67) return null;
  const key = Buffer.from(digitalProductId.subarray(52, 67));
  const win8 = (key[14] >> 3) & 1;
  key[14] &= 0xf7;
  let n = 0n;
  for (let i = 14; i >= 0; i--) n = (n << 8n) | BigInt(key[i]);
  let out = '';
  for (let i = 0; i < 25; i++) {
    out = KEY_CHARS[Number(n % 24n)] + out;
    n /= 24n;
  }
  if (win8) {
    const last = KEY_CHARS.indexOf(out[0]);
    const rest = out.slice(1);
    out = rest.slice(0, last) + 'N' + rest.slice(last);
  }
  return out.match(/.{5}/g)!.join('-');
}

/** The inverse of decodeProductKey, for the tests: a key's 15 bytes inside a DigitalProductId-sized buffer. */
export function encodeProductKey(key: string): Buffer {
  let k = key.replace(/-/g, '').toUpperCase();
  const win8 = k.includes('N');
  if (win8) {
    const at = k.indexOf('N');
    k = KEY_CHARS[at] + k.slice(0, at) + k.slice(at + 1);
  }
  let n = 0n;
  for (const ch of k) {
    const d = KEY_CHARS.indexOf(ch);
    if (d < 0) throw new Error(`"${ch}" is not a product key character`);
    n = n * 24n + BigInt(d);
  }
  const out = Buffer.alloc(164);
  for (let i = 0; i < 15; i++) {
    out[52 + i] = Number(n & 0xffn);
    n >>= 8n;
  }
  if (win8) out[66] |= 0x08;
  return out;
}

/**
 * Keys that are the same on every computer: the generic keys Windows installs with a digital licence
 * (Home, Pro, Home Single Language, Education, Pro for Workstations) and the public keys for company
 * licence servers (Pro, Enterprise, Education, Home). They are not this computer's own licence.
 */
const GENERIC = new Set(['YTMG3-N6DKC-DKB77-7M9GH-8HVX7', 'VK7JG-NPHTM-C97JM-9MPGT-3V66T', 'BT79Q-G7N6G-PGBYW-4YWX6-6F4BT', 'YNMGQ-8RYV3-4PGQ3-C8XTP-7CFBY', 'DXG7C-N36C4-C4HTG-X4T3X-2YV77', 'W269N-WFGWX-YVC9B-4J6C9-T83GF', 'NPPR9-FWDCX-D2C8J-H872K-2YT43', 'NW6C2-QMPVW-D7KKK-3GKT6-VCFB2', 'TX9XD-98N7V-6WMQ6-BX7FG-H8Q99']);
export const isGenericKey = (key: string): boolean => GENERIC.has(key.toUpperCase());

export interface WifiNetwork {
  name: string;
  /** WPA2-Personal, WPA3, open and so on. */
  security: string;
  hasPassword: boolean;
}

/** One Windows Wi-Fi profile exported as XML (netsh wlan export profile key=clear). */
export function parseWlanXml(xml: string): (WifiNetwork & { password: string | null }) | null {
  const tag = (t: string) => {
    const m = new RegExp(`<${t}>([^<]*)</${t}>`).exec(xml);
    return m ? m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&') : null;
  };
  const name = tag('name');
  if (!name) return null;
  const auth = tag('authentication') ?? 'unknown';
  // Without key=clear, or for a profile this account may not read, the key is stored encrypted.
  const key = tag('protected') === 'false' ? tag('keyMaterial') : null;
  const security = { open: 'Open (no password)', WPA2PSK: 'WPA2-Personal', WPA3SAE: 'WPA3-Personal', WPAPSK: 'WPA-Personal', WPA2: 'WPA2-Enterprise', WPA3ENT: 'WPA3-Enterprise', WPA: 'WPA-Enterprise', shared: 'WEP' }[auth] ?? auth;
  return { name, security, hasPassword: !!key || /PSK|SAE|shared/.test(auth), password: key };
}

export interface InstalledProgram {
  name: string;
  version: string;
  publisher: string;
  installed: string;
  sizeMb: number | null;
  source: string;
}

/** A spreadsheet-safe CSV: quotes doubled, and cells that a spreadsheet would run as a formula start with a quote. */
export function toCsv(rows: string[][]): string {
  const cell = (v: string) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function inventoryCsv(list: InstalledProgram[], computer: string, when: Date): string {
  const rows = [...list].sort((a, b) => a.name.localeCompare(b.name)).map((p) => [p.name, p.version, p.publisher, p.installed, p.sizeMb === null ? '' : String(p.sizeMb), p.source]);
  return toCsv([[`Installed software on ${computer}, ${when.toLocaleString()}`], ['Name', 'Version', 'Publisher', 'Installed', 'Size (MB)', 'Source'], ...rows]);
}

/** Windows' Uninstall registry entries, without updates, system components and duplicates. */
export function programsFromUninstall(entries: { name?: string; version?: string; publisher?: string; date?: string; size?: number; system?: number; parent?: string; release?: string }[]): InstalledProgram[] {
  const seen = new Set<string>();
  const out: InstalledProgram[] = [];
  for (const e of entries) {
    const name = String(e.name ?? '').trim();
    if (!name || e.system === 1 || e.parent || /^(Update|Hotfix|Security Update)/i.test(String(e.release ?? '')) || /^(Security Update|Update) for /i.test(name) || /\(KB\d{6,}\)/.test(name)) continue;
    const key = `${name}|${e.version ?? ''}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const d = /^(\d{4})(\d{2})(\d{2})$/.exec(String(e.date ?? ''));
    out.push({ name, version: String(e.version ?? ''), publisher: String(e.publisher ?? ''), installed: d ? `${d[1]}-${d[2]}-${d[3]}` : '', sizeMb: typeof e.size === 'number' && e.size > 0 ? Math.round(e.size / 1024) : null, source: 'Windows' });
  }
  return out;
}

/** Linux package lists printed as "name<TAB>version". */
export function programsFromTabs(text: string, source: string): InstalledProgram[] {
  return text
    .split('\n')
    .map((l) => l.split('\t'))
    .filter((p) => p[0]?.trim())
    .map((p) => ({ name: p[0].trim(), version: (p[1] ?? '').trim(), publisher: (p[2] ?? '').trim(), installed: '', sizeMb: null, source }));
}

/** macOS: system_profiler SPApplicationsDataType -json. */
export function programsFromMac(json: string): InstalledProgram[] {
  try {
    const list = JSON.parse(json).SPApplicationsDataType ?? [];
    const from: Record<string, string> = { apple: 'Apple', mac_app_store: 'Mac App Store', identified_developer: 'Identified developer', unknown: 'Unknown source' };
    return list.map((a: any) => ({ name: String(a._name ?? ''), version: String(a.version ?? ''), publisher: String(a.obtained_from === 'apple' ? 'Apple' : a.signed_by?.[0] ?? '').replace(/^Developer ID Application: /, ''), installed: String(a.lastModified ?? '').slice(0, 10), sizeMb: null, source: from[a.obtained_from] ?? 'Other' })).filter((p: InstalledProgram) => p.name);
  } catch {
    return [];
  }
}

/** The specs sheet as plain text, for saving or printing. */
export function specsText(computer: string, sections: { title: string; rows: { k: string; v: string }[] }[], when: Date): string {
  const lines = [`System information: ${computer}`, `Saved ${when.toLocaleString()} by MendKit`, ''];
  for (const s of sections) {
    lines.push(s.title, '-'.repeat(s.title.length));
    const w = Math.max(0, ...s.rows.map((r) => r.k.length));
    for (const r of s.rows) lines.push(`${r.k.padEnd(w)}  ${r.v}`);
    lines.push('');
  }
  return lines.join('\r\n');
}

export interface ActivationRaw {
  product?: string;
  edition?: string;
  build?: string;
  status?: number | null;
  channel?: string;
  partial?: string;
  firmware?: boolean;
}

export interface Activation {
  product: string;
  activated: boolean;
  level: 'good' | 'attention' | 'problem';
  status: string;
  licence: string;
  keyEnds: string;
  firmwareKey: boolean;
  note: string;
}

const STATUS = ['Not activated', 'Activated', 'Grace period after installing', 'Grace period after a hardware change', 'Grace period (not genuine)', 'Not activated (Windows shows reminders)', 'Extended grace period'];

/** Windows activation in plain words, from the licensing service. Never holds the full key. */
export function describeActivation(r: ActivationRaw): Activation {
  let product = String(r.product ?? 'Windows');
  // Windows 11 still reports "Windows 10" in this registry value.
  if (/^Windows 10/.test(product) && Number(r.build) >= 22000) product = product.replace('Windows 10', 'Windows 11');
  const st = typeof r.status === 'number' ? r.status : -1;
  const ch = String(r.channel ?? '');
  const licence = /^OEM:DM/.test(ch) ? 'Came with the computer (key in the firmware)' : /^OEM/.test(ch) ? 'Came with the computer' : /^Retail/.test(ch) ? 'Bought separately (retail), or a digital licence' : /GVLK/.test(ch) ? 'Company licence server (KMS)' : /^Volume:MAK/.test(ch) ? 'Company volume licence (MAK)' : ch || 'Unknown';
  let note = '';
  let level: Activation['level'] = st === 1 ? 'good' : st === 0 || st === 4 || st === 5 ? 'problem' : 'attention';
  if (st === -1) note = 'No Windows product key is installed. Open Settings, System, Activation to enter one.';
  else if (st !== 1) note = 'Open Settings, System, Activation and run the activation troubleshooter. If the computer came with Windows, the licence is usually stored in its firmware and activates by itself once it is online.';
  if (st === 1 && /GVLK/.test(ch)) {
    level = 'attention';
    note = 'Windows is activated by a company licence server. On a work computer this is normal. On a home computer it usually means an unofficial activation tool was used: it can stop working at any time and such tools often come with malware. A genuine licence fixes this for good.';
  }
  return { product, activated: st === 1, level, status: STATUS[st] ?? 'No product key installed', licence, keyEnds: String(r.partial ?? ''), firmwareKey: !!r.firmware, note };
}
