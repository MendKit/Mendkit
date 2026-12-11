import * as dgram from 'dgram';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { thisComputer } from './appsettings';
import { CommandDef, Platform } from './types';

/**
 * Network tools: devices on the local network, Wi-Fi channel congestion, DNS speed, the router's admin page and a
 * port check. Everything here only reads, and every address it contacts is checked against the computer's own
 * local subnet first: MendKit never probes anything outside the network it is plugged into. The one change it
 * can make, setting DNS servers, is built here as a command with a warning and an undo record, and runs only
 * through the main process's confirmation (see docs/SAFETY.md).
 *
 * The pure parts (subnet arithmetic, parsers, scoring, advice) are exported for the tests; the parts that talk
 * to the network take their sockets and timers as arguments where that matters.
 */

// ---------------------------------------------------------------------------------------------------------
// Addresses and the local subnet
// ---------------------------------------------------------------------------------------------------------

export const ipToInt = (ip: string): number | null => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
};
export const intToIp = (n: number): string => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
export const maskToCidr = (mask: string): number => {
  const n = ipToInt(mask);
  if (n === null) return 32;
  let c = 0;
  for (let b = 31; b >= 0 && (n >>> b) & 1; b--) c++;
  return c;
};
const cidrMask = (cidr: number): number => (cidr === 0 ? 0 : (0xffffffff << (32 - cidr)) >>> 0);

/**
 * Private (RFC 1918) and link-local addresses. A computer whose own address is public sits on its internet
 * provider's network, where the "local subnet" holds other customers: MendKit never sweeps that.
 */
export function isPrivateV4(ip: string): boolean {
  const n = ipToInt(ip);
  if (n === null) return false;
  const inNet = (base: string, cidr: number) => ((n & cidrMask(cidr)) >>> 0) === ipToInt(base);
  return inNet('10.0.0.0', 8) || inNet('172.16.0.0', 12) || inNet('192.168.0.0', 16) || inNet('169.254.0.0', 16);
}

export interface LocalNet {
  iface: string;
  address: string;
  cidr: number;
  network: string;
  broadcast: string;
  mac: string;
  /** Private or link-local: only these are ever swept or probed. */
  private: boolean;
  /**
   * A VPN or tunnel (WireGuard, OpenVPN, a work VPN): its private addresses belong to the VPN's own network (an
   * employer's, or a VPN service's other customers), not to this place, so it is never swept or probed.
   */
  vpn?: boolean;
}

/**
 * Looks like a VPN or tunnel: a tunnel's name (tun, tap, wg, utun, ppp, ipsec, zt, and the VPN programs' adapter
 * names on Windows), or no hardware address (tunnels have none). Not perfect: a VPN adapter renamed to "Ethernet 3"
 * with a hardware address is not recognised (docs/SAFETY.md).
 */
export function vpnLike(name: string, mac: string): boolean {
  if (/^(tun|tap|wg|utun|ppp|ipsec|gpd|zt|tailscale|nordlynx|cscotun|vpn)\d*/i.test(name)) return true;
  if (/vpn|wireguard|wintun|openvpn|tap-windows|nordlynx|tailscale|zerotier|anyconnect|globalprotect|pangp|fortinet|fortissl|forticlient|pulse secure|juniper|mullvad|proton|surfshark|expressvpn|hamachi|cloudflare warp|\bwarp\b/i.test(name)) return true;
  return /^(00[:-]){5}00$/.test(mac.trim());
}

/** The computer's own IPv4 networks, from os.networkInterfaces() (or a stand-in in the tests). */
export function localNets(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): LocalNet[] {
  const out: LocalNet[] = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' && (a.family as unknown) !== 4) continue;
      if (a.internal) continue;
      const n = ipToInt(a.address);
      if (n === null) continue;
      const cidr = typeof a.cidr === 'string' ? Number(a.cidr.split('/')[1]) : maskToCidr(a.netmask);
      if (!Number.isInteger(cidr) || cidr < 8 || cidr > 32) continue;
      const mask = cidrMask(cidr);
      const network = (n & mask) >>> 0;
      const broadcast = (network | (~mask >>> 0)) >>> 0;
      out.push({ iface: name, address: a.address, cidr, network: intToIp(network), broadcast: intToIp(broadcast), mac: String(a.mac ?? ''), private: isPrivateV4(a.address), vpn: vpnLike(name, String(a.mac ?? '')) });
    }
  }
  return out;
}

/** True when ip is inside one of the computer's own private networks (and is not that network's broadcast). */
export function inLocalSubnet(ip: string, nets: LocalNet[]): boolean {
  const n = ipToInt(ip);
  if (n === null) return false;
  return nets.some((l) => {
    if (!l.private || l.vpn) return false;
    const mask = cidrMask(l.cidr);
    return ((n & mask) >>> 0) === ipToInt(l.network) && ip !== l.broadcast && ip !== l.network;
  });
}

/** The most addresses one sweep tries on one network: a /22. Larger networks are swept around this computer. */
export const SWEEP_MAX_HOSTS = 1022;

export interface SweepPlan {
  targets: string[];
  /** One line per network: what is swept, or why not. */
  notes: string[];
}

/**
 * Which addresses a sweep may try. Only the computer's own private networks; on a network larger than a /22, only
 * the /24 around this computer. Never this computer, the network address or the broadcast address.
 */
export function sweepPlan(nets: LocalNet[]): SweepPlan {
  const targets = new Set<string>();
  const notes: string[] = [];
  for (const l of nets) {
    if (!l.private) {
      notes.push(`${l.iface} (${l.address}) is on a public network, so it is not swept: the addresses around it belong to other people.`);
      continue;
    }
    if (l.vpn) {
      notes.push(`${l.iface} (${l.address}) looks like a VPN connection, so it is not swept: the addresses behind it belong to the VPN's network, not to this place.`);
      continue;
    }
    if (l.cidr >= 31) {
      notes.push(`${l.iface} (${l.address}/${l.cidr}) is a direct link with no other devices to find.`);
      continue;
    }
    const own = ipToInt(l.address)!;
    let start = ipToInt(l.network)!;
    let end = ipToInt(l.broadcast)!;
    if (end - start - 1 > SWEEP_MAX_HOSTS) {
      start = (own & cidrMask(24)) >>> 0;
      end = (start | 255) >>> 0;
      notes.push(`${l.iface} is on a large network (/${l.cidr}); only the 254 addresses around this computer (${intToIp(start)}/24) are swept.`);
    } else notes.push(`${l.iface}: ${l.network}/${l.cidr}, ${end - start - 1} addresses.`);
    for (let n = start + 1; n < end; n++) {
      const ip = intToIp(n >>> 0);
      if (n === own || !inLocalSubnet(ip, [l])) continue;
      targets.add(ip);
    }
  }
  return { targets: [...targets], notes };
}

// ---------------------------------------------------------------------------------------------------------
// The ARP table
// ---------------------------------------------------------------------------------------------------------

