/**
 * Settings read from a drive taken out of an old computer: Wi-Fi network names, printers, mapped drives,
 * wallpaper, fonts, default apps, Outlook accounts and personal certificates. The old drive is only read;
 * anything copied (the wallpaper, certificates) goes into a folder on this computer.
 *
 * What an old drive cannot give: Wi-Fi passwords and certificate private keys are encrypted for the old
 * computer's own Windows sign-in (DPAPI), and a Mac's keychain for its owner's password, so only names and
 * public certificates come off it. A Linux drive's Wi-Fi files are readable only where the drive's permissions
 * allow it.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { OldProfile, onOldDrive } from './olddrive';
import { outlookAccounts, OutlookFile, OutlookInfo } from './outlook';
import { printersFromWindows } from './printers';
import { dumpKey, dumpText, HiveDump } from './regf';
import { CertInfo, drivesFromBookmarks, drivesFromWindows, emptyBundle, SettingsBundle } from './sysmove';
import { parseNmKeyfile, parseWindowsProfile, WifiProfile } from './wifi';

const child = (dir: string, name: string): string | null => {
  try {
    const hit = fs.readdirSync(dir, { withFileTypes: true }).find((e) => e.isDirectory() && e.name.toLowerCase() === name.toLowerCase());
    return hit ? path.join(dir, hit.name) : null;
  } catch {
    return null;
  }
};
const under = (root: string, ...names: string[]): string | null => {
  let cur: string | null = root;
  for (const n of names) cur = cur ? child(cur, n) : null;
  return cur;
};
const files = (dir: string | null, test: (n: string) => boolean = () => true): string[] => {
  if (!dir) return [];
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && test(e.name)).map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
};

/** Program ids Windows records as the default app, in plain names. */
export function progIdApp(progId: string): string {
  const p = progId.toLowerCase();
  if (p.startsWith('chromehtml') || p.startsWith('chromepdf')) return 'Google Chrome';
  if (p.startsWith('msedgehtm') || p.startsWith('msedgepdf') || p.startsWith('appxq0fevzme2pys62n3e0fbqa7peapykr8v')) return 'Microsoft Edge';
  if (p.startsWith('firefox')) return 'Firefox';
  if (p.startsWith('bravehtml')) return 'Brave';
  if (p.startsWith('operastable') || p.startsWith('opera')) return 'Opera';
  if (p.startsWith('acrobat') || p.includes('acrord32') || p.startsWith('acroexch')) return 'Adobe Acrobat';
  if (p.startsWith('outlook.url.mailto') || p === 'outlook.file.msg.15') return 'Outlook';
  if (p.startsWith('thunderbird')) return 'Thunderbird';
  if (p.startsWith('foxitreader') || p.startsWith('foxitpdf')) return 'Foxit PDF Reader';
  if (p.startsWith('sumatrapdf')) return 'SumatraPDF';
  return progId;
}

/**
 * A certificate from Windows' per-user store on disk (AppData\Roaming\Microsoft\SystemCertificates\My\Certificates\<thumbprint>).
 * Each file is a list of properties; property 32 holds the certificate itself (DER). Its private key, if any,
 * is encrypted for the old computer's Windows sign-in, so it cannot be used from an old drive.
 */
export function certFromStoreBlob(blob: Buffer): Buffer | null {
  let o = 0;
  while (o + 12 <= blob.length) {
    const id = blob.readUInt32LE(o);
    const len = blob.readUInt32LE(o + 8);
    if (o + 12 + len > blob.length) return null;
    if (id === 32) return blob.subarray(o + 12, o + 12 + len);
    o += 12 + len;
  }
  return null;
}

/** Facts about a DER certificate, or null when it is not one. */
export function certFacts(der: Buffer): Pick<CertInfo, 'subject' | 'issuer' | 'thumb' | 'expires'> | null {
  try {
    const x = new crypto.X509Certificate(der);
    const cn = (s: string) => /CN=([^\n,]+)/.exec(s)?.[1] ?? s.split('\n')[0];
    return { subject: cn(x.subject), issuer: cn(x.issuer), thumb: x.fingerprint.replace(/:/g, '').toUpperCase(), expires: new Date(x.validTo).toISOString() };
  } catch {
    return null;
  }
}

