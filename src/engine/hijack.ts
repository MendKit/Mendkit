/**
 * Hijacked settings: the quiet changes adware, fake support callers and some malware make so that their
 * pop-ups come back, antivirus stops updating, or web traffic goes through their server. The hosts file,
 * proxy and DNS settings, Microsoft Defender exclusions, programs redirected at start (Image File Execution
 * Options), the sign-in shell, browser shortcuts with a website added, root certificates that let a program
 * read encrypted traffic, hidden WMI tasks, SSH keys, cron lines and ld.so.preload.
 *
 * src/main/hijack.ts reads the computer; this file judges what it read, builds the fix for each finding and
 * the exact undo for each fix. Every fix checks first that the setting is still what the scan saw, and keeps
 * what was there so the Undo Center can put it back. Nothing here needs Electron, so it is tested anywhere.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { ActionStep } from './runner';
import { CommandDef, Level } from './types';

// ---------------------------------------------------------------------------------------------------------
// Lists (definitions/hijack.json)
// ---------------------------------------------------------------------------------------------------------

export interface HijackLists {
  securityDomains: string[];
  wellKnownDomains: string[];
  knownDns: { name: string; addresses: string[] }[];
  badDns: { name: string; addresses: string[] }[];
  browsers: { exe: string[]; names: string[]; linux: string[] };
  defender: { riskyPaths: string[]; riskyExtensions: string[]; riskyProcesses: string[] };
  ifeo: { blockedTargets: string[]; backdoorTargets: string[]; knownDebuggers: string[] };
  certs: { bad: string[]; interceptors: string[]; security: string[] };
}

export function loadHijackLists(definitionsDir: string): HijackLists {
  return JSON.parse(fs.readFileSync(path.join(definitionsDir, 'hijack.json'), 'utf8')) as HijackLists;
}

// ---------------------------------------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------------------------------------

export const isIPv4 = (s: string): boolean => /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s) && s.split('.').every((p) => Number(p) <= 255);
export const isIPv6 = (s: string): boolean => /^[0-9a-f:.]+$/i.test(s) && s.includes(':') && (s.match(/::/g) ?? []).length <= 1;
const v4int = (s: string): number => s.split('.').reduce((n, p) => n * 256 + Number(p), 0);

/** True when an IPv4 address is inside a range written as a.b.c.d/n (or equals a plain address). */
export function inRange(ip: string, range: string): boolean {
  if (!range.includes('/')) return ip.toLowerCase() === range.toLowerCase();
  const [base, bits] = range.split('/');
  if (!isIPv4(ip) || !isIPv4(base)) return false;
  const n = Number(bits);
  const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
  return ((v4int(ip) & mask) >>> 0) === ((v4int(base) & mask) >>> 0);
}

/** Strips an IPv6 zone (fe80::1%12) and brackets. */
const bare = (ip: string): string => ip.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();

export function isLoopback(ip: string): boolean {
  const a = bare(ip);
  return (isIPv4(a) && a.startsWith('127.')) || a === '::1';
}
export function isUnspecified(ip: string): boolean {
  const a = bare(ip);
  return a === '0.0.0.0' || a === '::' || a === '0:0:0:0:0:0:0:0';
}
/** Addresses on the local network or this computer: private ranges, link-local, carrier NAT, unique local IPv6. */
export function isLocalNetwork(ip: string): boolean {
  const a = bare(ip);
  if (isIPv4(a)) return ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10'].some((r) => inRange(a, r));
  return /^(fe[89ab][0-9a-f]|fc|fd)/.test(a);
}

export type DnsKind = 'local' | 'loopback' | 'known' | 'bad' | 'unknown';
export function dnsKind(ip: string, lists: Pick<HijackLists, 'knownDns' | 'badDns'>): { kind: DnsKind; name?: string } {
  const a = bare(ip);
  for (const b of lists.badDns) if (b.addresses.some((r) => inRange(a, r))) return { kind: 'bad', name: b.name };
  if (isLoopback(a)) return { kind: 'loopback' };
  for (const k of lists.knownDns) if (k.addresses.some((r) => inRange(a, r))) return { kind: 'known', name: k.name };
  if (isLocalNetwork(a)) return { kind: 'local' };
  return { kind: 'unknown' };
}