/** "a0:4:60:12:34:56" or "A0-04-60-12-34-56" as "A0:04:60:12:34:56"; null when it is not a MAC address. */
export function normMac(mac: string): string | null {
  const parts = mac.trim().split(/[:-]/);
  if (parts.length !== 6 || parts.some((p) => !/^[0-9a-f]{1,2}$/i.test(p))) return null;
  return parts.map((p) => p.padStart(2, '0').toUpperCase()).join(':');
}

/**
 * Reads the address table from `arp -a` (Windows), `arp -an` (macOS), `ip neigh` or /proc/net/arp (Linux).
 * Entries with no hardware address (incomplete), broadcast and multicast are left out.
 */
export function parseArp(text: string): { ip: string; mac: string }[] {
  const out = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (/incomplete|FAILED|INCOMPLETE/.test(line)) continue;
    const ip = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(line)?.[1];
    const raw = /\b([0-9a-f]{1,2}(?:[:-][0-9a-f]{1,2}){5})\b/i.exec(line)?.[1];
    if (!ip || !raw || ipToInt(ip) === null) continue;
    const mac = normMac(raw);
    if (!mac || mac === '00:00:00:00:00:00' || mac === 'FF:FF:FF:FF:FF:FF') continue;
    // Multicast hardware addresses (first byte odd) are never a device.
    if (parseInt(mac.slice(0, 2), 16) & 1) continue;
    out.set(ip, mac);
  }
  return [...out].map(([ip, mac]) => ({ ip, mac }));
}

/** The command that prints the address table on each system. */
export function arpCommand(p: Platform): string[] {
  return p === 'win32' ? ['arp.exe', '-a'] : p === 'darwin' ? ['/usr/sbin/arp', '-an'] : ['ip', 'neigh'];
}

/** One ping, as each system's ping takes it. A reply is told apart by "TTL=" in the output, not by the exit code:
 * Windows' ping exits 0 when the router answers "Destination host unreachable". */
export function pingCommand(p: Platform, ip: string): string[] {
  if (ipToInt(ip) === null) throw new Error('Not an IPv4 address');
  return p === 'win32' ? ['ping.exe', '-n', '1', '-w', '700', ip] : p === 'darwin' ? ['/sbin/ping', '-c', '1', '-t', '1', ip] : ['ping', '-c', '1', '-W', '1', ip];
}
export const pingReplied = (out: string): boolean => /ttl[=:]\s*\d+/i.test(out);

// ---------------------------------------------------------------------------------------------------------
// Makers from the MAC address prefix (definitions/oui.json)
// ---------------------------------------------------------------------------------------------------------

export type DeviceKind = 'router' | 'printer' | 'storage' | 'camera' | 'tv' | 'speaker' | 'phone' | 'computer' | 'game' | 'smart-home' | 'unknown';

export interface OuiMaker {
  name: string;
  /** What this maker's devices on a home network usually are. */
  kind: DeviceKind;
  /** A pattern for the organisation name in the IEEE registry (not re-checked by a script yet; see the note in oui.json). */
  ieee?: string;
  prefixes: string[];
}
export interface OuiData {
  note: string;
  source: string;
  makers: OuiMaker[];
}

export function loadOui(definitionsDir: string): OuiData {
  const d = JSON.parse(fs.readFileSync(path.join(definitionsDir, 'oui.json'), 'utf8')) as OuiData;
  const seen = new Map<string, string>();
  for (const m of d.makers) {
    if (!m.name || !Array.isArray(m.prefixes)) throw new Error(`Bad OUI entry ${JSON.stringify(m).slice(0, 60)}`);
    for (const p of m.prefixes) {
      if (!/^[0-9A-F]{2}:[0-9A-F]{2}:[0-9A-F]{2}$/.test(p)) throw new Error(`OUI prefix "${p}" for ${m.name} must look like AA:BB:CC`);
      if (seen.has(p)) throw new Error(`OUI prefix ${p} is listed for both ${seen.get(p)} and ${m.name}`);
      seen.set(p, m.name);
    }
  }
  return d;
}

export interface OuiAnswer {
  maker: string | null;
  kind: DeviceKind;
  /** The address is one the device made up (phones and tablets hide their maker this way). */
  randomized: boolean;
}

/** The maker for a MAC address, from its first three bytes. */
export function lookupOui(mac: string, data: OuiData): OuiAnswer {
  const m = normMac(mac);
  if (!m) return { maker: null, kind: 'unknown', randomized: false };
  // The "locally administered" bit: set in addresses the device chose itself (private Wi-Fi addresses).
  if (parseInt(m.slice(0, 2), 16) & 2) return { maker: null, kind: 'phone', randomized: true };
  const prefix = m.slice(0, 8);
  const hit = data.makers.find((x) => x.prefixes.includes(prefix));
  return hit ? { maker: hit.name, kind: hit.kind, randomized: false } : { maker: null, kind: 'unknown', randomized: false };
}

// ---------------------------------------------------------------------------------------------------------
// mDNS (Bonjour, Avahi) and SSDP (UPnP) names
// ---------------------------------------------------------------------------------------------------------

/** The service types asked about: printers, storage, TVs and speakers, cameras, phones and computers. */
export const MDNS_SERVICES = ['_ipp._tcp', '_ipps._tcp', '_printer._tcp', '_pdl-datastream._tcp', '_scanner._tcp', '_uscan._tcp', '_smb._tcp', '_afpovertcp._tcp', '_nfs._tcp', '_airplay._tcp', '_raop._tcp', '_googlecast._tcp', '_spotify-connect._tcp', '_sonos._tcp', '_rtsp._tcp', '_hap._tcp', '_homekit._tcp', '_matter._tcp', '_companion-link._tcp', '_device-info._tcp', '_workstation._tcp', '_ssh._tcp', '_http._tcp', '_amzn-wplay._tcp', '_androidtvremote2._tcp', '_hue._tcp'];

/** A DNS query packet asking for PTR records of each name (mDNS, so ID 0, no recursion). */
export function mdnsQuery(names: string[]): Buffer {
  const parts: Buffer[] = [];
  const head = Buffer.alloc(12);
  head.writeUInt16BE(names.length, 4);
  parts.push(head);
  for (const n of names) {
    for (const label of n.split('.').filter(Boolean)) {
      const b = Buffer.from(label, 'utf8');
      parts.push(Buffer.from([b.length]), b);
    }
    // End of name, type PTR (12), class IN (1).
    parts.push(Buffer.from([0, 0, 12, 0, 1]));
  }
  return Buffer.concat(parts);
}

export interface DnsRecord {
  name: string;
  type: number;
  data: string | string[] | { target: string; port: number };
}

function readName(buf: Buffer, start: number): { name: string; next: number } {
  const labels: string[] = [];
  let at = start;
  let next = -1;
  for (let jumps = 0; jumps < 40 && at < buf.length; jumps++) {
    const len = buf[at];
    if (len === 0) {
      at++;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (at + 1 >= buf.length) break;
      if (next < 0) next = at + 2;
      at = ((len & 0x3f) << 8) | buf[at + 1];
      continue;
    }
    labels.push(buf.toString('utf8', at + 1, Math.min(buf.length, at + 1 + len)));
    at += 1 + len;
  }
  return { name: labels.join('.'), next: next >= 0 ? next : at };
}