/** Copies a file from the old drive into this computer's settings folder (never replacing one there). Returns the relative name. */
function bringIn(from: string, settingsDir: string, sub: string, name: string): string | null {
  try {
    const dir = path.join(settingsDir, sub);
    fs.mkdirSync(dir, { recursive: true });
    let n = name;
    for (let i = 2; fs.existsSync(path.join(dir, n)); i++) n = name.replace(/(\.[^.]*)?$/, ` (${i})$1`);
    fs.copyFileSync(from, path.join(dir, n), fs.constants.COPYFILE_EXCL);
    return `${sub}/${n}`;
  } catch {
    return null;
  }
}

/** Everything the old Windows drive can give for the settings, with what it could not. */
export function bundleFromOldWindows(p: OldProfile, nt: HiveDump | null, sw: HiveDump | null, settingsDir: string): SettingsBundle {
  const b = emptyBundle('win32', path.basename(p.systemRoot) || 'old drive', p.name, p.home);
  b.computer = `${p.name}'s old computer`;
  // Wi-Fi: the profile files in ProgramData (names, hidden networks, security). Their passwords are encrypted
  // for the old computer's own Windows, so none come off a pulled drive.
  const ifaces = under(p.systemRoot, 'ProgramData', 'Microsoft', 'Wlansvc', 'Profiles', 'Interfaces');
  const wifi: WifiProfile[] = [];
  let ifaceDirs: string[] = [];
  try {
    ifaceDirs = ifaces ? fs.readdirSync(ifaces).map((d) => path.join(ifaces, d)) : [];
  } catch {
    ifaceDirs = [];
  }
  for (const d of ifaceDirs) {
    for (const f of files(d, (n) => n.toLowerCase().endsWith('.xml'))) {
      try {
        const w = parseWindowsProfile(fs.readFileSync(f, 'utf8'));
        if (w && !wifi.some((x) => x.ssid === w.ssid)) wifi.push({ ...w, key: null });
      } catch {
        /* unreadable profile */
      }
    }
  }
  if (!wifi.length && sw) {
    // Only the network list is readable: names of wireless networks (NameType 71), security unknown.
    const base = 'Microsoft\\Windows NT\\CurrentVersion\\NetworkList\\Profiles';
    for (const sub of dumpKey(sw, base)?.subkeys ?? []) {
      const k = `${base}\\${sub}`;
      if (dumpText(sw, k, 'NameType') !== '71') continue;
      const ssid = dumpText(sw, k, 'ProfileName');
      if (ssid && !wifi.some((x) => x.ssid === ssid)) wifi.push({ ssid, name: ssid, hidden: false, kind: 'wpa2-psk', autoConnect: true, key: null });
    }
  }
  b.wifi = wifi;
  if (wifi.length) b.notes.push('Wi-Fi passwords cannot be read from an old drive: Windows encrypts them for the old computer itself. The network names are listed so they can be joined again.');
  // Printers (SOFTWARE) and this person's shared printer connections (NTUSER).
  if (sw) {
    const base = 'Microsoft\\Windows NT\\CurrentVersion\\Print\\Printers';
    const list = (dumpKey(sw, base)?.subkeys ?? []).map((n) => ({ Name: dumpText(sw, `${base}\\${n}`, 'Name') || n, DriverName: dumpText(sw, `${base}\\${n}`, 'Printer Driver'), PortName: dumpText(sw, `${base}\\${n}`, 'Port'), Location: dumpText(sw, `${base}\\${n}`, 'Location') }));
    const device = nt ? dumpText(nt, 'Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows', 'Device').split(',')[0] : '';
    b.printers = printersFromWindows({ printers: list, ports: [], default: device });
  }
  if (nt) {
    for (const c of dumpKey(nt, 'Printers\\Connections')?.subkeys ?? []) {
      const parts = c.split(',').filter(Boolean);
      if (parts.length >= 2) b.printers.push({ name: `\\\\${parts[0]}\\${parts.slice(1).join(',')}`, driver: '', connection: 'shared', uri: `\\\\${parts[0]}\\${parts.slice(1).join(',')}`, isDefault: false });
    }
    // Mapped drives: the path only.
    b.drives = drivesFromWindows((dumpKey(nt, 'Network')?.subkeys ?? []).map((l) => ({ letter: l, path: dumpText(nt, `Network\\${l}`, 'RemotePath') })));
    // Wallpaper: copied into this computer's settings folder.
    const wp = dumpText(nt, 'Control Panel\\Desktop', 'WallPaper');
    const onDrive = wp ? onOldDrive(p, wp) : null;
    if (onDrive && fs.existsSync(onDrive)) {
      const name = path.win32.basename(wp).replace(/^TranscodedWallpaper$/i, 'Wallpaper.jpg');
      const rel = bringIn(onDrive, settingsDir, 'wallpaper', /\.[a-z0-9]{2,4}$/i.test(name) ? name : `${name}.jpg`);
      if (rel) b.desktop.wallpaper = { file: rel, name: path.basename(rel) };
    }
    // Default apps (the browser, mail and PDF).
    for (const [what, mime, key] of [['Web browser', 'x-scheme-handler/http', 'Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice'], ['Email', 'x-scheme-handler/mailto', 'Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\mailto\\UserChoice'], ['PDF files', 'application/pdf', 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice']] as const) {
      const id = dumpText(nt, key, 'ProgId');
      if (id) b.desktop.defaults.push({ what, mime, app: progIdApp(id) });
    }
    // Fonts installed for this person (Windows 10 1809 and later install fonts per person by default).
    const fk = 'Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts';
    for (const [name, v] of Object.entries(dumpKey(nt, fk)?.values ?? {})) {
      const file = typeof v.data === 'string' ? path.win32.basename(v.data) : '';
      if (name && file) b.fonts.push({ name, file });
    }
  }
  // Pinned taskbar apps, by the names of their shortcuts.
  b.desktop.pins = files(under(p.home, 'AppData', 'Roaming', 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'), (n) => n.toLowerCase().endsWith('.lnk')).map((f) => path.basename(f).replace(/\.lnk$/i, ''));
  // Personal certificates: the public part only (the private keys are encrypted for the old computer).
  const certDir = under(p.home, 'AppData', 'Roaming', 'Microsoft', 'SystemCertificates', 'My', 'Certificates');
  for (const f of files(certDir, (n) => /^[0-9A-F]{40}$/i.test(n))) {
    try {
      const der = certFromStoreBlob(fs.readFileSync(f));
      const facts = der ? certFacts(der) : null;
      if (!der || !facts) continue;
      const dir = path.join(settingsDir, 'certs');
      fs.mkdirSync(dir, { recursive: true });
      const rel = `certs/${facts.thumb}.cer`;
      if (!fs.existsSync(path.join(settingsDir, rel))) fs.writeFileSync(path.join(settingsDir, rel), der, { flag: 'wx' });
      const hasKey = fs.existsSync(path.join(under(p.home, 'AppData', 'Roaming', 'Microsoft', 'Crypto') ?? '', 'RSA')) || fs.existsSync(path.join(under(p.home, 'AppData', 'Roaming', 'Microsoft', 'Crypto') ?? '', 'Keys'));
      b.certs.push({ ...facts, hasKey, exportable: false, file: rel, withKey: false });
    } catch {
      /* a damaged store entry */
    }
  }
  if (b.certs.some((c) => c.hasKey)) b.notes.push('Certificate private keys cannot be read from an old drive: they are encrypted for the old computer\'s own Windows sign-in. The public certificates are added; ask the issuer for new ones where a private key is needed.');
  b.outlook = outlookFromOldWindows(p, nt);
  return b;
}

/** Outlook's local files and accounts in an old Windows profile. */
export function outlookFromOldWindows(p: OldProfile, nt: HiveDump | null): OutlookInfo | null {
  const local = under(p.home, 'AppData', 'Local', 'Microsoft', 'Outlook');
  const docs = under(p.home, 'Documents', 'Outlook Files');
  const sized = (f: string, movesWith?: string): OutlookFile => {
    let bytes = 0;
    try {
      bytes = fs.statSync(f).size;
    } catch {
      /* unreadable */
    }
    return { path: f, bytes, ...(movesWith ? { movesWith } : {}) };
  };
  const pst = [...files(local, (n) => n.toLowerCase().endsWith('.pst')).map((f) => sized(f)), ...files(docs, (n) => n.toLowerCase().endsWith('.pst')).map((f) => sized(f, 'Documents'))];
  const ost = files(local, (n) => n.toLowerCase().endsWith('.ost')).map((f) => sized(f));
  const count = (dir: string | null, test?: (n: string) => boolean) => files(dir, test).length;
  const signatures = count(under(p.home, 'AppData', 'Roaming', 'Microsoft', 'Signatures'));
  const templates = count(under(p.home, 'AppData', 'Roaming', 'Microsoft', 'Templates'), (n) => n.toLowerCase().endsWith('.oft'));
  const autocomplete = count(under(p.home, 'AppData', 'Local', 'Microsoft', 'Outlook', 'RoamCache'), (n) => /^Stream_Autocomplete/i.test(n));
  const accounts = nt ? outlookAccountsFromDump(nt) : [];
  if (!pst.length && !ost.length && !signatures && !templates && !accounts.length) return null;
  return { classic: true, newOutlook: false, accounts, pst, ost, signatures, templates, autocomplete };
}

/** Outlook accounts from a dump of Software\Microsoft\Office\<version>\Outlook\Profiles. */
export function outlookAccountsFromDump(d: HiveDump): ReturnType<typeof outlookAccounts> {
  const entries: Record<string, string>[] = [];
  for (const k of Object.keys(d.keys)) {
    if (!/\\Outlook\\Profiles\\[^\\]+\\9375CFF0413111d3B88A00104B2A6676\\[^\\]+$/i.test(k)) continue;
    const e: Record<string, string> = {};
    for (const name of ['Account Name', 'Email', 'IMAP Server', 'POP3 Server', 'SMTP Server', 'Service UID', 'Account Type']) {
      const t = dumpText(d, k, name);
      if (t) e[name] = t;
    }
    if (Object.keys(e).length) entries.push(e);
  }
  return outlookAccounts(entries);
}

/** A Linux drive: NetworkManager's Wi-Fi files (readable only where the drive's permissions allow) and file-manager bookmarks. */
export function bundleFromOldLinux(p: OldProfile): SettingsBundle {
  const b = emptyBundle('linux', `${p.name}'s old computer`, p.name, p.home);
  const conns = under(p.systemRoot, 'etc', 'NetworkManager', 'system-connections');
  let unreadable = 0;
  for (const f of files(conns)) {
    try {
      const w = parseNmKeyfile(fs.readFileSync(f, 'utf8'));
      if (w) b.wifi.push(w);
    } catch {
      unreadable++;
    }
  }
  // Read from the drive itself and used straight away here, never written anywhere.
  b.wifiKeys = b.wifi.some((w) => !!w.key);
  if (unreadable) b.notes.push(`${unreadable} saved Wi-Fi network${unreadable === 1 ? '' : 's'} on the old drive can only be read by its administrator (root).`);
  const bm = under(p.home, '.config', 'gtk-3.0');
  try {
    if (bm) b.drives = drivesFromBookmarks(fs.readFileSync(path.join(bm, 'bookmarks'), 'utf8'));
  } catch {
    /* no bookmarks */
  }
  return b;
}