/** The name itself or any name under one of the domains (www.google.com is under google.com). */
export function underDomain(name: string, domains: string[]): string | null {
  const n = name.toLowerCase().replace(/\.$/, '');
  for (const d of domains) if (n === d || n.endsWith(`.${d}`)) return d;
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// What the main process reads, and what this file makes of it
// ---------------------------------------------------------------------------------------------------------

export type CheckId = 'hosts' | 'proxy' | 'dns' | 'defender' | 'ifeo' | 'winlogon' | 'shortcuts' | 'certs' | 'wmi' | 'ssh' | 'cron' | 'preload';

/** One registry value as read: kind is the .NET RegistryValueKind name, binary values are base64. */
export interface RegValue {
  v: string | number;
  t: 'String' | 'ExpandString' | 'DWord' | 'QWord' | 'Binary' | 'MultiString';
}

/** A registry change and its exact way back. `from` is what the scan saw (null: absent); `to` null deletes. */
export interface RegOp {
  key: string;
  name: string;
  /** The type of the value the scan saw (`from`), written back by the undo. */
  t: RegValue['t'];
  /** The type written for `to`, when it differs (DataBasePath is always written as REG_EXPAND_SZ). */
  tt?: RegValue['t'];
  from: string | number | null;
  to: string | number | null;
}

export type Fix =
  | { kind: 'hosts'; file: string; lines: number[]; /** sha256 of the text the scan read, so a stale scan never comments out the wrong lines. */ sha?: string }
  | { kind: 'reg'; ops: RegOp[] }
  | { kind: 'win-dns'; alias: string; servers: string[] }
  | { kind: 'defender'; type: 'Path' | 'Process' | 'Extension' | 'IpAddress'; value: string }
  | { kind: 'shortcut'; file: string; from: string; to: string }
  | { kind: 'mac-proxy'; service: string; web?: { host: string; port: string }; secure?: { host: string; port: string }; socks?: { host: string; port: string }; pac?: string }
  | { kind: 'mac-dns'; service: string; servers: string[] }
  | { kind: 'gsettings'; schema: string; key: string; from: string; to: string }
  | { kind: 'kde-proxy'; tool: string; from: string; to: string }
  | { kind: 'nm-dns'; uuid: string; name: string; device: string; v4?: { dns: string; ignore: string }; v6?: { dns: string; ignore: string } }
  | { kind: 'desktop-file'; file: string; from: string; to: string }
  | { kind: 'set-aside'; file: string };

export interface Finding {
  id: string;
  check: CheckId;
  level: 'info' | 'attention' | 'problem';
  title: string;
  message: string;
  items: string[];
  fix?: Fix;
  /** What the fix does, as a short label next to its tick box. */
  fixLabel?: string;
  /** The fix needs administrator rights (Windows: MendKit run as administrator; Mac and Linux: the password). */
  admin: boolean;
  /** Ticked for the technician when the screen opens: only clear problems. */
  ticked: boolean;
}

export interface CheckResult {
  id: CheckId;
  name: string;
  about: string;
  level: Level;
  message: string;
  findings: Finding[];
}

export interface ProxyFact {
  /** win-user, win-machine, winhttp, mac:<service>, gnome, kde */
  id: string;
  where: string;
  /** A manual proxy is switched on. */
  enabled: boolean;
  server: string;
  bypass: string;
  /** An automatic configuration script (PAC) address that is switched on. */
  pac: string;
  /** Automatic detection (WPAD) is on. Informational only. */
  autodetect?: boolean;
  fix?: Fix;
  admin: boolean;
}

export interface DnsFact {
  id: string;
  where: string;
  /** Typed in by hand on this computer. */
  manual: string[];
  /** Handed out by the router (DHCP) and in use. */
  auto: string[];
  /**
   * The connection gets its own address automatically (DHCP), so there is automatic DNS to go back to. false: the
   * address is typed in by hand too, and clearing the DNS servers would leave none at all.
   */
  dhcp?: boolean | null;
  fix?: Fix;
  admin: boolean;
}

export interface HijackFacts {
  platform: 'win32' | 'darwin' | 'linux';
  elevated: boolean;
  hostname: string;
  /** Windows: the Windows folder (SystemRoot), which is not always C:\\Windows. */
  systemRoot?: string;
  hosts: { file: string; text: string | null; admin: boolean; error?: string } | null;
  /** Windows: the folder Windows reads the hosts file from, when it is not the usual one. */
  hostsFolder?: { value: string; usual: string; fix?: Fix } | null;
  proxies: ProxyFact[] | null;
  envProxies: { where: string; name: string; value: string }[];
  dns: DnsFact[] | null;
  /** Windows. null: Defender is not there; exclusions null: they could not be read (needs administrator). */
  defender?: { exclusions: { type: 'Path' | 'Process' | 'Extension' | 'IpAddress'; value: string; policy: boolean }[] | null; /** Only the policy exclusions could be read (the rest need administrator rights). */ unreadable?: boolean; policyOff: string[]; running: boolean | null } | null;
  ifeo?: { key: string; exe: string; name: 'Debugger' | 'MonitorProcess'; value: string; /** Registry type as found (REG_SZ or REG_EXPAND_SZ). */ t?: RegValue['t'] }[] | null;
  winlogon?: { hive: 'HKLM' | 'HKCU'; key: string; name: 'Shell' | 'Userinit'; value: RegValue | null }[] | null;
  appinit?: { dlls: string; load: boolean }[] | null;
  shortcuts: { file: string; name: string; target: string; args: string; admin: boolean }[] | null;
  /** Root certificates: Windows reads every root, Mac and Linux only the ones added by hand. */
  certs: { name: string; where: string; added: boolean }[] | null;
  wmi?: { name: string; kind: string; command: string }[] | null;
  ssh: { file: string; keys: string[]; serverOn: boolean | null; own: boolean }[] | null;
  cron: { where: string; line: string }[] | null;
  preload?: string[] | null;
}

// ---------------------------------------------------------------------------------------------------------
// Hosts file
// ---------------------------------------------------------------------------------------------------------

export interface HostsLine {
  index: number;
  ip: string;
  names: string[];
  raw: string;
}

export function parseHosts(text: string): HostsLine[] {
  const out: HostsLine[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const body = raw.replace(/#.*/, '').trim();
    if (!body) return;
    const [ip, ...names] = body.split(/\s+/);
    if (!names.length) return;
    out.push({ index, ip, names, raw });
  });
  return out;
}

const LOCAL_NAMES = /^(localhost|localhost\.localdomain|localhost4|localhost6|localhost4\.localdomain4|localhost6\.localdomain6|broadcasthost|local|ip6-localhost|ip6-loopback|ip6-localnet|ip6-mcastprefix|ip6-allnodes|ip6-allrouters|ip6-allhosts|host\.docker\.internal|gateway\.docker\.internal|kubernetes\.docker\.internal)$/i;
const IPV6_MULTICAST = /^(ff0[0-9a-f]::|fe00::)/i;

/** The fingerprint of a hosts file's text as read, kept with the fix so it only applies to that same text. */
export const textSha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export function hostsFindings(text: string, lists: HijackLists, opts: { file: string; hostname: string; admin: boolean }): Finding[] {
  const lines = parseHosts(text);
  const own = opts.hostname.toLowerCase();
  const known = [...lists.wellKnownDomains, ...lists.securityDomains];
  const redirect: HostsLine[] = [];
  const other: HostsLine[] = [];
  const security: HostsLine[] = [];
  const localNet: HostsLine[] = [];
  let blocked = 0;
  for (const l of lines) {
    const names = l.names.filter((n) => !LOCAL_NAMES.test(n) && n.toLowerCase() !== own && n.toLowerCase().split('.')[0] !== own);
    if (!names.length || IPV6_MULTICAST.test(l.ip)) continue;
    const blocking = isLoopback(l.ip) || isUnspecified(l.ip);
    if (blocking) {
      // A name with no dot is a computer name (Debian lists its own on 127.0.1.1), not a website.
      if (names.some((n) => underDomain(n, lists.securityDomains))) security.push(l);
      else blocked += names.filter((n) => n.includes('.')).length;
    } else if (names.some((n) => underDomain(n, known))) redirect.push(l);
    // "wpad" on a server out on the internet hands every browser that looks for a proxy someone else's proxy.
    else if (names.some((n) => /^wpad(\.|$)/i.test(n)) && !isLocalNetwork(l.ip)) redirect.push(l);
    else if (isLocalNetwork(l.ip)) localNet.push(l);
    // A company's own server, a developer's test site or a game server: set by hand as often as by adware.
    else other.push(l);
  }
  const out: Finding[] = [];
  const show = (ls: HostsLine[]) => ls.slice(0, 40).map((l) => `Line ${l.index + 1}: ${l.raw.trim()}`).concat(ls.length > 40 ? [`and ${ls.length - 40} more lines`] : []);
  const sha = textSha(text);
  const fix = (ls: HostsLine[]): Fix => ({ kind: 'hosts', file: opts.file, lines: ls.map((l) => l.index), sha });
  if (redirect.length)
    out.push({ id: 'hosts:redirect', check: 'hosts', level: 'problem', title: `${redirect.length} well-known website${redirect.length === 1 ? ' is' : 's are'} sent to a different server`, message: 'These lines make this computer go to another server when these names are typed, instead of the real website. Fake banking, support and download pages are set up this way. Unless a technician or the customer added them on purpose, take them out.', items: show(redirect), fix: fix(redirect), fixLabel: 'Take these lines out (they are kept as comments)', admin: opts.admin, ticked: true });
  if (security.length)
    out.push({ id: 'hosts:security', check: 'hosts', level: 'problem', title: 'Antivirus or update sites are blocked', message: 'These lines stop the computer reaching antivirus, Windows Update or other security sites, so protection stops updating. Malware adds them to protect itself.', items: show(security), fix: fix(security), fixLabel: 'Take these lines out (they are kept as comments)', admin: opts.admin, ticked: true });
  if (other.length)
    out.push({ id: 'hosts:other', check: 'hosts', level: 'attention', title: `${other.length} name${other.length === 1 ? ' is' : 's are'} sent to a server set by hand`, message: 'These lines send names to a server on the internet chosen by hand. Workplaces, developers and some games set these on purpose; adware sets them too. Ask the customer, and take them out only if nobody here added them.', items: show(other), fix: fix(other), fixLabel: 'Take these lines out (they are kept as comments)', admin: opts.admin, ticked: false });
  if (localNet.length)
    out.push({ id: 'hosts:local', check: 'hosts', level: 'info', title: 'Names for computers on the local network', message: 'These point names at addresses on the local network, such as a printer or a home server. Usually set up on purpose.', items: show(localNet), admin: opts.admin, ticked: false });
  if (blocked)
    out.push({ id: 'hosts:blocklist', check: 'hosts', level: 'info', title: `${blocked} website name${blocked === 1 ? ' is' : 's are'} blocked`, message: blocked > 50 ? 'This looks like an ad-blocking or privacy list someone set up on purpose. It blocks no security sites.' : 'These names are blocked on this computer. Ad blockers, privacy tools and parental controls do this; it blocks no security sites.', items: [], admin: opts.admin, ticked: false });
  return out;
}

/** The hosts text with the chosen lines kept as comments, so nothing is lost and the change is easy to see. */
export function commentOutHosts(text: string, indexes: number[], date: string): string {
  const eol = /\r\n/.test(text) ? '\r\n' : '\n';
  const set = new Set(indexes);
  return text
    .split(/\r?\n/)
    .map((l, i) => (set.has(i) ? `# Taken out by MendKit ${date}: ${l}` : l))
    .join(eol);
}

// ---------------------------------------------------------------------------------------------------------
// Windows internet settings blobs (Internet Settings\Connections: DefaultConnectionSettings, WinHttpSettings)
// ---------------------------------------------------------------------------------------------------------

/**
 * Layout: version (4 bytes), change counter (4), flags (4: 1 direct, 2 proxy, 4 configuration script,
 * 8 automatic detection), then length-prefixed strings: proxy server, bypass list, configuration script address.
 */
export function parseConnectionBlob(b64: string): { flags: number; proxy: string; bypass: string; pac: string } | null {
  const b = Buffer.from(b64, 'base64');
  if (b.length < 16) return null;
  const flags = b.readUInt32LE(8);
  let at = 12;
  const str = (): string => {
    if (at + 4 > b.length) return '';
    const n = b.readUInt32LE(at);
    at += 4;
    if (n > b.length - at) return '';
    const s = b.subarray(at, at + n).toString('latin1');
    at += n;
    return s;
  };
  const proxy = str();
  const bypass = str();
  const pac = str();
  return { flags, proxy, bypass, pac };
}

/** The same blob set to "no proxy, no configuration script", keeping automatic detection as it was. */
export function directBlob(b64: string): string {
  const b = Buffer.from(b64, 'base64');
  if (b.length < 12) return b64;
  const out = Buffer.from(b);
  out.writeUInt32LE((out.readUInt32LE(4) + 1) >>> 0, 4);
  out.writeUInt32LE((out.readUInt32LE(8) & 0x08) | 0x01, 8);
  return out.toString('base64');
}

// ---------------------------------------------------------------------------------------------------------
// Shortcut arguments
// ---------------------------------------------------------------------------------------------------------

/** Splits a command line into words, keeping quoted parts together (quotes stay on the word). */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (const ch of s) {
    if (ch === '"') q = !q;
    if (/\s/.test(ch) && !q) {
      if (cur) out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const URLISH = /^(https?:\/\/|www\.)\S+$|^[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|net|org|info|biz|xyz|top|club|online|site|io|co|us|ru|cn|me|live|app|pro|space|website|icu|buzz)(\/\S*)?$/i;

/** Website addresses added to a browser's arguments, and the arguments without them. */
export function stripUrls(args: string): { args: string; urls: string[] } {
  const urls: string[] = [];
  const keep: string[] = [];
  for (const w of splitArgs(args)) {
    const plain = w.replace(/^"|"$/g, '');
    if (!plain.startsWith('-') && URLISH.test(plain)) urls.push(plain);
    else keep.push(w);
  }
  return { args: keep.join(' '), urls };
}

// ---------------------------------------------------------------------------------------------------------
// Judging each check
// ---------------------------------------------------------------------------------------------------------

const ABOUT: Record<CheckId, [string, string]> = {
  hosts: ['Hosts file', 'A list of website names and the addresses this computer uses for them, read before the internet is asked. Adware and fake-support callers use it to send people to fake sites or to block antivirus updates.'],
  proxy: ['Proxy settings', 'A proxy passes all web traffic through another server. Adware sets one up to watch browsing and add advertising. Workplaces use them on purpose.'],
  dns: ['DNS servers', 'The servers that turn website names into addresses. Changed by hand to unknown servers, they can send people to fake sites even when the address typed is right.'],
  defender: ['Microsoft Defender exclusions and settings', 'Folders, file types and programs Microsoft Defender has been told not to scan, and policies that switch it off. Malware adds itself here so it is never found.'],
  ifeo: ['Programs redirected at start', 'Windows can be told to start a different program whenever a program starts (Image File Execution Options). Malware uses it to stop antivirus tools opening, or to open a back door at the sign-in screen.'],
  winlogon: ['What starts at sign-in', 'The programs Windows starts when someone signs in (Winlogon Shell and Userinit), and DLLs loaded into every program (AppInit_DLLs). Malware adds itself here to start before anything else.'],
  shortcuts: ['Browser shortcuts', 'Shortcuts on the desktop, Start menu and taskbar that start a browser. Adware adds a website to them so it opens every time the browser does.'],
  certs: ['Added root certificates', 'Root certificates decide which secure websites are trusted. One added by adware or a traffic-reading tool lets it read and change encrypted web pages.'],
  wmi: ['Hidden WMI tasks', 'Commands Windows Management Instrumentation runs on system events. A little-known way for malware to start that does not show in startup lists.'],
  ssh: ['Remote sign-in keys (SSH)', 'Keys that let someone sign in to this computer from another one with no password, when remote sign-in is on.'],
  cron: ['Scheduled commands (cron)', 'Commands the system runs on a timer. Malware uses them to download itself again.'],
  preload: ['Libraries loaded into every program', 'A list of libraries Linux loads into every program (/etc/ld.so.preload). It is normally empty; rootkits use it to hide.'],
};

const worst = (fs: Finding[]): Level => (fs.some((f) => f.level === 'problem') ? 'problem' : fs.some((f) => f.level === 'attention') ? 'attention' : fs.length ? 'info' : 'good');

function check(id: CheckId, findings: Finding[], good: string, opts: { skipped?: string } = {}): CheckResult {
  const [name, about] = ABOUT[id];
  if (opts.skipped && !findings.length) return { id, name, about, level: 'skipped', message: opts.skipped, findings };
  const level = worst(findings);
  const message =
    level === 'good' ? good : level === 'info' ? 'Nothing that adware usually changes. Details below.' : level === 'attention' ? 'Something here may have been changed. Look at the details below.' : 'Something here was changed in a way adware and malware do. Details below.';
  return { id, name, about, level, message: opts.skipped ? `${message} ${opts.skipped}` : message, findings };
}

const NEEDS_ADMIN: Record<string, string> = {
  win32: 'Part of this check needs MendKit running as administrator. On the Dashboard, click Restart as administrator, then scan again.',
  darwin: 'Part of this check needs administrator rights.',
  linux: 'Part of this check needs administrator rights.',
};

function proxyFindings(f: HijackFacts): Finding[] {
  const out: Finding[] = [];
  for (const p of f.proxies ?? []) {
    if (!p.enabled && !p.pac) {
      if (p.autodetect && p.id !== 'win-user' && p.id !== 'win-machine') out.push({ id: `proxy:${p.id}:wpad`, check: 'proxy', level: 'info', title: `${p.where}: finds a proxy by itself`, message: 'Automatic proxy detection is on. That is normal on work networks and harmless at home.', items: [], admin: p.admin, ticked: false });
      continue;
    }
    const localHost = (s: string) => s.split(/[;,\s]+/).some((part) => /^([a-z]+=)?((https?|socks\d?):\/\/)?(127\.|localhost\b|\[?::1\]?)/i.test(part));
    const local = (p.enabled && !!p.server && localHost(p.server)) || (!!p.pac && (localHost(p.pac) || /^file:/i.test(p.pac)));
    const items = [p.enabled && p.server ? `Proxy server: ${p.server}` : '', p.enabled && p.bypass ? `Not used for: ${p.bypass}` : '', p.pac ? `Configuration script: ${p.pac}` : ''].filter(Boolean);
    const level = local ? 'problem' : 'attention';
    out.push({
      id: `proxy:${p.id}`,
      check: 'proxy',
      level,
      title: `${p.where}: ${p.pac && !p.enabled ? 'a proxy configuration script is set' : 'a proxy is switched on'}`,
      message: local
        ? 'Web traffic goes through a program on this computer. Adware does this to watch browsing and add advertising. Unless it belongs to security or parental-control software the customer uses, switch it off.'
        : 'Web traffic goes through another server. If this is a work or school computer, ask before changing it. At home it is rarely needed.',
      items,
      fix: p.fix,
      fixLabel: p.fix ? 'Switch the proxy off (MendKit keeps the old setting)' : undefined,
      admin: p.admin,
      ticked: level === 'problem' && !!p.fix,
    });
  }
  // http_proxy and HTTPS_PROXY with the same value are one setting written twice.
  const env = new Map<string, { where: string; value: string; names: string[] }>();
  for (const e of f.envProxies) {
    const k = `${e.where}|${e.value}`;
    if (!env.has(k)) env.set(k, { where: e.where, value: e.value, names: [] });
    env.get(k)!.names.push(e.name);
  }
  for (const e of env.values())
    out.push({ id: `proxy:env:${e.where}:${e.names[0]}`, check: 'proxy', level: 'attention', title: `A proxy is set for command-line programs (${e.names.join(', ')})`, message: `Set in ${e.where}. Programs that read it send their traffic through ${e.value}. Remove it by hand if nobody here set it.`, items: e.names.map((n) => `${n}=${e.value}`), admin: false, ticked: false });
  return out;
}

function dnsFindings(f: HijackFacts, lists: HijackLists): Finding[] {
  const out: Finding[] = [];
  const label = (ip: string) => {
    const k = dnsKind(ip, lists);
    return `${ip}${k.name ? ` (${k.name})` : k.kind === 'local' ? ' (local network, usually the router)' : k.kind === 'loopback' ? ' (a program on this computer)' : ' (not a public DNS service MendKit knows)'}`;
  };
  for (const d of f.dns ?? []) {
    const manual = d.manual.map((ip) => ({ ip, ...dnsKind(ip, lists) }));
    const auto = d.auto.filter((ip) => !d.manual.includes(ip)).map((ip) => ({ ip, ...dnsKind(ip, lists) }));
    if (manual.length) {
      const bad = manual.some((m) => m.kind === 'bad');
      const unknown = manual.some((m) => m.kind === 'unknown');
      const loop = manual.some((m) => m.kind === 'loopback');
      const localOnly = manual.every((m) => m.kind === 'local');
      const level = bad ? 'problem' : unknown || loop ? 'attention' : 'info';
      // With its address typed in by hand too, the connection has no automatic DNS: clearing these leaves none.
      const fixable = !!d.fix && d.dhcp !== false;
      const noAuto = d.dhcp === false ? ' This connection also has its own address typed in by hand, so there is no automatic DNS to go back to and MendKit leaves it alone. If nobody here chose these servers, change them by hand in the network settings, for example to the router\'s address.' : '';
      out.push({
        id: `dns:${d.id}`,
        check: 'dns',
        level,
        title: `${d.where}: DNS servers typed in by hand`,
        message: (bad
          ? `These are servers known to be run by criminals to send people to fake sites.${d.dhcp === false ? '' : ' Put DNS back to automatic.'}`
          : unknown
            ? `These servers are not a public DNS service MendKit knows. DNS-changing malware sets servers like these.${d.dhcp === false ? '' : ' If the customer or their internet provider did not choose them, put DNS back to automatic.'}`
            : loop
              ? 'DNS goes to a program on this computer. VPN, parental-control and some security apps do this, and so does some adware. Check which program it is before changing it.'
              : localOnly
                ? 'Typed in by hand, pointing at the local network (usually the router or a home server). Usually set up on purpose.'
                : 'A well-known public DNS service chosen on purpose, usually for speed or filtering. Nothing to fix unless the customer did not choose it.') + noAuto,
        items: manual.map((m) => label(m.ip)),
        fix: fixable ? d.fix : undefined,
        fixLabel: fixable ? 'Put DNS back to automatic (MendKit keeps these servers)' : undefined,
        admin: d.admin,
        ticked: bad && fixable,
      });
    }
    const badAuto = auto.filter((a) => a.kind === 'bad');
    if (badAuto.length)
      out.push({ id: `dns:${d.id}:router`, check: 'dns', level: 'problem', title: `${d.where}: the router hands out criminal DNS servers`, message: 'The router itself has been changed. Every device on this network is affected. Sign in to the router, set its DNS back to automatic, change its admin password and update its firmware.', items: badAuto.map((a) => label(a.ip)), admin: false, ticked: false });
  }
  return out;
}

function defenderFindings(f: HijackFacts, lists: HijackLists): { findings: Finding[]; skipped?: string } {
  const d = f.defender;
  if (!d) return { findings: [] };
  const out: Finding[] = [];
  if (d.policyOff.length)
    out.push({ id: 'defender:policy', check: 'defender', level: 'problem', title: 'Microsoft Defender is switched off by a policy', message: `${d.policyOff.length === 1 ? 'This policy switches' : 'These policies switch'} part of Defender off. Malware sets them so it cannot be found. Unless another antivirus is installed on purpose, run "Secure this computer" from the Repair screen to turn Defender back on.`, items: d.policyOff, admin: true, ticked: false });
  const needAdmin = 'The list of exclusions can only be read with MendKit running as administrator. On the Dashboard, click Restart as administrator, then scan again.';
  if (d.exclusions === null) return { findings: out, skipped: needAdmin };
  const risky = (e: { type: string; value: string }) => {
    const v = e.value.toLowerCase();
    if (e.type === 'Path') return lists.defender.riskyPaths.some((r) => new RegExp(r, 'i').test(v));
    if (e.type === 'Extension') return lists.defender.riskyExtensions.includes(v.replace(/^\*?\./, ''));
    if (e.type === 'Process') return lists.defender.riskyProcesses.includes(path.win32.basename(v));
    return false;
  };
  const WHAT = { Path: 'Folder or file', Process: 'Program', Extension: 'File type', IpAddress: 'Network address' };
  d.exclusions.forEach((e, i) => {
    const bad = risky(e);
    out.push({
      id: `defender:${i}`,
      check: 'defender',
      level: bad ? 'problem' : 'attention',
      title: `${WHAT[e.type]} not scanned: ${e.value}`,
      message: bad
        ? 'Defender is told to skip a place or kind of file where malware lives. Nobody needs this; remove it.'
        : e.policy
          ? 'Set by a policy, so only that policy can remove it. If this is not a managed work computer, the policy itself was added by a program.'
          : 'Defender skips this. Games, development tools and some backup programs ask for this; if nobody here knows why it is there, remove it.',
      items: [],
      fix: e.policy ? undefined : { kind: 'defender', type: e.type, value: e.value },
      fixLabel: e.policy ? undefined : 'Remove this exclusion (MendKit can add it back)',
      admin: true,
      ticked: bad && !e.policy,
    });
  });
  // Policy exclusions can be read without administrator rights; the others cannot, so the list is not complete.
  return { findings: out, skipped: d.unreadable ? needAdmin.replace('The list of exclusions', 'The rest of the exclusions list') : undefined };
}

function ifeoFindings(f: HijackFacts, lists: HijackLists): Finding[] {
  return (f.ifeo ?? []).map((e, i) => {
    const exe = e.exe.toLowerCase();
    const dbg = path.win32.basename(e.value.replace(/^"([^"]+)".*$/, '$1').split(/\s+(?=[-/])/)[0]).toLowerCase();
    const known = lists.ifeo.knownDebuggers.includes(dbg);
    const backdoor = lists.ifeo.backdoorTargets.includes(exe);
    const blocked = lists.ifeo.blockedTargets.includes(exe);
    const level = backdoor ? 'problem' : known ? 'info' : blocked ? 'problem' : 'attention';
    const message = backdoor
      ? `Pressing the accessibility keys at the sign-in screen starts "${e.value}" instead, with full control of the computer and no password. This is a back door. Remove it.`
      : known
        ? `${e.exe} opens ${dbg} instead. Process Explorer and debugging tools do this on purpose.`
        : blocked
          ? `Starting ${e.exe} starts "${e.value}" instead, so the tool never opens. Malware does this to block antivirus and repair tools. Remove it.`
          : `Starting ${e.exe} also starts "${e.value}". Debugging tools set this; if nobody here did, remove it.`;
    return {
      id: `ifeo:${i}`,
      check: 'ifeo' as const,
      level,
      title: `${e.exe} is redirected${e.name === 'MonitorProcess' ? ' when it closes' : ''}`,
      message,
      items: [`${e.key}\\${e.name} = ${e.value}`],
      fix: { kind: 'reg', ops: [{ key: e.key, name: e.name, t: e.t ?? 'String', from: e.value, to: null }] },
      fixLabel: 'Remove the redirect (MendKit can put it back)',
      admin: true,
      ticked: level === 'problem',
    };
  });
}

/** The Windows folder, lower case, without a trailing backslash (SystemRoot is not always C:\\Windows). */
const winRoot = (f: HijackFacts): string => (f.systemRoot || 'C:\\Windows').replace(/\\+$/, '');
/** userinit.exe in the Windows system folder, written any of the ways Windows itself writes it. */
function isSystemUserinit(part: string, root: string): boolean {
  const p = part.trim().replace(/^"|"$/g, '').toLowerCase();
  return p === 'userinit.exe' || p === 'userinit' || p === `${root.toLowerCase()}\\system32\\userinit.exe` || /^%(systemroot|windir)%\\system32\\userinit\.exe$/.test(p);
}
function isSystemExplorer(v: string, root: string): boolean {
  const p = v.trim().replace(/,$/, '').replace(/^"|"$/g, '').toLowerCase();
  return p === 'explorer.exe' || p === 'explorer' || p === `${root.toLowerCase()}\\explorer.exe` || /^%(systemroot|windir)%\\explorer\.exe$/.test(p);
}

function winlogonFindings(f: HijackFacts): Finding[] {
  const out: Finding[] = [];
  const root = winRoot(f);
  for (const w of f.winlogon ?? []) {
    if (!w.value) continue;
    const v = String(w.value.v).trim();
    if (w.hive === 'HKLM' && w.name === 'Shell') {
      if (isSystemExplorer(v, root)) continue;
      out.push({ id: 'winlogon:shell', check: 'winlogon', level: 'problem', title: 'Windows starts something else instead of the desktop', message: `The sign-in shell is "${v}" instead of explorer.exe. Malware does this to start first. Kiosk computers change it on purpose.`, items: [`${w.key}\\Shell = ${v}`], fix: { kind: 'reg', ops: [{ key: w.key, name: 'Shell', t: w.value.t, from: w.value.v, to: 'explorer.exe' }] }, fixLabel: 'Set it back to explorer.exe (MendKit can put it back)', admin: true, ticked: true });
    } else if (w.hive === 'HKLM' && w.name === 'Userinit') {
      const parts = v.split(',').map((x) => x.trim()).filter(Boolean);
      if (parts.length === 1 && isSystemUserinit(parts[0], root)) continue;
      // Keep the userinit.exe already there (Windows is not always on C:); without one, the one in this Windows folder.
      const keep = parts.find((p) => isSystemUserinit(p, root) && /\\/.test(p)) ?? `${root}\\system32\\userinit.exe`;
      const extra = parts.filter((p) => !isSystemUserinit(p, root));
      out.push({ id: 'winlogon:userinit', check: 'winlogon', level: 'problem', title: 'Something extra starts at every sign-in', message: `Userinit should only start userinit.exe from the Windows folder. It ${extra.length ? `also starts: ${extra.join(', ')}` : `is "${v}"`}. Malware hides here.`, items: [`${w.key}\\Userinit = ${v}`], fix: { kind: 'reg', ops: [{ key: w.key, name: 'Userinit', t: w.value.t, from: w.value.v, to: `${keep.replace(/^"|"$/g, '')},` }] }, fixLabel: 'Set it back to userinit.exe only (MendKit can put it back)', admin: true, ticked: true });
    } else if (w.hive === 'HKCU' && w.name === 'Shell') {
      if (isSystemExplorer(v, root)) continue;
      out.push({ id: 'winlogon:user-shell', check: 'winlogon', level: 'problem', title: 'This account starts something else instead of the desktop', message: `This account's sign-in shell is "${v}". It should not be set at all. Malware uses it because it needs no administrator rights.`, items: [`${w.key}\\Shell = ${v}`], fix: { kind: 'reg', ops: [{ key: w.key, name: 'Shell', t: w.value.t, from: w.value.v, to: null }] }, fixLabel: 'Remove it (MendKit can put it back)', admin: false, ticked: true });
    }
  }
  for (const a of f.appinit ?? []) {
    if (!a.load || !a.dlls.trim()) continue;
    out.push({ id: 'winlogon:appinit', check: 'winlogon', level: 'attention', title: 'DLLs are loaded into every program (AppInit_DLLs)', message: 'A few old programs use this; adware and malware use it to get inside every program. Check the files with Autoruns (Tools screen) and remove the entry there if nobody recognises it.', items: [a.dlls], admin: true, ticked: false });
  }
  return out;
}

function shortcutFindings(f: HijackFacts, lists: HijackLists): Finding[] {
  const out: Finding[] = [];
  const browserExe = new Set(lists.browsers.exe);
  const linuxBrowsers = lists.browsers.linux;
  // The adware pattern is the browser's own shortcut ("Google Chrome", "Firefox Web Browser") with a site added.
  // A shortcut someone made for a site ("Netflix", a web-app launcher) also starts the browser with an address.
  const browserWord = new RegExp(`\\b(${lists.browsers.names.join('|')})\\b`, 'i');
  const isBrowsersOwn = (s: { file: string; name: string }) => browserWord.test(s.name) || linuxBrowsers.includes(path.basename(s.file).replace(/\.desktop$/i, ''));
  const urlFinding = (s: { file: string; name: string; target: string; args: string; admin: boolean }, i: number, urls: string[], fix: Fix, what: string): Finding => {
    const own = isBrowsersOwn(s);
    return {
      id: `shortcuts:${i}`,
      check: 'shortcuts',
      level: own ? 'problem' : 'attention',
      title: own ? `"${s.name}" opens a website every time` : `"${s.name}" opens a website`,
      message: own
        ? `This ${what} starts the browser with ${urls.join(', ')} added. Adware does this so its page opens every time.`
        : `This ${what} starts the browser at ${urls.join(', ')}. People make ${what}s like this for sites they use; adware makes them too. Take the address out only if nobody here made it.`,
      items: [s.file, `Runs: ${s.target} ${s.args}`],
      fix,
      fixLabel: `Take the website out (MendKit keeps a copy${what === 'shortcut' ? ' of the shortcut' : ''})`,
      admin: s.admin,
      ticked: own,
    };
  };
  (f.shortcuts ?? []).forEach((s, i) => {
    if (f.platform === 'linux') {
      const { args, urls } = stripUrls(s.args);
      if (!urls.length) return;
      out.push(urlFinding({ ...s, admin: false }, i, urls, { kind: 'desktop-file', file: s.file, from: `${s.target} ${s.args}`.trim(), to: `${s.target} ${args}`.trim() }, 'launcher'));
      return;
    }
    const exe = path.win32.basename(s.target).toLowerCase();
    const namedLikeBrowser = new RegExp(`^(google |microsoft |mozilla )?(${lists.browsers.names.join('|')})( browser)?$`, 'i').test(s.name.trim());
    if (browserExe.has(exe)) {
      const { args, urls } = stripUrls(s.args);
      if (!urls.length) return;
      out.push(urlFinding(s, i, urls, { kind: 'shortcut', file: s.file, from: s.args, to: args }, 'shortcut'));
    } else if (namedLikeBrowser && s.target && !linuxBrowsers.includes(exe) && !/\.(url|website)$/i.test(s.file) && !/(chrome_proxy|launcher|update|setup|installer)\.exe$/i.test(exe)) {
      out.push({ id: `shortcuts:${i}`, check: 'shortcuts', level: 'problem', title: `"${s.name}" is named like a browser but starts something else`, message: `It starts ${s.target}. Adware replaces browser shortcuts like this. Delete the shortcut and pin the real browser again.`, items: [s.file, `Runs: ${s.target} ${s.args}`], admin: s.admin, ticked: false });
    }
  });
  return out;
}

function certFindings(f: HijackFacts, lists: HijackLists): Finding[] {
  const out: Finding[] = [];
  const has = (name: string, words: string[]) => words.find((w) => name.toLowerCase().includes(w.toLowerCase()));
  const seen = new Set<string>();
  for (const c of f.certs ?? []) {
    const key = `${c.name}|${c.where}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const bad = has(c.name, lists.certs.bad);
    const spy = has(c.name, lists.certs.interceptors);
    const sec = has(c.name, lists.certs.security);
    if (bad) out.push({ id: `certs:${out.length}`, check: 'certs', level: 'problem', title: `Adware certificate: ${bad}`, message: 'This certificate was put there by adware so it can read and change secure web pages. Remove it with the maker\'s removal tool or in the certificate manager (certmgr.msc on Windows, Keychain Access on a Mac).', items: [c.name, c.where], admin: true, ticked: false });
    else if (spy) out.push({ id: `certs:${out.length}`, check: 'certs', level: 'attention', title: `Traffic-reading certificate: ${spy}`, message: 'Developer and workplace tools add these to read encrypted traffic. If nobody here uses that tool, remove the certificate.', items: [c.name, c.where], admin: true, ticked: false });
    else if (sec) out.push({ id: `certs:${out.length}`, check: 'certs', level: 'info', title: `Security software certificate: ${sec}`, message: 'Antivirus that checks secure web pages adds one of these. Normal while that antivirus is installed.', items: [c.name, c.where], admin: true, ticked: false });
    else if (c.added) out.push({ id: `certs:${out.length}`, check: 'certs', level: 'attention', title: `Root certificate added by hand: ${c.name.replace(/^.*?CN=([^,]+).*$/, '$1')}`, message: 'Someone or something added this to the trusted list. Workplaces, schools and some home routers do this. If nobody recognises it, remove it.', items: [c.name, c.where], admin: true, ticked: false });
  }
  return out;
}

function wmiFindings(f: HijackFacts): Finding[] {
  return (f.wmi ?? []).map((w, i) => ({ id: `wmi:${i}`, check: 'wmi' as const, level: 'problem' as const, title: `"${w.name}" runs a ${w.kind === 'script' ? 'script' : 'command'} on a system event`, message: 'Very few real programs do this; coin miners and other malware do. Look it up, and remove it with Autoruns (WMI tab) if nobody recognises it.', items: [w.command.slice(0, 400)], admin: true, ticked: false }));
}

function sshFindings(f: HijackFacts): Finding[] {
  const out: Finding[] = [];
  (f.ssh ?? []).forEach((s, i) => {
    if (!s.keys.length) return;
    const level = s.serverOn === false ? 'info' : 'attention';
    out.push({
      id: `ssh:${i}`,
      check: 'ssh',
      level,
      title: `${s.keys.length} key${s.keys.length === 1 ? '' : 's'} can sign in to this computer over SSH`,
      message:
        s.serverOn === false
          ? 'Remote sign-in (the SSH server) is off, so these keys do nothing now. They would work as soon as it is turned on.'
          : 'Whoever holds these keys can sign in from anywhere this computer can be reached, with no password. Fake support callers sometimes leave one behind. If the customer does not use SSH, set the file aside.',
      items: [s.file, ...s.keys],
      fix: s.own ? { kind: 'set-aside', file: s.file } : undefined,
      fixLabel: s.own ? 'Set the file aside (renamed beside it, so it can be put back)' : undefined,
      admin: !s.own,
      ticked: false,
    });
  });
  return out;
}

const CRON_BAD = /(curl|wget|fetch)\b[^|;]*\|\s*(ba|z|da)?sh\b|base64\s+(-d|--decode)|\/dev\/shm\/|\bnc\b[^|;]*\s-e\s|\/tmp\/\.[^\s/]+|python[23]?\s+-c\s|perl\s+-e\s|bash\s+-i\s+>&\s*\/dev\/tcp/i;
function cronFindings(f: HijackFacts): Finding[] {
  const bad = (f.cron ?? []).filter((c) => CRON_BAD.test(c.line));
  if (!bad.length) return [];
  return [{ id: 'cron:bad', check: 'cron', level: 'problem', title: 'Scheduled commands that download and run code', message: 'These lines fetch something from the internet and run it, or run hidden code. Malware uses this to reinstall itself. Remove them with "crontab -e" (or from the file named) once you know what they are.', items: bad.map((c) => `${c.where}: ${c.line}`), admin: bad.some((c) => !/^crontab/.test(c.where)), ticked: false }];
}

function preloadFindings(f: HijackFacts): Finding[] {
  if (!f.preload || !f.preload.length) return [];
  return [{ id: 'preload', check: 'preload', level: 'problem', title: 'Libraries are loaded into every program', message: '/etc/ld.so.preload is normally empty. Rootkits use it to hide files and programs. Find which package owns each library (dpkg -S or rpm -qf); one that belongs to no package needs a closer look before anything is removed.', items: f.preload, admin: true, ticked: false }];
}

/** Judges everything read from the computer: one result per check, worst first within each. */
export function analyse(f: HijackFacts, lists: HijackLists): CheckResult[] {
  const out: CheckResult[] = [];
  const win = f.platform === 'win32';
  const order = { problem: 0, attention: 1, info: 2 } as const;
  const sorted = (fs: Finding[]) => [...fs].sort((a, b) => order[a.level] - order[b.level]);

  // Hosts file
  const hostsF: Finding[] = [];
  if (f.hostsFolder) hostsF.push({ id: 'hosts:folder', check: 'hosts', level: 'problem', title: 'Windows reads the hosts file from another folder', message: `Windows is told to read its hosts file from ${f.hostsFolder.value} instead of ${f.hostsFolder.usual}. Malware does this so its own hosts file is used and the usual one looks clean.`, items: [f.hostsFolder.value], fix: f.hostsFolder.fix, fixLabel: 'Set it back to the usual folder (MendKit can put it back)', admin: true, ticked: true });
  if (f.hosts?.text != null) hostsF.push(...hostsFindings(f.hosts.text, lists, { file: f.hosts.file, hostname: f.hostname, admin: f.hosts.admin }));
  out.push(!f.hosts || f.hosts.text == null ? check('hosts', sorted(hostsF), '', { skipped: `The hosts file could not be read${f.hosts?.error ? ` (${f.hosts.error})` : ''}.` }) : check('hosts', sorted(hostsF), 'Only the usual entries.'));

  out.push(f.proxies === null ? check('proxy', [], '', { skipped: 'The proxy settings could not be read.' }) : check('proxy', sorted(proxyFindings(f)), 'No proxy is set. Web traffic goes straight out.'));
  out.push(f.dns === null ? check('dns', [], '', { skipped: 'The DNS settings could not be read.' }) : check('dns', sorted(dnsFindings(f, lists)), 'Automatic: the router chooses the DNS servers, as usual.'));

  if (win) {
    if (f.defender === null || f.defender === undefined) out.push(check('defender', [], '', { skipped: 'Microsoft Defender is not on this computer, or could not be asked. If another antivirus is installed, check its own exclusions list.' }));
    else {
      const d = defenderFindings(f, lists);
      out.push(check('defender', sorted(d.findings), 'No exclusions, and no policy switches Defender off.', { skipped: d.skipped }));
    }
    out.push(f.ifeo === null ? check('ifeo', [], '', { skipped: 'The list could not be read.' }) : check('ifeo', sorted(ifeoFindings(f, lists)), 'No program is redirected.'));
    out.push(f.winlogon === null ? check('winlogon', [], '', { skipped: 'The sign-in settings could not be read.' }) : check('winlogon', sorted(winlogonFindings(f)), 'Only the usual programs start at sign-in.'));
  }
  if (f.platform !== 'darwin') out.push(f.shortcuts === null ? check('shortcuts', [], '', { skipped: 'The shortcuts could not be read.' }) : check('shortcuts', sorted(shortcutFindings(f, lists)), 'No browser shortcut has a website added.'));
  out.push(f.certs === null ? check('certs', [], '', { skipped: 'The certificate list could not be read.' }) : check('certs', sorted(certFindings(f, lists)), win ? 'No adware or traffic-reading certificates, and none added by hand for this account.' : 'No root certificates were added by hand.'));
  if (win) out.push(f.wmi === null || f.wmi === undefined ? check('wmi', [], '', { skipped: NEEDS_ADMIN.win32 }) : check('wmi', wmiFindings(f), 'No hidden commands.'));
  out.push(f.ssh === null ? check('ssh', [], '', { skipped: 'The key files could not be read.' }) : check('ssh', sorted(sshFindings(f)), 'No keys can sign in to this account.'));
  if (!win) out.push(f.cron === null ? check('cron', [], '', { skipped: 'The scheduled commands could not be read.' }) : check('cron', cronFindings(f), 'No scheduled command downloads and runs code.'));
  if (f.platform === 'linux') out.push(f.preload === null || f.preload === undefined ? check('preload', [], '', { skipped: 'The file could not be read.' }) : check('preload', preloadFindings(f), 'Empty, as it should be.'));
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Fixes and their undo
// ---------------------------------------------------------------------------------------------------------

/** What the Undo Center keeps for one fix. */
export interface UndoRecord {
  id: string;
  when: string;
  check: CheckId;
  title: string;
  platform: string;
  fix: Fix;
  /** Hosts and shortcut fixes: the original file and the file MendKit wrote. */
  backup?: string;
  wrote?: string;
}

export const psq = (s: string | number): string => (typeof s === 'number' ? String(s) : `'${String(s).replace(/'/g, "''")}'`);
export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const ps = (script: string): Pick<CommandDef, 'exec' | 'args'> => ({ exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; ${script}`] });
const sh = (script: string): Pick<CommandDef, 'exec' | 'args'> => ({ exec: '/bin/sh', args: ['-c', script] });

const CHANGED_NOTE = { pattern: 'CHANGED_SINCE_SCAN', level: 'attention' as Level, message: 'Not changed: this setting is no longer what MendKit saw when it scanned, so it was left alone. Scan again and decide from what is there now.' };
const NOT_MENDKIT_NOTE = { pattern: 'NOT_AS_MENDKIT_LEFT_IT', level: 'attention' as Level, message: 'Not put back: this was changed again after MendKit changed it, so MendKit left it alone. The old value is in the Undo Center record and the MendKit log.' };
const ROLLED_BACK_NOTE = { pattern: 'ROLLED_BACK', level: 'problem' as Level, message: 'Nothing was changed: one of the values could not be written, so MendKit put back the ones it had already written. The log has the reason.' };

function def(id: string, name: string, cmd: Pick<CommandDef, 'exec' | 'args'>, admin: boolean, ok: string, problem: string): CommandDef {
  // Values read from the computer go in as they are: the engine would otherwise replace %windir% and the like
  // with the folder, so a REG_EXPAND_SZ value would never match the scan and an undo would write it changed.
  return { id, name, description: name, ...cmd, admin, literalArgs: true, safety: { level: 'change', warn: name, undo: 'Undo Center, Hijacked settings put back.' }, typicalMinutes: 1, friendly: { title: name, ok, problem, notes: [CHANGED_NOTE, NOT_MENDKIT_NOTE, ROLLED_BACK_NOTE] } };
}

/**
 * A PowerShell script that changes registry values only if every one is still what it was expected to be,
 * so a value changed since the scan (or since the fix, for an undo) is never overwritten.
 */
export function regScript(ops: RegOp[], direction: 'apply' | 'undo'): string {
  const list = ops.map((o) => {
    // e: the value expected now and its type; p: the value written and its type.
    const [expect, et, put, pt] = direction === 'apply' ? [o.from, o.t, o.to, o.tt ?? o.t] : [o.to, o.tt ?? o.t, o.from, o.t];
    return `@{k=${psq(o.key)}; n=${psq(o.name)}; et=${psq(et)}; e=${expect === null ? '$null' : psq(expect)}; pt=${psq(pt)}; p=${put === null ? '$null' : psq(put)}}`;
  });
  const miss = direction === 'apply' ? 'CHANGED_SINCE_SCAN' : 'NOT_AS_MENDKIT_LEFT_IT';
  return [
    `$ops = @(${list.join(', ')})`,
    'function Get-MkCurrentValue($k, $n) { try { $key = Get-Item -LiteralPath $k -ErrorAction Stop; $v = $key.GetValue($n, $null, \'DoNotExpandEnvironmentNames\'); if ($null -eq $v) { return $null }; if ($v -is [byte[]]) { return [Convert]::ToBase64String($v) }; return "$v" } catch { return $null } }',
    // Windows rewrites the connection settings blobs by itself (a change counter, and the result of proxy
    // detection after the strings, automatic detection switched off, the proxy address copied in while the
    // proxy is off), so they are compared by what is in effect: whether the proxy and the configuration
    // script are on, and the address of each one that is on.
    'function Get-MkBlobMeaning($b64) { $b = [Convert]::FromBase64String($b64); if ($b.Length -lt 16) { return $b64 }; $f = [BitConverter]::ToUInt32($b, 8); $s = @(); $at = 12; for ($i = 0; $i -lt 3; $i++) { if ($at + 4 -gt $b.Length) { break }; $n = [BitConverter]::ToUInt32($b, $at); $at += 4; if ($n -gt $b.Length - $at) { break }; $s += [Text.Encoding]::ASCII.GetString($b, $at, $n); $at += $n }; while ($s.Count -lt 3) { $s += \'\' }; $m = "proxy=$([int](($f -band 2) -ne 0)) script=$([int](($f -band 4) -ne 0))"; if ($f -band 2) { $m += "|$($s[0])|$($s[1])" }; if ($f -band 4) { $m += "|$($s[2])" }; return $m }',
    // A blob written back carries the next change counter, so Windows takes it as the newest settings.
    'function Set-MkValue($k, $n, $t, $p) { if ($null -eq $p) { if ($null -ne (Get-MkCurrentValue $k $n)) { Remove-ItemProperty -LiteralPath $k -Name $n -ErrorAction Stop }; return }; if (-not (Test-Path -LiteralPath $k)) { New-Item -Path $k -Force -ErrorAction Stop | Out-Null }; $v = $p; if ($t -eq \'Binary\') { $v = [Convert]::FromBase64String($p); $cur = Get-MkCurrentValue $k $n; if ($cur -and $v.Length -ge 8) { $cb = [Convert]::FromBase64String($cur); if ($cb.Length -ge 8) { [BitConverter]::GetBytes([uint32](([BitConverter]::ToUInt32($cb, 4) + 1) % 4294967296)).CopyTo($v, 4) } } } elseif ($t -eq \'DWord\') { $v = [int]$p }; New-ItemProperty -LiteralPath $k -Name $n -PropertyType $t -Value $v -Force -ErrorAction Stop | Out-Null }',
    `$off = @($ops | Where-Object { $c = Get-MkCurrentValue $_.k $_.n; if ($null -eq $_.e) { $null -ne $c } elseif ($null -eq $c) { $true } elseif ($_.et -eq 'Binary') { (Get-MkBlobMeaning $c) -cne (Get-MkBlobMeaning "$($_.e)") } else { $c -cne "$($_.e)" } })`,
    `if ($off.Count) { "${miss}: $(($off | ForEach-Object { $_.n }) -join ', ')"; exit 3 }`,
    // All or nothing: a value that cannot be written puts back the ones already written, so no half-done change
    // is left without an Undo Center record.
    '$done = New-Object System.Collections.ArrayList',
    'try { foreach ($o in $ops) { Set-MkValue $o.k $o.n $o.pt $o.p; [void]$done.Add($o) } } catch { "WRITE_FAILED: $($_.Exception.Message)"; $done.Reverse(); foreach ($o in $done) { try { Set-MkValue $o.k $o.n $o.et $o.e } catch { "ROLLBACK_FAILED: $($o.k)\\$($o.n)" } }; \'ROLLED_BACK\'; exit 4 }',
    // Running programs re-read the proxy settings now rather than at their next start.
    "if ($ops | Where-Object { $_.k -match 'Internet Settings' }) { try { Add-Type -Namespace MK -Name Inet -MemberDefinition '[DllImport(\"wininet.dll\")] public static extern bool InternetSetOption(System.IntPtr h, int o, System.IntPtr b, int l);' -ErrorAction Stop; [void][MK.Inet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0); [void][MK.Inet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) } catch { } }",
    "'REGISTRY_CHANGED'",
  ].join('\n');
}

const stamp = (d = new Date()) => d.toISOString().replace(/[:.]/g, '-');

/**
 * Replaces a file's content in place: the file is opened as it is and cut to the new length, never created
 * again. Windows refuses to create over a file marked hidden or system (adware marks the hosts file so), and
 * writing in place keeps its attributes, owner and permissions.
 */
export function writeInPlace(file: string, data: Buffer): void {
  const fd = fs.openSync(file, 'r+');
  try {
    fs.ftruncateSync(fd, 0);
    let at = 0;
    while (at < data.length) at += fs.writeSync(fd, data, at, data.length - at, at);
  } finally {
    fs.closeSync(fd);
  }
}

/** Hosts file: write the new text only while the file is still exactly what was scanned. */
function hostsSteps(platform: string, file: string, backup: string, wrote: string, direction: 'apply' | 'undo', id: string, name: string, admin: boolean): CommandDef | ActionStep {
  const [expect, put] = direction === 'apply' ? [backup, wrote] : [wrote, backup];
  if (platform === 'win32') {
    return {
      id,
      name,
      admin,
      ok: direction === 'apply' ? 'The lines were taken out. They stay in the file as comments, and the Undo Center can put the old file back.' : 'The hosts file is back as it was.',
      problem: 'The hosts file could not be changed.',
      notes: [CHANGED_NOTE, NOT_MENDKIT_NOTE],
      action: async (write) => {
        if (!fs.readFileSync(file).equals(fs.readFileSync(expect))) {
          write(direction === 'apply' ? 'CHANGED_SINCE_SCAN: the hosts file\n' : 'NOT_AS_MENDKIT_LEFT_IT: the hosts file\n');
          return { ok: false, note: direction === 'apply' ? 'The hosts file changed since the scan' : 'The hosts file changed since MendKit edited it' };
        }
        // Some adware marks the file read-only so it cannot be cleaned; the mark is kept as it was.
        const ro = (fs.statSync(file).mode & 0o200) === 0;
        if (ro) fs.chmodSync(file, 0o666);
        try {
          writeInPlace(file, fs.readFileSync(put));
        } finally {
          if (ro) fs.chmodSync(file, 0o444);
        }
        write(`Wrote ${file}\n`);
        return { ok: true };
      },
    };
  }
  // Clearing the name cache is a courtesy: its result never decides whether the change worked.
  const flush = platform === 'darwin' ? 'dscacheutil -flushcache 2>/dev/null; killall -HUP mDNSResponder 2>/dev/null' : 'command -v resolvectl >/dev/null 2>&1 && resolvectl flush-caches 2>/dev/null';
  const miss = direction === 'apply' ? 'CHANGED_SINCE_SCAN' : 'NOT_AS_MENDKIT_LEFT_IT';
  const same = `{ if command -v cmp >/dev/null 2>&1; then cmp -s ${shq(file)} ${shq(expect)}; else [ "$(cat ${shq(file)})" = "$(cat ${shq(expect)})" ]; fi; }`;
  const script = `if ${same}; then cat ${shq(put)} > ${shq(file)} || exit 1; echo HOSTS_WRITTEN; ${flush}; exit 0; else echo '${miss}: the hosts file'; exit 3; fi`;
  return def(id, name, sh(script), true, direction === 'apply' ? 'The lines were taken out. They stay in the file as comments, and the Undo Center can put the old file back.' : 'The hosts file is back as it was.', 'The hosts file could not be changed.');
}

/** A desktop launcher or shortcut file: copy kept, then the Exec line rewritten (Linux). */
function desktopFileStep(fix: Extract<Fix, { kind: 'desktop-file' }>, backup: string, direction: 'apply' | 'undo', id: string, name: string): ActionStep {
  return {
    id,
    name,
    admin: false,
    ok: direction === 'apply' ? 'The website was taken out of the launcher. The Undo Center can put the old one back.' : 'The launcher is back as it was.',
    problem: 'The launcher could not be changed.',
    notes: [CHANGED_NOTE, NOT_MENDKIT_NOTE],
    action: async (write) => {
      const text = fs.readFileSync(fix.file, 'utf8');
      if (direction === 'apply') {
        if (!text.split(/\r?\n/).some((l) => l.replace(/^Exec=/, '') === fix.from && /^Exec=/.test(l))) {
          write('CHANGED_SINCE_SCAN: the launcher\n');
          return { ok: false, note: 'The launcher changed since the scan' };
        }
        fs.copyFileSync(fix.file, backup);
        fs.writeFileSync(fix.file, text.split(/\r?\n/).map((l) => (/^Exec=/.test(l) && l.slice(5) === fix.from ? `Exec=${fix.to}` : l)).join('\n'));
      } else {
        if (!text.split(/\r?\n/).some((l) => l === `Exec=${fix.to}`)) {
          write('NOT_AS_MENDKIT_LEFT_IT: the launcher\n');
          return { ok: false, note: 'The launcher changed since MendKit edited it' };
        }
        fs.copyFileSync(backup, fix.file);
      }
      write(`Wrote ${fix.file}\n`);
      return { ok: true };
    },
  };
}

/** SSH keys: renamed beside themselves, so SSH no longer reads them and nothing is deleted. */
function setAsideStep(file: string, aside: string, direction: 'apply' | 'undo', id: string, name: string): ActionStep {
  return {
    id,
    name,
    admin: false,
    ok: direction === 'apply' ? `Renamed to ${path.basename(aside)}. SSH no longer reads it; the Undo Center can put it back.` : 'The key file is back in place.',
    problem: 'The key file could not be moved.',
    notes: [CHANGED_NOTE, NOT_MENDKIT_NOTE],
    action: async (write) => {
      const [from, to] = direction === 'apply' ? [file, aside] : [aside, file];
      if (!fs.existsSync(from)) {
        write(`${direction === 'apply' ? 'CHANGED_SINCE_SCAN' : 'NOT_AS_MENDKIT_LEFT_IT'}: ${from} is not there\n`);
        return { ok: false, note: `${from} is not there` };
      }
      if (fs.existsSync(to)) {
        write(`NOT_AS_MENDKIT_LEFT_IT: ${to} already exists\n`);
        return { ok: false, note: `${to} already exists, so nothing was moved` };
      }
      fs.renameSync(from, to);
      write(`Moved ${from} to ${to}\n`);
      return { ok: true };
    },
  };
}

/** A step that changes nothing and says why (the setting is no longer what the scan saw). */
function refusedStep(id: string, name: string, line: string): ActionStep {
  return {
    id,
    name,
    admin: false,
    ok: '',
    problem: 'MendKit did not change this.',
    notes: [CHANGED_NOTE, NOT_MENDKIT_NOTE],
    action: async (write) => {
      write(`${line}\n`);
      return { ok: false, note: 'Not changed' };
    },
  };
}

/** Shell test: what a networksetup "get" command prints shows the proxy on at this host and port, or off. */
function macProxyIs(get: string, service: string, want: { host: string; port: string } | 'off'): string {
  const out = `"$(networksetup ${get} ${shq(service)})"`;
  if (want === 'off') return `printf '%s\\n' ${out} | grep -qx 'Enabled: No'`;
  return `{ o=${out}; printf '%s\\n' "$o" | grep -qx 'Enabled: Yes' && printf '%s\\n' "$o" | grep -qxF ${shq(`Server: ${want.host}`)} && printf '%s\\n' "$o" | grep -qxF ${shq(`Port: ${want.port}`)}; }`;
}
function macPacIs(service: string, want: string | 'off'): string {
  const out = `"$(networksetup -getautoproxyurl ${shq(service)})"`;
  if (want === 'off') return `printf '%s\\n' ${out} | grep -qx 'Enabled: No'`;
  return `{ o=${out}; printf '%s\\n' "$o" | grep -qx 'Enabled: Yes' && printf '%s\\n' "$o" | grep -qxF ${shq(`URL: ${want}`)}; }`;
}
/** The DNS servers networksetup lists for a service, one line of addresses separated by spaces. */
const macDnsNow = (service: string) => `"$(networksetup -getdnsservers ${shq(service)} | grep -E '^[0-9A-Fa-f:.]+$' | tr '\\n' ' ')"`;
/** kreadconfig5/6 beside the kwriteconfig MendKit found. */
const kdeReader = (tool: string) => tool.replace(/kwriteconfig(\d)$/, 'kreadconfig$1');
const kdeTypeIs = (tool: string, v: string) => `[ "$(${shq(kdeReader(tool))} --file kioslaverc --group 'Proxy Settings' --key ProxyType)" = ${shq(v)} ]`;
/** The DNS servers NetworkManager keeps for a connection, without separators, for comparing. */
const nmDnsIs = (uuid: string, family: 'ipv4' | 'ipv6', servers: string) => `[ "$(nmcli -g ${family}.dns connection show ${shq(uuid)} | tr -d ', |\\n')" = ${shq(servers.replace(/[, |]/g, ''))} ]`;

/**
 * The step that applies one fix, and the record the Undo Center keeps. backupDir is MendKit's own folder for
 * copies of files it changes; it must exist.
 */
export function fixStep(platform: string, finding: Finding, n: number, backupDir: string, now = new Date()): { step: CommandDef | ActionStep; record: UndoRecord } {
  const fix = finding.fix;
  if (!fix) throw new Error(`"${finding.title}" has no fix`);
  const id = `hijack-fix-${n}`;
  const name = finding.title;
  const record: UndoRecord = { id: `${stamp(now)}-${n}`, when: now.toISOString(), check: finding.check, title: finding.title, platform, fix };
  const ok = 'Done. The Undo Center can put it back.';
  const problem = 'MendKit could not change this. The log has the reason.';
  switch (fix.kind) {
    case 'hosts': {
      const text = fs.readFileSync(fix.file, 'utf8');
      // The line numbers are the scan's: on any other text they would comment out the wrong lines.
      if (fix.sha && textSha(text) !== fix.sha) return { step: refusedStep(id, name, 'CHANGED_SINCE_SCAN: the hosts file changed after the scan'), record };
      record.backup = path.join(backupDir, `hosts-${record.id}.original`);
      record.wrote = path.join(backupDir, `hosts-${record.id}.mendkit`);
      fs.copyFileSync(fix.file, record.backup);
      fs.writeFileSync(record.wrote, commentOutHosts(text, fix.lines, now.toISOString().slice(0, 10)));
      return { step: hostsSteps(platform, fix.file, record.backup, record.wrote, 'apply', id, name, finding.admin), record };
    }
    case 'reg':
      return { step: def(id, name, ps(regScript(fix.ops, 'apply')), finding.admin, ok, problem), record };
    case 'win-dns':
      return { step: def(id, name, ps(`$a = ${psq(fix.alias)}; $now = @(Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\' + (Get-NetAdapter -Name $a -ErrorAction Stop).InterfaceGuid) -Name NameServer -ErrorAction SilentlyContinue).NameServer -split '[ ,]' | Where-Object { $_ }; $want = @(${fix.servers.filter(isIPv4).map(psq).join(', ')}); if (($now -join ',') -ne ($want -join ',')) { 'CHANGED_SINCE_SCAN: DNS servers'; exit 3 }; Set-DnsClientServerAddress -InterfaceAlias $a -ResetServerAddresses -ErrorAction Stop; Clear-DnsClientCache; 'DNS_AUTOMATIC'`), true, 'DNS is back to automatic. The Undo Center can put the old servers back.', problem), record };
    case 'defender':
      return { step: def(id, name, ps(`Remove-MpPreference -Exclusion${fix.type} ${psq(fix.value)} -ErrorAction Stop; 'EXCLUSION_REMOVED'`), true, 'The exclusion was removed, so Defender scans it again. The Undo Center can add it back.', problem), record };
    case 'shortcut': {
      record.backup = path.join(backupDir, `shortcut-${record.id}.lnk`);
      return { step: def(id, name, ps(`$f = ${psq(fix.file)}; $s = (New-Object -ComObject WScript.Shell).CreateShortcut($f); if ($s.Arguments -cne ${psq(fix.from)}) { 'CHANGED_SINCE_SCAN: the shortcut'; exit 3 }; Copy-Item -LiteralPath $f -Destination ${psq(record.backup)} -Force -ErrorAction Stop; $s.Arguments = ${psq(fix.to)}; $s.Save(); 'SHORTCUT_FIXED'`), finding.admin, 'The website was taken out of the shortcut. The Undo Center can put the old shortcut back.', problem), record };
    }
    case 'mac-proxy': {
      const s = shq(fix.service);
      const still = [fix.web && macProxyIs('-getwebproxy', fix.service, fix.web), fix.secure && macProxyIs('-getsecurewebproxy', fix.service, fix.secure), fix.socks && macProxyIs('-getsocksfirewallproxy', fix.service, fix.socks), fix.pac && macPacIs(fix.service, fix.pac)].filter(Boolean);
      const parts = [fix.web && `networksetup -setwebproxystate ${s} off`, fix.secure && `networksetup -setsecurewebproxystate ${s} off`, fix.socks && `networksetup -setsocksfirewallproxystate ${s} off`, fix.pac && `networksetup -setautoproxystate ${s} off`].filter(Boolean);
      return { step: def(id, name, sh(`{ ${still.join(' && ')}; } || { echo 'CHANGED_SINCE_SCAN: the proxy'; exit 3; }; ${parts.join(' && ')} && echo PROXY_OFF`), true, 'The proxy is switched off. The Undo Center can switch it back on.', problem), record };
    }
    case 'mac-dns':
      return { step: def(id, name, sh(`[ ${macDnsNow(fix.service)} = ${shq(fix.servers.map((x) => `${x} `).join(''))} ] || { echo 'CHANGED_SINCE_SCAN: DNS servers'; exit 3; }; networksetup -setdnsservers ${shq(fix.service)} empty || exit 1; dscacheutil -flushcache 2>/dev/null; killall -HUP mDNSResponder 2>/dev/null; echo DNS_AUTOMATIC`), true, 'DNS is back to automatic. The Undo Center can put the old servers back.', problem), record };
    case 'gsettings':
      return { step: def(id, name, sh(`[ "$(gsettings get ${shq(fix.schema)} ${shq(fix.key)})" = ${shq(`'${fix.from}'`)} ] || { echo 'CHANGED_SINCE_SCAN: the proxy'; exit 3; }; gsettings set ${shq(fix.schema)} ${shq(fix.key)} ${shq(fix.to)} && echo PROXY_OFF`), false, 'The proxy is switched off. The Undo Center can switch it back on.', problem), record };
    case 'kde-proxy':
      return { step: def(id, name, sh(`${kdeTypeIs(fix.tool, fix.from)} || { echo 'CHANGED_SINCE_SCAN: the proxy'; exit 3; }; ${shq(fix.tool)} --file kioslaverc --group 'Proxy Settings' --key ProxyType ${shq(fix.to)} && echo PROXY_OFF`), false, 'The proxy is switched off. Programs started from now on use no proxy. The Undo Center can switch it back on.', problem), record };
    case 'nm-dns': {
      const still = [fix.v4 && nmDnsIs(fix.uuid, 'ipv4', fix.v4.dns), fix.v6 && nmDnsIs(fix.uuid, 'ipv6', fix.v6.dns)].filter(Boolean).join(' && ');
      const mods = [fix.v4 && `ipv4.dns '' ipv4.ignore-auto-dns no`, fix.v6 && `ipv6.dns '' ipv6.ignore-auto-dns no`].filter(Boolean).join(' ');
      return { step: def(id, name, sh(`{ ${still}; } || { echo 'CHANGED_SINCE_SCAN: DNS servers'; exit 3; }; nmcli connection modify ${shq(fix.uuid)} ${mods} && { nmcli device reapply ${shq(fix.device)} 2>/dev/null || nmcli connection up ${shq(fix.uuid)}; } && echo DNS_AUTOMATIC`), true, 'DNS is back to automatic. The Undo Center can put the old servers back.', problem), record };
    }
    case 'desktop-file':
      record.backup = path.join(backupDir, `launcher-${record.id}.desktop`);
      return { step: desktopFileStep(fix, record.backup, 'apply', id, name), record };
    case 'set-aside':
      record.backup = `${fix.file}.mendkit-aside-${record.id}`;
      return { step: setAsideStep(fix.file, record.backup, 'apply', id, name), record };
  }
}

/** The step that puts one fix back, from its Undo Center record. */
export function undoStep(r: UndoRecord): CommandDef | ActionStep {
  const fix = r.fix;
  const id = `hijack-undo-${r.id}`;
  const name = `Put back: ${r.title}`;
  const ok = 'Put back as it was before MendKit changed it.';
  const problem = 'MendKit could not put this back. The log has the reason.';
  switch (fix.kind) {
    case 'hosts':
      return hostsSteps(r.platform, fix.file, r.backup!, r.wrote!, 'undo', id, name, true);
    case 'reg':
      return def(id, name, ps(regScript(fix.ops, 'undo')), !fix.ops.every((o) => o.key.startsWith('HKCU:')), ok, problem);
    case 'win-dns':
      // Still automatic (no servers typed in for IPv4 or IPv6), as MendKit left it.
      return def(id, name, ps(`$a = ${psq(fix.alias)}; $g = (Get-NetAdapter -Name $a -ErrorAction Stop).InterfaceGuid; $now = foreach ($t in 'Tcpip', 'Tcpip6') { (Get-ItemProperty -LiteralPath "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\$t\\Parameters\\Interfaces\\$g" -Name NameServer -ErrorAction SilentlyContinue).NameServer }; if ("$now".Trim()) { 'NOT_AS_MENDKIT_LEFT_IT: DNS servers'; exit 3 }; Set-DnsClientServerAddress -InterfaceAlias $a -ServerAddresses @(${fix.servers.map(psq).join(', ')}) -ErrorAction Stop; Clear-DnsClientCache; 'DNS_SET'`), true, ok, problem);
    case 'defender':
      return def(id, name, ps(`Add-MpPreference -Exclusion${fix.type} ${psq(fix.value)} -ErrorAction Stop; 'EXCLUSION_ADDED'`), true, ok, problem);
    case 'shortcut':
      return def(id, name, ps(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut(${psq(fix.file)}); if ($s.Arguments -cne ${psq(fix.to)}) { 'NOT_AS_MENDKIT_LEFT_IT: the shortcut'; exit 3 }; Copy-Item -LiteralPath ${psq(r.backup!)} -Destination ${psq(fix.file)} -Force -ErrorAction Stop; 'SHORTCUT_RESTORED'`), /\\(Public|ProgramData|All Users)\\/i.test(fix.file), ok, problem);
    case 'mac-proxy': {
      const s = shq(fix.service);
      const off = [fix.web && macProxyIs('-getwebproxy', fix.service, 'off'), fix.secure && macProxyIs('-getsecurewebproxy', fix.service, 'off'), fix.socks && macProxyIs('-getsocksfirewallproxy', fix.service, 'off'), fix.pac && macPacIs(fix.service, 'off')].filter(Boolean);
      const parts = [fix.web && `networksetup -setwebproxy ${s} ${shq(fix.web.host)} ${shq(fix.web.port)}`, fix.secure && `networksetup -setsecurewebproxy ${s} ${shq(fix.secure.host)} ${shq(fix.secure.port)}`, fix.socks && `networksetup -setsocksfirewallproxy ${s} ${shq(fix.socks.host)} ${shq(fix.socks.port)}`, fix.pac && `networksetup -setautoproxyurl ${s} ${shq(fix.pac)}`].filter(Boolean);
      return def(id, name, sh(`{ ${off.join(' && ')}; } || { echo 'NOT_AS_MENDKIT_LEFT_IT: the proxy'; exit 3; }; ${parts.join(' && ')} && echo PROXY_ON`), true, ok, problem);
    }
    case 'mac-dns':
      return def(id, name, sh(`[ ${macDnsNow(fix.service)} = '' ] || { echo 'NOT_AS_MENDKIT_LEFT_IT: DNS servers'; exit 3; }; networksetup -setdnsservers ${shq(fix.service)} ${fix.servers.map(shq).join(' ')} && echo DNS_SET`), true, ok, problem);
    case 'gsettings':
      return def(id, name, sh(`[ "$(gsettings get ${shq(fix.schema)} ${shq(fix.key)})" = ${shq(`'${fix.to}'`)} ] || { echo 'NOT_AS_MENDKIT_LEFT_IT: the proxy'; exit 3; }; gsettings set ${shq(fix.schema)} ${shq(fix.key)} ${shq(fix.from)} && echo PROXY_ON`), false, ok, problem);
    case 'kde-proxy':
      return def(id, name, sh(`${kdeTypeIs(fix.tool, fix.to)} || { echo 'NOT_AS_MENDKIT_LEFT_IT: the proxy'; exit 3; }; ${shq(fix.tool)} --file kioslaverc --group 'Proxy Settings' --key ProxyType ${shq(fix.from)} && echo PROXY_ON`), false, ok, problem);
    case 'nm-dns': {
      const cleared = [fix.v4 && nmDnsIs(fix.uuid, 'ipv4', ''), fix.v6 && nmDnsIs(fix.uuid, 'ipv6', '')].filter(Boolean).join(' && ');
      const mods = [fix.v4 && `ipv4.dns ${shq(fix.v4.dns)} ipv4.ignore-auto-dns ${shq(fix.v4.ignore)}`, fix.v6 && `ipv6.dns ${shq(fix.v6.dns)} ipv6.ignore-auto-dns ${shq(fix.v6.ignore)}`].filter(Boolean).join(' ');
      return def(id, name, sh(`{ ${cleared}; } || { echo 'NOT_AS_MENDKIT_LEFT_IT: DNS servers'; exit 3; }; nmcli connection modify ${shq(fix.uuid)} ${mods} && { nmcli device reapply ${shq(fix.device)} 2>/dev/null || nmcli connection up ${shq(fix.uuid)}; } && echo DNS_SET`), true, ok, problem);
    }
    case 'desktop-file':
      return desktopFileStep(fix, r.backup!, 'undo', id, name);
    case 'set-aside':
      return setAsideStep(fix.file, r.backup!, 'undo', id, name);
  }
}

// ---------------------------------------------------------------------------------------------------------
// The Undo Center journal
// ---------------------------------------------------------------------------------------------------------

/**
 * The registry values a fix can change, and nothing else. The journal lives in the user's own folder, where
 * any program running as the user can write; an undo runs with administrator rights, so a record naming
 * anything else is never acted on.
 */
const REG_ALLOWED: [RegExp, RegExp][] = [
  [/^HK(CU|LM):\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings$/i, /^(ProxyEnable|AutoConfigURL)$/],
  [/^HK(CU|LM):\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Connections$/i, /^(DefaultConnectionSettings|WinHttpSettings)$/],
  [/^HKLM:\\SOFTWARE\\(WOW6432Node\\)?Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\[^\\]+$/i, /^Debugger$/],
  [/^HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\SilentProcessExit\\[^\\]+$/i, /^MonitorProcess$/],
  [/^HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon$/i, /^(Shell|Userinit)$/],
  [/^HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon$/i, /^Shell$/],
  [/^HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters$/i, /^DataBasePath$/],
];
const REG_TYPES = ['String', 'ExpandString', 'DWord', 'QWord', 'Binary', 'MultiString'];

export interface JournalContext {
  platform: string;
  /** MendKit's own folder for copies (hijack-backups). */
  backupDir: string;
  /** The user's home folder (launchers and SSH keys live under it). */
  home: string;
  /** The hosts file of this system. */
  hostsFile: string;
}

/** True when a journal record is one MendKit's own fixes could have written, on this computer. */
export function validUndoRecord(r: unknown, ctx: JournalContext): r is UndoRecord {
  const x = r as UndoRecord;
  if (!x || typeof x !== 'object' || typeof x.id !== 'string' || !/^[\w.-]+$/.test(x.id) || typeof x.title !== 'string' || typeof x.when !== 'string' || x.platform !== ctx.platform || !x.fix || typeof x.fix !== 'object') return false;
  const str = (v: unknown, max = 2000): v is string => typeof v === 'string' && v.length <= max && !/[\0\r\n]/.test(v);
  const pathApi = ctx.platform === 'win32' ? path.win32 : path.posix;
  const inside = (file: unknown, dir: string): boolean => str(file) && pathApi.isAbsolute(file) && pathApi.dirname(pathApi.normalize(file)).toLowerCase() === pathApi.normalize(dir).toLowerCase();
  const under = (file: unknown, dir: string): boolean => str(file) && pathApi.isAbsolute(file) && !pathApi.relative(dir, pathApi.normalize(file)).startsWith('..') && !pathApi.isAbsolute(pathApi.relative(dir, pathApi.normalize(file)));
  const f = x.fix;
  switch (f.kind) {
    case 'hosts':
      return str(f.file) && pathApi.normalize(f.file).toLowerCase() === pathApi.normalize(ctx.hostsFile).toLowerCase() && inside(x.backup, ctx.backupDir) && inside(x.wrote, ctx.backupDir);
    case 'reg':
      return Array.isArray(f.ops) && f.ops.length > 0 && f.ops.every((o) => o && str(o.key) && str(o.name) && REG_TYPES.includes(o.t) && (o.tt === undefined || REG_TYPES.includes(o.tt)) && REG_ALLOWED.some(([k, n]) => k.test(o.key) && n.test(o.name)) && [o.from, o.to].every((v) => v === null || typeof v === 'number' || str(v, 100000)));
    case 'win-dns':
      return str(f.alias, 256) && Array.isArray(f.servers) && f.servers.every((v) => isIPv4(v) || isIPv6(v));
    case 'defender':
      return ['Path', 'Process', 'Extension', 'IpAddress'].includes(f.type) && str(f.value);
    case 'shortcut':
      return str(f.file) && /\.lnk$/i.test(f.file) && str(f.from) && str(f.to) && inside(x.backup, ctx.backupDir);
    case 'mac-proxy': {
      const hp = (v: unknown) => v === undefined || (!!v && str((v as any).host, 256) && /^\d{0,5}$/.test(String((v as any).port)));
      return str(f.service, 256) && hp(f.web) && hp(f.secure) && hp(f.socks) && (f.pac === undefined || str(f.pac));
    }
    case 'mac-dns':
      return str(f.service, 256) && Array.isArray(f.servers) && f.servers.every((v) => isIPv4(v) || isIPv6(v));
    case 'gsettings':
      return f.schema === 'org.gnome.system.proxy' && f.key === 'mode' && ['none', 'manual', 'auto'].includes(f.from) && ['none', 'manual', 'auto'].includes(f.to);
    case 'kde-proxy':
      return /^\/[\w./-]*\/kwriteconfig[56]$/.test(f.tool) && /^[0-4]$/.test(f.from) && /^[0-4]$/.test(f.to);
    case 'nm-dns': {
      const fam = (v: unknown) => v === undefined || (!!v && str((v as any).dns, 1000) && String((v as any).dns).split(',').filter(Boolean).every((a) => isIPv4(a) || isIPv6(a)) && /^(yes|no)$/.test((v as any).ignore));
      return str(f.uuid, 64) && str(f.name, 256) && str(f.device, 64) && fam(f.v4) && fam(f.v6);
    }
    case 'desktop-file':
      return str(f.file) && /\.desktop$/.test(f.file) && (under(f.file, pathApi.join(ctx.home, '.local', 'share', 'applications')) || under(f.file, pathApi.join(ctx.home, 'Desktop'))) && str(f.from) && str(f.to) && inside(x.backup, ctx.backupDir);
    case 'set-aside':
      return str(f.file) && under(f.file, ctx.home) && /^authorized_keys2?$/.test(pathApi.basename(f.file)) && x.backup === `${f.file}.mendkit-aside-${x.id}`;
    default:
      return false;
  }
}

/**
 * Reads the journal. A file that cannot be read as a list is kept beside it under another name (never
 * overwritten by the next fix), and records that fail validUndoRecord are left out.
 */
export function readUndoJournal(file: string, ctx: JournalContext): UndoRecord[] {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  try {
    const j = JSON.parse(text);
    if (!Array.isArray(j)) throw new Error('not a list');
    return j.filter((r) => validUndoRecord(r, ctx));
  } catch {
    try {
      fs.renameSync(file, `${file}.unreadable-${stamp()}`);
    } catch {
      /* left where it is; the next write replaces it */
    }
    return [];
  }
}

/** Writes the journal so a crash half-way never leaves a cut-off file: a new file, then renamed over the old. */
export function writeUndoJournal(file: string, records: UndoRecord[]): void {
  const tmp = `${file}.writing`;
  fs.writeFileSync(tmp, JSON.stringify(records, null, 2));
  fs.renameSync(tmp, file);
}

/** What an undo writes back, in plain words, from the record itself (not its title), for the question before it. */
export function undoDetails(r: UndoRecord): string[] {
  const f = r.fix;
  const cut = (v: unknown) => (String(v).length > 160 ? `${String(v).slice(0, 160)}...` : String(v));
  switch (f.kind) {
    case 'hosts':
      return [`Puts back the hosts file (${f.file}) as it was, from MendKit's copy.`];
    case 'reg':
      return f.ops.map((o) => (o.from === null ? `Removes ${o.key}\\${o.name}.` : `Writes ${o.key}\\${o.name} = ${o.t === 'Binary' ? '(the old connection settings)' : cut(o.from)}.`));
    case 'win-dns':
    case 'mac-dns':
      return [`Sets the DNS servers back to ${f.servers.join(', ')}.`];
    case 'defender':
      return [`Adds the Microsoft Defender exclusion back: ${f.value}.`];
    case 'shortcut':
    case 'desktop-file':
      return [`Puts back ${f.file} as it was, with: ${cut(f.from)}.`];
    case 'mac-proxy':
      return [`Switches the proxy on ${f.service} back on: ${[f.web && `${f.web.host}:${f.web.port}`, f.secure && `${f.secure.host}:${f.secure.port}`, f.socks && `SOCKS ${f.socks.host}:${f.socks.port}`, f.pac].filter(Boolean).join(', ')}.`];
    case 'gsettings':
    case 'kde-proxy':
      return ['Switches the desktop proxy setting back on.'];
    case 'nm-dns':
      return [`Sets the DNS servers of ${f.name} back to ${[f.v4?.dns, f.v6?.dns].filter(Boolean).join(', ')}.`];
    case 'set-aside':
      return [`Moves the SSH key file back to ${f.file}.`];
  }
}