/** The answer, authority and additional records of a DNS packet: A, PTR, TXT and SRV are read; others skipped. */
export function parseDnsPacket(buf: Buffer): DnsRecord[] {
  if (buf.length < 12) return [];
  const qd = buf.readUInt16BE(4);
  const rr = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  let at = 12;
  try {
    for (let i = 0; i < qd; i++) at = readName(buf, at).next + 4;
    const out: DnsRecord[] = [];
    for (let i = 0; i < rr && at + 10 <= buf.length; i++) {
      const { name, next } = readName(buf, at);
      at = next;
      const type = buf.readUInt16BE(at);
      const len = buf.readUInt16BE(at + 8);
      const rd = at + 10;
      at = rd + len;
      if (at > buf.length) break;
      if (type === 1 && len === 4) out.push({ name, type, data: [buf[rd], buf[rd + 1], buf[rd + 2], buf[rd + 3]].join('.') });
      else if (type === 12) out.push({ name, type, data: readName(buf, rd).name });
      else if (type === 33 && len >= 7) out.push({ name, type, data: { port: buf.readUInt16BE(rd + 4), target: readName(buf, rd + 6).name } });
      else if (type === 16) {
        const txt: string[] = [];
        for (let p = rd; p < rd + len; ) {
          const l = buf[p];
          txt.push(buf.toString('utf8', p + 1, p + 1 + l));
          p += 1 + l;
        }
        out.push({ name, type, data: txt });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export interface NameInfo {
  names: string[];
  services: string[];
  model: string;
}

/** Turns the mDNS records heard into what each address is called and offers. */
export function mdnsByAddress(records: DnsRecord[], from: Map<string, string>): Map<string, NameInfo> {
  const hostIp = new Map<string, string>();
  for (const r of records) if (r.type === 1) hostIp.set(r.name.toLowerCase(), String(r.data));
  const srv = new Map<string, { target: string; port: number }>();
  for (const r of records) if (r.type === 33) srv.set(r.name.toLowerCase(), r.data as { target: string; port: number });
  const out = new Map<string, NameInfo>();
  const at = (ip: string) => {
    let x = out.get(ip);
    if (!x) out.set(ip, (x = { names: [], services: [], model: '' }));
    return x;
  };
  const add = (list: string[], v: string) => v && !list.includes(v) && list.push(v);
  for (const r of records) {
    if (r.type !== 12) continue;
    const instance = String(r.data);
    const service = r.name.toLowerCase().replace(/\.local$/, '');
    if (!service.startsWith('_')) continue;
    const s = srv.get(instance.toLowerCase());
    const ip = (s && hostIp.get(s.target.toLowerCase())) || from.get(instance.toLowerCase());
    if (!ip) continue;
    const x = at(ip);
    add(x.services, service);
    const label = instance.slice(0, instance.toLowerCase().indexOf(`.${service}`) >= 0 ? instance.toLowerCase().indexOf(`.${service}`) : undefined).replace(/\\032/g, ' ');
    add(x.names, label);
  }
  for (const r of records) {
    if (r.type === 1) {
      const x = at(String(r.data));
      add(x.names, r.name.replace(/\.local$/i, ''));
    }
    if (r.type === 16) {
      const s = srv.get(r.name.toLowerCase());
      const ip = (s && hostIp.get(s.target.toLowerCase())) || from.get(r.name.toLowerCase());
      if (!ip) continue;
      const kv = Object.fromEntries((r.data as string[]).map((t) => [t.split('=')[0].toLowerCase(), t.slice(t.indexOf('=') + 1)]));
      const model = kv.ty || kv.md || kv.model || kv.usb_mdl || kv.am || '';
      if (model && !at(ip).model) at(ip).model = model;
      if (kv.fn) add(at(ip).names, kv.fn);
    }
  }
  return out;
}

/** Listens for mDNS answers for `ms` milliseconds after asking. Only answers from the local subnet are kept. */
export function mdnsBrowse(nets: LocalNet[], ms = 2500): Promise<Map<string, NameInfo>> {
  return new Promise((resolve) => {
    const records: DnsRecord[] = [];
    const from = new Map<string, string>();
    let sock: dgram.Socket;
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      return resolve(new Map());
    }
    const done = () => {
      try {
        sock.close();
      } catch {
        /* closed */
      }
      resolve(mdnsByAddress(records, from));
    };
    sock.on('error', done);
    sock.on('message', (msg, rinfo) => {
      if (!inLocalSubnet(rinfo.address, nets)) return;
      for (const r of parseDnsPacket(msg)) {
        records.push(r);
        if (r.type === 12) from.set(String(r.data).toLowerCase(), rinfo.address);
        if (r.type === 33 || r.type === 16) from.set(r.name.toLowerCase(), rinfo.address);
      }
    });
    sock.bind(0, () => {
      // From an ordinary port, answers come straight back to it (RFC 6762, section 6.7), so MendKit does not need
      // the mDNS port that the system's own Bonjour or Avahi already holds.
      const q = mdnsQuery(['_services._dns-sd._udp.local', ...MDNS_SERVICES.map((s) => `${s}.local`)]);
      sock.send(q, 5353, '224.0.0.251', () => undefined);
      setTimeout(() => sock.send(q, 5353, '224.0.0.251', () => undefined), 700);
      setTimeout(done, ms);
    });
  });
}

export interface SsdpReply {
  ip: string;
  server: string;
  st: string;
  location: string;
}

export const SSDP_SEARCH = ['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 2', 'ST: ssdp:all', '', ''].join('\r\n');

/** One SSDP answer's headers. */
export function parseSsdp(text: string, ip: string): SsdpReply | null {
  if (!/^HTTP\/1\.1 200|^NOTIFY/i.test(text)) return null;
  const h = (k: string) => new RegExp(`^${k}:\\s*(.*)$`, 'im').exec(text)?.[1]?.trim() ?? '';
  return { ip, server: h('SERVER'), st: h('ST') || h('NT'), location: h('LOCATION') };
}

/** Asks UPnP devices to answer, for `ms` milliseconds. Answers from outside the local subnet are dropped. */
export function ssdpSearch(nets: LocalNet[], ms = 2500): Promise<SsdpReply[]> {
  return new Promise((resolve) => {
    const out: SsdpReply[] = [];
    let sock: dgram.Socket;
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    } catch {
      return resolve([]);
    }
    const done = () => {
      try {
        sock.close();
      } catch {
        /* closed */
      }
      resolve(out);
    };
    sock.on('error', done);
    sock.on('message', (msg, rinfo) => {
      if (!inLocalSubnet(rinfo.address, nets)) return;
      const r = parseSsdp(msg.toString('utf8'), rinfo.address);
      if (r) out.push(r);
    });
    sock.bind(0, () => {
      sock.send(SSDP_SEARCH, 1900, '239.255.255.250', () => undefined);
      setTimeout(() => sock.send(SSDP_SEARCH, 1900, '239.255.255.250', () => undefined), 800);
      setTimeout(done, ms);
    });
  });
}

/** The friendly name, maker and model from a UPnP device description (XML). */
export function parseUpnpDescription(xml: string): { name: string; maker: string; model: string; type: string } {
  const tag = (t: string) => new RegExp(`<${t}>\\s*([^<]{1,200}?)\\s*</${t}>`, 'i').exec(xml)?.[1]?.replace(/&amp;/g, '&') ?? '';
  return { name: tag('friendlyName'), maker: tag('manufacturer'), model: [tag('modelName'), tag('modelNumber')].filter(Boolean).join(' '), type: tag('deviceType') };
}

// ---------------------------------------------------------------------------------------------------------
// What each device probably is
// ---------------------------------------------------------------------------------------------------------

/** Ports MendKit knocks on (TCP connect, nothing sent) on devices already found, to tell printers from cameras. */
export const HINT_PORTS = [9100, 631, 515, 554, 445, 548, 5000, 8009, 62078, 22, 80, 443, 3389];

export interface Device {
  ip: string;
  mac: string;
  maker: string | null;
  randomized: boolean;
  names: string[];
  model: string;
  services: string[];
  upnp: string[];
  ports: number[];
  kind: DeviceKind;
  /** Plain words: "Printer (HP)", "Router", "This computer". */
  label: string;
  isGateway: boolean;
  isSelf: boolean;
  /** How it was found: ping, address table, mDNS, UPnP. */
  via: string[];
}

const KIND_WORD: Record<DeviceKind, string> = { router: 'Router', printer: 'Printer', storage: 'Network storage', camera: 'Camera', tv: 'TV or streaming device', speaker: 'Speaker', phone: 'Phone or tablet', computer: 'Computer', game: 'Game console', 'smart-home': 'Smart home device', unknown: 'Device' };

/** Decides what a device is from everything found about it. The strongest clue wins. */
export function classifyDevice(d: Omit<Device, 'kind' | 'label'>, makerKind: DeviceKind): { kind: DeviceKind; label: string } {
  const s = d.services.join(' ');
  const u = d.upnp.join(' ').toLowerCase();
  const text = `${d.names.join(' ')} ${d.model}`.toLowerCase();
  const has = (p: number) => d.ports.includes(p);
  let kind: DeviceKind = 'unknown';
  if (d.isSelf) kind = 'computer';
  else if (d.isGateway || /internetgatewaydevice|wanipconnection/.test(u)) kind = 'router';
  else if (/_ipps?\._tcp|_printer\._tcp|_pdl-datastream|_uscan|_scanner/.test(s) || has(9100) || has(515) || /printer|laserjet|officejet|deskjet|envy|pixma|ecotank|workforce|mfc-|hl-l|dcp-/.test(text)) kind = 'printer';
  else if (/_rtsp\._tcp/.test(s) || has(554) || /camera|ipcam|doorbell|nvr|dvr/.test(text) || makerKind === 'camera') kind = 'camera';
  else if (/_googlecast|_amzn-wplay|_androidtvremote|_airplay/.test(s) || /mediarenderer|dial/.test(u) || /\btv\b|roku|chromecast|fire ?tv|bravia|apple ?tv/.test(text)) kind = makerKind === 'speaker' || /_sonos|_spotify-connect/.test(s) ? 'speaker' : 'tv';
  else if (/_sonos|_spotify-connect|_raop/.test(s) || makerKind === 'speaker') kind = 'speaker';
  else if (/_afpovertcp|_nfs\._tcp/.test(s) || /diskstation|nas|mycloud|qnap|synology/.test(text) || ((has(445) || has(5000)) && makerKind === 'storage')) kind = 'storage';
  else if (/_hap\._tcp|_homekit|_matter|_hue/.test(s) || makerKind === 'smart-home') kind = 'smart-home';
  else if (has(62078) || /iphone|ipad|android|galaxy|pixel/.test(text)) kind = 'phone';
  else if (/_workstation|_companion-link|_smb\._tcp|_ssh\._tcp/.test(s) || has(3389) || /macbook|imac|desktop|laptop/.test(text)) kind = 'computer';
  else if (makerKind === 'game') kind = 'game';
  else if (makerKind !== 'unknown') kind = makerKind;
  else if (d.randomized) kind = 'phone';
  const who = d.maker ? ` (${d.maker})` : d.randomized ? ' (private address)' : '';
  return { kind, label: d.isSelf ? 'This computer' : `${KIND_WORD[kind]}${who}` };
}

/** One clue at a time, gathered into the list the screen shows: gateway first, then by address. */
export function buildDevices(o: { arp: { ip: string; mac: string }[]; pinged: string[]; mdns: Map<string, NameInfo>; ssdp: SsdpReply[]; upnp: Map<string, { name: string; maker: string; model: string; type: string }>; ports: Map<string, number[]>; reverse: Map<string, string>; gateway: string | null; self: string[]; nets: LocalNet[]; oui: OuiData }): Device[] {
  const ips = new Set<string>([...o.pinged, ...o.arp.map((a) => a.ip), ...o.mdns.keys(), ...o.ssdp.map((s) => s.ip), ...o.self]);
  if (o.gateway) ips.add(o.gateway);
  const out: Device[] = [];
  for (const ip of ips) {
    if (!inLocalSubnet(ip, o.nets) && !o.self.includes(ip)) continue;
    const mac = o.arp.find((a) => a.ip === ip)?.mac ?? (o.self.includes(ip) ? normMac(o.nets.find((n) => n.address === ip)?.mac ?? '') ?? '' : '');
    const oui = mac ? lookupOui(mac, o.oui) : { maker: null, kind: 'unknown' as DeviceKind, randomized: false };
    const m = o.mdns.get(ip);
    const up = o.upnp.get(ip);
    const via = [o.pinged.includes(ip) && 'ping', o.arp.some((a) => a.ip === ip) && 'address table', m && 'mDNS', o.ssdp.some((s) => s.ip === ip) && 'UPnP'].filter((x): x is string => !!x);
    const names = [...(m?.names ?? []), ...(up?.name ? [up.name] : []), ...(o.reverse.get(ip) ? [o.reverse.get(ip)!.replace(/\.(local|lan|home|localdomain|station)$/i, '')] : [])].filter((n, i, all) => n && all.indexOf(n) === i);
    const base = { ip, mac, maker: oui.maker ?? (up?.maker || null), randomized: oui.randomized, names, model: m?.model || up?.model || '', services: m?.services ?? [], upnp: [...new Set(o.ssdp.filter((s) => s.ip === ip).map((s) => `${s.st} ${s.server}`).concat(up?.type ? [up.type] : []))], ports: o.ports.get(ip) ?? [], isGateway: ip === o.gateway, isSelf: o.self.includes(ip), via };
    out.push({ ...base, ...classifyDevice(base, oui.kind) });
  }
  const order = (d: Device) => (d.isGateway ? 0 : d.isSelf ? 1 : 2);
  return out.sort((a, b) => order(a) - order(b) || (ipToInt(a.ip)! - ipToInt(b.ip)!));
}

// ---------------------------------------------------------------------------------------------------------
// Wi-Fi channels
// ---------------------------------------------------------------------------------------------------------

export interface WifiNet {
  ssid: string;
  bssid: string;
  /** 0 to 100. */
  signal: number;
  channel: number;
  band: '2.4' | '5' | '6';
  connected: boolean;
}

export const bandFor = (channel: number, hint = ''): WifiNet['band'] => {
  if (/\b6(\.\d+)?\s*GHz|6GHz/i.test(hint)) return '6';
  if (/\b5(\.\d+)?\s*GHz|5GHz/i.test(hint)) return '5';
  if (/2\.4\s*GHz|2GHz|2\.4GHz/i.test(hint)) return '2.4';
  return channel >= 1 && channel <= 14 ? '2.4' : '5';
};
const freqBand = (mhz: number): WifiNet['band'] => (mhz >= 5925 ? '6' : mhz >= 5000 ? '5' : '2.4');
/** Signal in dBm as the 0 to 100 scale Windows and NetworkManager use. */
export const dbmToPercent = (dbm: number): number => Math.max(0, Math.min(100, 2 * (dbm + 100)));

/** Words for "Channel" in the languages Windows' netsh speaks most; netsh translates its labels. */
const CHANNEL_WORDS = /^(Channel|Kanal|Canal|Canale|Kanaal|Kanava|Kanał|Канал|Csatorna|Κανάλι|チャネル|频道|信道|通道|채널)\s*:\s*(\d+)\s*$/i;

/**
 * `netsh wlan show networks mode=bssid`. Labels are translated, so the BSSID lines (always "BSSID n") and values
 * that end in % (signal) carry the structure; the channel line is matched in the common languages.
 * Returns { locationNeeded } when Windows refused for want of location permission (Windows 11 24H2 and later).
 */
export function parseNetsh(text: string, connectedBssid = ''): { networks: WifiNet[]; locationNeeded: boolean } {
  if (/location permission|ms-settings:privacy-location|Standortberechtigung|autorisation.*localisation/i.test(text)) return { networks: [], locationNeeded: true };
  const out: WifiNet[] = [];
  let ssid = '';
  let cur: Partial<WifiNet> | null = null;
  let band = '';
  const flush = () => {
    if (cur && cur.bssid && cur.channel) out.push({ ssid, bssid: cur.bssid, signal: cur.signal ?? 0, channel: cur.channel, band: bandFor(cur.channel, band), connected: !!connectedBssid && cur.bssid === normMac(connectedBssid) });
    cur = null;
    band = '';
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const s = /^SSID\s+\d+\s*:\s*(.*)$/.exec(line);
    if (s) {
      flush();
      ssid = s[1];
      continue;
    }
    const b = /^BSSID\s+\d+\s*:\s*([0-9a-f:]{17})/i.exec(line);
    if (b) {
      flush();
      cur = { bssid: normMac(b[1]) ?? b[1].toUpperCase() };
      continue;
    }
    if (!cur) continue;
    const pct = /:\s*(\d{1,3})\s*%\s*$/.exec(line);
    if (pct && cur.signal === undefined) cur.signal = Number(pct[1]);
    const ch = CHANNEL_WORDS.exec(line);
    if (ch) cur.channel = Number(ch[2]);
    if (/GHz/i.test(line) && /:\s*[\d.,]+\s*GHz\s*$/i.test(line)) band = line.replace(',', '.');
  }
  flush();
  return { networks: out, locationNeeded: false };
}

/** `system_profiler SPAirPortDataType -json` on a Mac: nearby networks and the one joined. */
export function parseMacAirport(json: any): WifiNet[] {
  const out: WifiNet[] = [];
  const ifaces = json?.SPAirPortDataType?.[0]?.spairport_airport_interfaces ?? [];
  const one = (n: any, connected: boolean) => {
    const ch = String(n?.spairport_network_channel ?? '');
    const num = Number(/^(\d+)/.exec(ch)?.[1]);
    if (!num) return;
    const dbm = Number(/(-\d+)\s*dBm/.exec(String(n?.spairport_signal_noise ?? ''))?.[1]);
    out.push({ ssid: String(n?._name ?? ''), bssid: '', signal: Number.isFinite(dbm) ? dbmToPercent(dbm) : 0, channel: num, band: bandFor(num, ch), connected });
  };
  for (const i of Array.isArray(ifaces) ? ifaces : []) {
    if (i?.spairport_current_network_information) one(i.spairport_current_network_information, true);
    for (const n of i?.spairport_airport_other_local_wireless_networks ?? []) one(n, false);
  }
  return out;
}

/** `nmcli -t -f IN-USE,SSID,BSSID,CHAN,FREQ,SIGNAL dev wifi list`: colons inside values are escaped with \. */
export function parseNmcliWifi(text: string): WifiNet[] {
  const out: WifiNet[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const f = line.split(/(?<!\\):/).map((x) => x.replace(/\\:/g, ':').replace(/\\\\/g, '\\'));
    if (f.length < 6) continue;
    const channel = Number(f[3]);
    const mhz = Number(/(\d+)/.exec(f[4])?.[1]);
    if (!channel) continue;
    out.push({ ssid: f[1], bssid: normMac(f[2]) ?? f[2], signal: Number(f[5]) || 0, channel, band: mhz ? freqBand(mhz) : bandFor(channel), connected: f[0].trim() === '*' });
  }
  return out;
}

export interface ChannelReport {
  current: WifiNet | null;
  /** Per channel, how many networks use it, worst first. */
  crowded: { band: WifiNet['band']; channel: number; networks: number; score: number }[];
  best24: number | null;
  /** One plain-language suggestion. */
  advice: string;
  counts: { '2.4': number; '5': number; '6': number };
}

/**
 * How crowded each channel is. On 2.4 GHz neighbouring channels overlap (a network on 3 interferes with 1 to 7),
 * so each network counts towards every channel within four, weighted by how strong it is here. Only 1, 6 and 11
 * do not overlap each other, so the suggestion is always one of those.
 */
export function analyseChannels(nets: WifiNet[]): ChannelReport {
  const current = nets.find((n) => n.connected) ?? null;
  const others = nets.filter((n) => n !== current && !(current && n.bssid && n.bssid === current.bssid));
  const weight = (n: WifiNet) => 0.25 + n.signal / 100;
  const score24 = (ch: number) => others.filter((n) => n.band === '2.4').reduce((a, n) => a + weight(n) * Math.max(0, 1 - Math.abs(n.channel - ch) / 5), 0);
  const scores = [1, 6, 11].map((ch) => ({ ch, s: score24(ch) }));
  const best = nets.some((n) => n.band === '2.4') ? scores.sort((a, b) => a.s - b.s)[0].ch : null;
  const per = new Map<string, { band: WifiNet['band']; channel: number; networks: number; score: number }>();
  for (const n of others) {
    const k = `${n.band}-${n.channel}`;
    const e = per.get(k) ?? { band: n.band, channel: n.channel, networks: 0, score: 0 };
    e.networks++;
    e.score += weight(n);
    per.set(k, e);
  }
  const crowded = [...per.values()].sort((a, b) => b.score - a.score);
  const counts = { '2.4': nets.filter((n) => n.band === '2.4').length, '5': nets.filter((n) => n.band === '5').length, '6': nets.filter((n) => n.band === '6').length };
  let advice: string;
  if (!nets.length) advice = 'No Wi-Fi networks were heard. Check that Wi-Fi is switched on.';
  else if (current && current.band !== '2.4') {
    const same = others.filter((n) => n.band === current.band && n.channel === current.channel).length;
    advice = `This computer is on ${current.band} GHz (channel ${current.channel}), which has more room than 2.4 GHz.${same >= 3 ? ` ${same} other networks share channel ${current.channel}: if the connection is slow, let the router choose a channel automatically or pick a quieter one.` : ' Nothing needs changing for channels.'}`;
  } else if (current) {
    const here = score24(current.channel);
    const sharing = others.filter((n) => n.band === '2.4' && Math.abs(n.channel - current.channel) < 5).length;
    if (best !== null && best !== current.channel && here - score24(best) > 0.6) advice = `"${current.ssid || 'This network'}" is on channel ${current.channel}, which ${sharing} other network${sharing === 1 ? '' : 's'} nearby overlap${sharing === 1 ? 's' : ''}. Set your router to channel ${best} (the quietest of 1, 6 and 11 here), or use 5 GHz if your devices support it.`;
    else advice = `"${current.ssid || 'This network'}" is on channel ${current.channel}, which is as quiet as any here.${sharing >= 4 ? ' The 2.4 GHz band is busy in this area, so use 5 GHz where your devices support it.' : ''}`;
  } else advice = `Set your router to channel ${best ?? 1}, 6 or 11 (2.4 GHz)${best ? `; channel ${best} is the quietest here` : ''}, or use 5 GHz.`;
  return { current, crowded, best24: best, advice, counts };
}

/** The command that lists nearby networks on each system. */
export function wifiCommand(p: Platform): string[] {
  return p === 'win32' ? ['netsh.exe', 'wlan', 'show', 'networks', 'mode=bssid'] : p === 'darwin' ? ['/usr/sbin/system_profiler', 'SPAirPortDataType', '-json'] : ['nmcli', '-t', '-f', 'IN-USE,SSID,BSSID,CHAN,FREQ,SIGNAL', 'dev', 'wifi', 'list'];
}

// ---------------------------------------------------------------------------------------------------------
// DNS speed
// ---------------------------------------------------------------------------------------------------------

export interface DnsProvider {
  id: string;
  name: string;
  servers: string[];
  note: string;
}
export const PUBLIC_DNS: DnsProvider[] = [
  { id: 'cloudflare', name: 'Cloudflare', servers: ['1.1.1.1', '1.0.0.1'], note: 'Fast and private; does not filter.' },
  { id: 'google', name: 'Google Public DNS', servers: ['8.8.8.8', '8.8.4.4'], note: 'Fast and reliable; does not filter.' },
  { id: 'quad9', name: 'Quad9', servers: ['9.9.9.9', '149.112.112.112'], note: 'Blocks known malicious sites.' },
  { id: 'cloudflare-family', name: 'Cloudflare for Families', servers: ['1.1.1.3', '1.0.0.3'], note: 'Blocks malware and adult sites.' },
];

/** Names looked up in each test: popular sites, so a resolver's cache is fairly compared. */
export const DNS_TEST_NAMES = ['google.com', 'microsoft.com', 'apple.com', 'amazon.com', 'wikipedia.org', 'youtube.com', 'netflix.com', 'bbc.co.uk', 'github.com', 'cloudflare.com'];

export interface DnsTiming {
  server: string;
  label: string;
  samples: number[];
  failures: number;
  median: number | null;
}

export const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/**
 * Times lookups against one server. `lookup` resolves a name through that server (a stand-in in the tests);
 * `clock` gives milliseconds. A lookup that throws or takes longer than `limit` counts as a failure.
 */
export async function timeDns(server: string, label: string, names: string[], lookup: (server: string, name: string) => Promise<unknown>, clock: () => number = () => performance.now(), limit = 2000): Promise<DnsTiming> {
  const samples: number[] = [];
  let failures = 0;
  for (const [i, name] of names.entries()) {
    // A server that answers nothing at all: stop after three tries rather than wait out every name.
    if (failures >= 3 && !samples.length) {
      failures += names.length - i;
      break;
    }
    const t0 = clock();
    try {
      await Promise.race([lookup(server, name), new Promise((_r, rej) => setTimeout(() => rej(new Error('timeout')), limit))]);
      const ms = clock() - t0;
      if (ms > limit) failures++;
      else samples.push(Math.round(ms));
    } catch {
      failures++;
    }
  }
  return { server, label, samples, failures, median: median(samples) };
}

export interface DnsAdvice {
  verdict: 'fine' | 'faster' | 'failing';
  best: DnsTiming | null;
  text: string;
  /** The provider to suggest when the verdict is not fine. */
  suggest?: DnsProvider;
}

/** Plain advice: change only when the current servers fail, or are both twice as slow and 30 ms slower. */
export function dnsAdvice(current: DnsTiming[], publics: DnsTiming[], providers: DnsProvider[] = PUBLIC_DNS): DnsAdvice {
  const ok = (t: DnsTiming) => t.median !== null && t.failures / Math.max(1, t.failures + t.samples.length) < 0.3;
  const okPublic = publics.filter(ok).sort((a, b) => a.median! - b.median!);
  const best = okPublic[0] ?? null;
  const provider = best ? providers.find((p) => p.servers.includes(best.server)) : undefined;
  const cur = current.filter((c) => c.samples.length || c.failures).sort((a, b) => (a.median ?? 1e9) - (b.median ?? 1e9))[0];
  if (!cur) return { verdict: 'fine', best, text: 'The DNS servers this computer uses could not be read, so only the public ones were timed.' };
  const curName = `${cur.label} (${cur.server})`;
  if (!ok(cur)) return { verdict: 'failing', best, suggest: provider, text: `${curName} failed ${cur.failures} of ${cur.failures + cur.samples.length} lookups.${provider ? ` ${provider.name} answered every time, in ${best!.median} ms: switching to it should stop websites failing to load.` : ' Check the router and the internet connection.'}` };
  if (best && provider && cur.median! >= 2 * best.median! && cur.median! - best.median! >= 30) return { verdict: 'faster', best, suggest: provider, text: `${curName} takes ${cur.median} ms per lookup; ${provider.name} takes ${best.median} ms. Switching would make websites start loading a little sooner. ${provider.note}` };
  return { verdict: 'fine', best, text: `${curName} answers in ${cur.median} ms${best ? `, close to the fastest public service (${provider?.name ?? best.server}, ${best.median} ms)` : ''}. There is no need to change it.` };
}

// ---------------------------------------------------------------------------------------------------------
// The router and the port check
// ---------------------------------------------------------------------------------------------------------

/** The default gateway from `route print -4` (Windows), `route -n get default` (macOS) or `ip -4 route show default`. */
export function parseGateway(p: Platform, text: string): string | null {
  if (p === 'win32') {
    const rows = [...text.matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d{1,3}(?:\.\d{1,3}){3})\s+\d{1,3}(?:\.\d{1,3}){3}\s+(\d+)\s*$/gm)].map((m) => ({ gw: m[1], metric: Number(m[2]) }));
    return rows.sort((a, b) => a.metric - b.metric)[0]?.gw ?? null;
  }
  if (p === 'darwin') return /^\s*gateway:\s*(\d{1,3}(?:\.\d{1,3}){3})\s*$/m.exec(text)?.[1] ?? null;
  return /^default\s+via\s+(\d{1,3}(?:\.\d{1,3}){3})\b/m.exec(text)?.[1] ?? null;
}
export function gatewayCommand(p: Platform): string[] {
  return p === 'win32' ? ['route.exe', 'print', '-4'] : p === 'darwin' ? ['/sbin/route', '-n', 'get', 'default'] : ['ip', '-4', 'route', 'show', 'default'];
}

/** The router's admin page, only for a router inside the local subnet. */
export function routerUrl(gateway: string | null, nets: LocalNet[]): string | null {
  return gateway && inLocalSubnet(gateway, nets) ? `http://${gateway}/` : null;
}

export const PORT_NAMES: Record<number, string> = { 21: 'FTP', 22: 'SSH', 23: 'Telnet', 25: 'mail (SMTP)', 53: 'DNS', 80: 'web page (HTTP)', 139: 'Windows file sharing (NetBIOS)', 143: 'mail (IMAP)', 443: 'secure web page (HTTPS)', 445: 'Windows file sharing (SMB)', 515: 'printing (LPD)', 548: 'Mac file sharing (AFP)', 554: 'camera video (RTSP)', 631: 'printing (IPP)', 1883: 'smart home (MQTT)', 3389: 'Remote Desktop', 5000: 'Synology or UPnP', 5900: 'screen sharing (VNC)', 8008: 'Chromecast', 8009: 'Chromecast', 8080: 'web page (alternative)', 8443: 'secure web page (alternative)', 9100: 'printing (raw)', 32400: 'Plex', 62078: 'iPhone or iPad sync' };

/** Checks a port request: the device must be in this computer's own private subnet, and at most 20 ports. */
export function portCheckProblem(ip: string, ports: number[], nets: LocalNet[]): string | null {
  if (ipToInt(ip) === null) return 'Type a device address on this network, such as 192.168.1.20.';
  if (!inLocalSubnet(ip, nets)) return `${ip} is not on this computer's local network, so MendKit will not check it. The port check only looks at devices on the same network.`;
  if (!ports.length || ports.length > 20) return 'Give between 1 and 20 ports.';
  if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) return 'A port is a number from 1 to 65535.';
  return null;
}

export type PortState = 'open' | 'closed' | 'no answer';

/** One TCP connection attempt; nothing is sent. Refused means closed; silence means a firewall or no device. */
export function tcpProbe(ip: string, port: number, timeoutMs = 2500): Promise<PortState> {
  return new Promise((resolve) => {
    const s = net.connect({ host: ip, port, timeout: timeoutMs });
    const end = (st: PortState) => {
      s.destroy();
      resolve(st);
    };
    s.once('connect', () => end('open'));
    s.once('timeout', () => end('no answer'));
    s.once('error', (e: NodeJS.ErrnoException) => end(e.code === 'ECONNREFUSED' ? 'closed' : 'no answer'));
  });
}

/** Runs async jobs `width` at a time. */
export async function pool<T, R>(items: T[], width: number, job: (t: T) => Promise<R>, stop?: () => boolean): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length && !stop?.()) {
      const i = next++;
      out[i] = await job(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Changing DNS servers, and putting them back
// ---------------------------------------------------------------------------------------------------------

/** The connection whose DNS servers would change, as read from the computer. */
export type DnsTarget =
  | { kind: 'win'; alias: string; static: string[] }
  | { kind: 'mac'; service: string; static: string[] }
  | { kind: 'nm'; uuid: string; device: string; name: string; dns: string; ignoreAuto: string };

/** What the Undo Center keeps for a DNS change MendKit made. */
export interface DnsChange {
  id: string;
  when: string;
  platform: Platform;
  title: string;
  target: DnsTarget;
  /** The servers MendKit set. */
  set: string[];
  /** The computer it was made on (MendKit from a USB stick keeps its records with it). */
  computer?: string;
}

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const isV4 = (s: string) => ipToInt(s) !== null;
const clean = (xs: string[]) => xs.filter((x) => /^[0-9A-Fa-f:.]{2,45}$/.test(x));

/** The DNS servers MendKit may set: only the well-known public services, never a typed-in address. */
export const ALLOWED_DNS = new Set(PUBLIC_DNS.flatMap((p) => p.servers));

/** Windows: the active connection (default route), its own typed-in DNS servers, and the ones DHCP gave it. */
export const WIN_DNS_TARGET_SCRIPT = `$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | Sort-Object { $_.RouteMetric + $_.InterfaceMetric } | Select-Object -First 1; if (-not $r) { '{}'; exit }; $a = Get-NetAdapter -InterfaceIndex $r.InterfaceIndex -ErrorAction SilentlyContinue; $k = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\' + $a.InterfaceGuid; $p = Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue; @{ alias = [string]$a.Name; static = @(([string]$p.NameServer) -split '[ ,]' | Where-Object { $_ }); dhcp = @(([string]$p.DhcpNameServer) -split '[ ,]' | Where-Object { $_ }) } | ConvertTo-Json -Compress`;

/** The command that sets the chosen servers, refusing if the connection's DNS changed since it was read. */
export function dnsSetCommand(t: DnsTarget, servers: string[]): CommandDef {
  const want = clean(servers);
  if (!want.length || want.some((s) => !ALLOWED_DNS.has(s))) throw new Error('Only the listed public DNS services can be set.');
  const base = { id: 'net-dns-set', name: 'Set DNS servers', description: `Sets DNS to ${want.join(' and ')}`, admin: true, literalArgs: true, typicalMinutes: 1, safety: { level: 'change' as const, warn: `Sets this connection's DNS servers to ${want.join(' and ')}. Websites are looked up there instead of the router or provider.`, undo: 'Undo Center, "DNS servers MendKit set": puts back exactly what was there.', backup: 'The previous DNS setting is recorded before the change.' }, friendly: { title: 'DNS servers', ok: `DNS is set to ${want.join(' and ')}. The Undo Center can put the old setting back.`, problem: 'The DNS servers could not be changed. The log has the reason.', notes: [{ pattern: 'CHANGED_SINCE_CHECK', level: 'attention' as const, message: 'The DNS setting changed after MendKit read it, so nothing was changed. Run the DNS test again.' }] } };
  if (t.kind === 'win') {
    const now = clean(t.static);
    return { ...base, exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; $a = ${psq(t.alias)}; $g = (Get-NetAdapter -Name $a -ErrorAction Stop).InterfaceGuid; $now = @((Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\' + $g) -Name NameServer -ErrorAction SilentlyContinue).NameServer -split '[ ,]' | Where-Object { $_ }); if (($now -join ',') -ne ${psq(now.join(','))}) { 'CHANGED_SINCE_CHECK'; exit 3 }; Set-DnsClientServerAddress -InterfaceAlias $a -ServerAddresses @(${want.filter(isV4).map(psq).join(', ')}) -ErrorAction Stop; Clear-DnsClientCache; 'DNS_SET'`] };
  }
  if (t.kind === 'mac') {
    const now = clean(t.static).map((x) => `${x} `).join('');
    return { ...base, exec: '/bin/sh', args: ['-c', `[ "$(networksetup -getdnsservers ${shq(t.service)} | grep -E '^[0-9A-Fa-f:.]+$' | tr '\\n' ' ')" = ${shq(now)} ] || { echo CHANGED_SINCE_CHECK; exit 3; }; networksetup -setdnsservers ${shq(t.service)} ${want.map(shq).join(' ')} || exit 1; dscacheutil -flushcache; echo DNS_SET`] };
  }
  return { ...base, exec: '/bin/sh', args: ['-c', `[ "$(nmcli -g ipv4.dns connection show ${shq(t.uuid)} | tr -d ', |\\n')" = ${shq(t.dns.replace(/[, |]/g, ''))} ] || { echo CHANGED_SINCE_CHECK; exit 3; }; nmcli connection modify ${shq(t.uuid)} ipv4.dns ${shq(want.filter(isV4).join(' '))} ipv4.ignore-auto-dns yes && { nmcli device reapply ${shq(t.device)} 2>/dev/null || nmcli connection up ${shq(t.uuid)}; } && echo DNS_SET`] };
}

/** The command that puts a recorded change back: only when the setting is still what MendKit left. */
export function dnsUndoCommand(c: DnsChange): CommandDef {
  const t = c.target;
  const set = clean(c.set);
  const base = { id: 'net-dns-undo', name: 'Put back the DNS servers', description: 'Puts back the DNS setting from before MendKit changed it', admin: true, literalArgs: true, typicalMinutes: 1, safety: { level: 'change' as const, warn: 'Puts the connection\'s DNS servers back to what they were before MendKit set them.', undo: 'Set them again from Network tools, DNS speed.' }, friendly: { title: 'DNS servers', ok: 'The DNS setting is back as it was.', problem: 'The DNS setting could not be put back. The log has the reason.', notes: [{ pattern: 'NOT_AS_MENDKIT_LEFT_IT', level: 'attention' as const, message: 'The DNS servers were changed again after MendKit set them, so MendKit left them alone.' }] } };
  if (t.kind === 'win') {
    const back = clean(t.static).filter(isV4);
    const restore = back.length ? `Set-DnsClientServerAddress -InterfaceAlias $a -ServerAddresses @(${back.map(psq).join(', ')}) -ErrorAction Stop` : 'Set-DnsClientServerAddress -InterfaceAlias $a -ResetServerAddresses -ErrorAction Stop';
    return { ...base, exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; $a = ${psq(t.alias)}; $g = (Get-NetAdapter -Name $a -ErrorAction Stop).InterfaceGuid; $now = @((Get-ItemProperty -LiteralPath ('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\' + $g) -Name NameServer -ErrorAction SilentlyContinue).NameServer -split '[ ,]' | Where-Object { $_ }); if (($now -join ',') -ne ${psq(set.filter(isV4).join(','))}) { 'NOT_AS_MENDKIT_LEFT_IT'; exit 3 }; ${restore}; Clear-DnsClientCache; 'DNS_RESTORED'`] };
  }
  if (t.kind === 'mac') {
    const back = clean(t.static);
    return { ...base, exec: '/bin/sh', args: ['-c', `[ "$(networksetup -getdnsservers ${shq(t.service)} | grep -E '^[0-9A-Fa-f:.]+$' | tr '\\n' ' ')" = ${shq(set.map((x) => `${x} `).join(''))} ] || { echo NOT_AS_MENDKIT_LEFT_IT; exit 3; }; networksetup -setdnsservers ${shq(t.service)} ${back.length ? back.map(shq).join(' ') : 'empty'} || exit 1; dscacheutil -flushcache; echo DNS_RESTORED`] };
  }
  return { ...base, exec: '/bin/sh', args: ['-c', `[ "$(nmcli -g ipv4.dns connection show ${shq(t.uuid)} | tr -d ', |\\n')" = ${shq(set.filter(isV4).join(''))} ] || { echo NOT_AS_MENDKIT_LEFT_IT; exit 3; }; nmcli connection modify ${shq(t.uuid)} ipv4.dns ${shq(t.dns)} ipv4.ignore-auto-dns ${shq(t.ignoreAuto === 'yes' ? 'yes' : 'no')} && { nmcli device reapply ${shq(t.device)} 2>/dev/null || nmcli connection up ${shq(t.uuid)}; } && echo DNS_RESTORED`] };
}

/**
 * The Undo Center's records live in the user's own folder, and an undo runs with administrator rights, so only a
 * record MendKit itself could have written is acted on: known kinds, names without control characters, and the
 * servers MendKit may set.
 */
export function dnsChangeProblems(c: DnsChange, platform: Platform): string[] {
  const out: string[] = [];
  const t = c?.target as DnsTarget | undefined;
  if (!c || typeof c.id !== 'string' || !t) return ['the record is incomplete'];
  if (c.platform !== platform) out.push('it was made on another kind of computer');
  if (c.computer && c.computer !== thisComputer()) out.push('it was made on another computer (MendKit from a USB stick keeps its records with it)');
  if (!Array.isArray(c.set) || !c.set.length || c.set.some((s) => !ALLOWED_DNS.has(s))) out.push('it names DNS servers MendKit does not set');
  const bad = (s: unknown) => typeof s !== 'string' || /[\u0000-\u001f]/.test(s) || s.length > 200;
  if (t.kind === 'win') {
    if (platform !== 'win32' || bad(t.alias) || !Array.isArray(t.static) || t.static.some((s) => !/^[0-9A-Fa-f:.]{2,45}$/.test(String(s)))) out.push('its connection details are not valid');
  } else if (t.kind === 'mac') {
    if (platform !== 'darwin' || bad(t.service) || !Array.isArray(t.static) || t.static.some((s) => !/^[0-9A-Fa-f:.]{2,45}$/.test(String(s)))) out.push('its connection details are not valid');
  } else if (t.kind === 'nm') {
    if (platform !== 'linux' || bad(t.uuid) || !/^[0-9a-f-]{36}$/i.test(t.uuid) || bad(t.device) || !/^[0-9A-Fa-f:., ]*$/.test(String(t.dns)) || !['yes', 'no', ''].includes(String(t.ignoreAuto))) out.push('its connection details are not valid');
  } else out.push('it is not a kind of change MendKit makes');
  return out;
}

/** macOS: the network service (as networksetup names it) for an interface such as en0. */
export function macServiceFor(order: string, device: string): string | null {
  const blocks = order.split(/\n(?=\(\d+\)|\(\*\))/);
  for (const b of blocks) {
    const name = /^\((?:\d+|\*)\)\s*(.+)$/m.exec(b)?.[1]?.trim();
    const dev = /Device:\s*([^)]+)\)/.exec(b)?.[1]?.trim();
    if (name && dev === device) return name;
  }
  return null;
}
