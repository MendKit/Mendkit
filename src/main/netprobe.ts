import { execFile } from 'child_process';
import * as dns from 'dns';
import * as os from 'os';
import {
  analyseChannels,
  arpCommand,
  buildDevices,
  ChannelReport,
  Device,
  DNS_TEST_NAMES,
  DnsTarget,
  DnsTiming,
  gatewayCommand,
  HINT_PORTS,
  inLocalSubnet,
  LocalNet,
  localNets,
  macServiceFor,
  mdnsBrowse,
  OuiData,
  parseArp,
  parseGateway,
  parseMacAirport,
  parseNetsh,
  parseNmcliWifi,
  parseUpnpDescription,
  pingCommand,
  pingReplied,
  pool,
  PUBLIC_DNS,
  ssdpSearch,
  sweepPlan,
  tcpProbe,
  timeDns,
  WifiNet,
  wifiCommand,
  WIN_DNS_TARGET_SCRIPT,
} from '../engine/nettools';
import { Platform } from '../engine/types';
import { powershellScript } from './system';

/**
 * Network tools: reading this computer and its network. No Electron here, so the real-machine checks
 * (src/scripts/*-check.ts) run the same code the app does. Everything only reads; every address contacted is
 * inside this computer's own private subnet (see sweepPlan and inLocalSubnet in src/engine/nettools.ts).
 */

const platform = process.platform as Platform;

export const runText = (cmd: string[], timeout = 20000): Promise<{ ok: boolean; out: string; missing: boolean }> =>
  new Promise((resolve) =>
    execFile(cmd[0], cmd.slice(1), { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout ?? ''}${err && !stdout ? stderr ?? '' : ''}`, missing: (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' }),
    ),
  );

export async function readGateway(p: Platform = platform): Promise<string | null> {
  const r = await runText(gatewayCommand(p));
  let gw = parseGateway(p, r.out);
  if (!gw && p === 'linux') {
    // No "ip" (a minimal system): the kernel's own route table, in little-endian hex.
    try {
      const t = require('fs').readFileSync('/proc/net/route', 'utf8') as string;
      const row = t.split('\n').map((l) => l.trim().split(/\s+/)).find((c) => c[1] === '00000000' && c[2] !== '00000000');
      if (row) gw = row[2].match(/../g)!.reverse().map((h) => parseInt(h, 16)).join('.');
    } catch {
      /* no route table */
    }
  }
  return gw;
}

/** The DNS servers this computer asks, with a plain label for each. */
export function dnsServersHere(gateway: string | null): { server: string; label: string }[] {
  const named = new Map(PUBLIC_DNS.flatMap((p) => p.servers.map((s) => [s, p.name] as const)));
  return dns
    .getServers()
    .map((s) => s.replace(/^\[(.*)\](:\d+)?$/, '$1').replace(/:53$/, ''))
    .filter((s, i, all) => s && all.indexOf(s) === i)
    .map((server) => ({ server, label: server === gateway ? 'Your router' : /^127\./.test(server) ? "This computer's own resolver" : named.get(server) ?? (/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(server) ? 'A server on this network' : 'Your internet provider or another service') }));
}

/** A lookup through one server, for timeDns. */
export function lookupVia(server: string, name: string): Promise<string[]> {
  const r = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
  r.setServers([server]);
  return r.resolve4(name);
}

export async function dnsTimings(current: { server: string; label: string }[], rounds = 2): Promise<{ current: DnsTiming[]; publics: DnsTiming[] }> {
  const names = Array.from({ length: rounds }, () => DNS_TEST_NAMES).flat();
  const cur = await Promise.all(current.map((c) => timeDns(c.server, c.label, names, lookupVia)));
  const publics = await Promise.all(PUBLIC_DNS.map((p) => timeDns(p.servers[0], p.name, names, lookupVia)));
  return { current: cur, publics };
}

/** The connection whose DNS servers would change; null where MendKit cannot change them (no NetworkManager). */
export async function readDnsTarget(p: Platform = platform): Promise<{ target: DnsTarget | null; describe: string; why?: string }> {
  if (p === 'win32') {
    const r = await powershellScript(WIN_DNS_TARGET_SCRIPT, 30000);
    if (!r?.alias) return { target: null, describe: '', why: 'Windows did not say which connection is in use.' };
    const list = (x: unknown) => (Array.isArray(x) ? x : x ? [x] : []).map(String);
    const st = list(r.static);
    return { target: { kind: 'win', alias: String(r.alias), static: st }, describe: `${r.alias}: ${st.length ? `set by hand to ${st.join(', ')}` : `automatic${list(r.dhcp).length ? ` (${list(r.dhcp).join(', ')})` : ''}`}` };
  }
  if (p === 'darwin') {
    const dev = /interface:\s*(\S+)/.exec((await runText(['/sbin/route', '-n', 'get', 'default'])).out)?.[1];
    if (!dev) return { target: null, describe: '', why: 'This Mac has no connection to the internet right now.' };
    const service = macServiceFor((await runText(['/usr/sbin/networksetup', '-listnetworkserviceorder'])).out, dev);
    if (!service) return { target: null, describe: '', why: `macOS did not say which network service uses ${dev}.` };
    const now = (await runText(['/usr/sbin/networksetup', '-getdnsservers', service])).out.split('\n').map((l) => l.trim()).filter((l) => /^[0-9A-Fa-f:.]+$/.test(l));
    return { target: { kind: 'mac', service, static: now }, describe: `${service}: ${now.length ? `set by hand to ${now.join(', ')}` : 'automatic'}` };
  }
  const active = await runText(['nmcli', '-t', '-f', 'UUID,DEVICE,NAME', 'connection', 'show', '--active']);
  if (active.missing || !active.ok) return { target: null, describe: '', why: 'This computer does not use NetworkManager, so MendKit cannot change its DNS servers. Change them in the network settings of the desktop, or with resolvectl.' };
  const dev = /\bdev\s+(\S+)/.exec((await runText(['ip', '-4', 'route', 'show', 'default'])).out)?.[1];
  const row = active.out.split('\n').map((l) => l.split(/(?<!\\):/).map((x) => x.replace(/\\:/g, ':'))).find((f) => f[1] && f[1] === dev);
  if (!row) return { target: null, describe: '', why: 'NetworkManager does not manage the connection to the internet.' };
  const g = (await runText(['nmcli', '-g', 'ipv4.dns,ipv4.ignore-auto-dns', 'connection', 'show', row[0]])).out.split('\n');
  return { target: { kind: 'nm', uuid: row[0], device: row[1], name: row.slice(2).join(':'), dns: (g[0] ?? '').trim(), ignoreAuto: (g[1] ?? '').trim() }, describe: `${row.slice(2).join(':')} (${row[1]}): ${(g[0] ?? '').trim() ? `set by hand to ${(g[0] ?? '').trim()}` : 'automatic'}` };
}

export async function readWifi(p: Platform = platform): Promise<{ networks: WifiNet[]; report: ChannelReport | null; locationNeeded: boolean; problem?: string }> {
  const r = await runText(wifiCommand(p), 60000);
  if (r.missing) return { networks: [], report: null, locationNeeded: false, problem: p === 'linux' ? 'NetworkManager (nmcli) is not installed, so MendKit cannot list Wi-Fi networks here.' : 'The Wi-Fi list could not be read on this computer.' };
  let networks: WifiNet[] = [];
  let locationNeeded = false;
  if (p === 'win32') {
    // The network this computer is joined to, so it can be told apart from its neighbours.
    const iface = (await runText(['netsh.exe', 'wlan', 'show', 'interfaces'])).out;
    const bssid = /^\s*(?:AP )?BSSID\s*:\s*([0-9a-f:]{17})/im.exec(iface)?.[1] ?? '';
    ({ networks, locationNeeded } = parseNetsh(r.out, bssid));
    if (!networks.length && !locationNeeded && /no wireless interface|wireless autoconfig service|wlansvc/i.test(r.out + iface)) return { networks: [], report: null, locationNeeded: false, problem: 'This computer has no Wi-Fi adapter turned on.' };
  } else if (p === 'darwin') {
    try {
      networks = parseMacAirport(JSON.parse(r.out));
    } catch {
      return { networks: [], report: null, locationNeeded: false, problem: 'macOS did not list the Wi-Fi networks.' };
    }
  } else networks = parseNmcliWifi(r.out);
  return { networks, report: networks.length ? analyseChannels(networks) : null, locationNeeded };
}

export interface SweepProgress {
  phase: 'ping' | 'names' | 'ports' | 'done';
  done: number;
  total: number;
}

/**
 * Finds the devices on this computer's own network: a ping to every address of the local subnet (as planned by
 * sweepPlan), the address table, mDNS and SSDP names heard meanwhile, and a knock on a few ports of each device
 * found, to tell printers from cameras. `stop` ends it early.
 */
export async function sweepNetwork(o: { oui: OuiData; progress?: (p: SweepProgress) => void; stop?: () => boolean; nets?: LocalNet[]; pingWidth?: number }): Promise<{ devices: Device[]; notes: string[]; swept: number; gateway: string | null }> {
  const nets = (o.nets ?? localNets()).filter((n) => n.private && !n.vpn);
  const plan = sweepPlan(o.nets ?? localNets());
  const gateway = await readGateway();
  if (!plan.targets.length) return { devices: [], notes: plan.notes.length ? plan.notes : ['This computer is not connected to a private network.'], swept: 0, gateway };
  const names = Promise.all([mdnsBrowse(nets, 4000), ssdpSearch(nets, 4000)]);
  let done = 0;
  let noPing = false;
  const knock = async (ip: string) => {
    for (const port of [80, 443, 445, 22, 62078]) {
      const st = await tcpProbe(ip, port, 500);
      if (st !== 'no answer') return true;
    }
    return false;
  };
  const alive = await pool(
    plan.targets,
    o.pingWidth ?? 48,
    async (ip) => {
      let ok = false;
      if (!noPing) {
        const r = await runText(pingCommand(platform, ip), 4000);
        if (r.missing) noPing = true;
        else ok = pingReplied(r.out);
      }
      if (noPing) ok = await knock(ip);
      o.progress?.({ phase: 'ping', done: ++done, total: plan.targets.length });
      return ok ? ip : null;
    },
    o.stop,
  );
  const pinged = alive.filter((x): x is string => !!x);
  o.progress?.({ phase: 'names', done: 0, total: 1 });
  const arp = parseArp((await runText(arpCommand(platform))).out).filter((a) => inLocalSubnet(a.ip, nets));
  const [mdns, ssdp] = await names;
  // UPnP descriptions: only from the device that answered, inside the local subnet, small and quick.
  const upnp = new Map<string, { name: string; maker: string; model: string; type: string }>();
  const locs = [...new Map(ssdp.filter((s) => s.location).map((s) => [s.ip, s.location])).entries()];
  await pool(locs, 6, async ([ip, loc]) => {
    try {
      const u = new URL(loc);
      if (u.protocol !== 'http:' || u.hostname !== ip || !inLocalSubnet(ip, nets)) return;
      const res = await fetch(u, { signal: AbortSignal.timeout(2500), redirect: 'error' });
      const text = (await res.text()).slice(0, 65536);
      upnp.set(ip, parseUpnpDescription(text));
    } catch {
      /* no description */
    }
  });
  const self = nets.map((n) => n.address);
  const found = [...new Set([...pinged, ...arp.map((a) => a.ip), ...mdns.keys(), ...ssdp.map((s) => s.ip)])].filter((ip) => inLocalSubnet(ip, nets) && !self.includes(ip));
  done = 0;
  const ports = new Map<string, number[]>();
  const reverse = new Map<string, string>();
  await pool(
    found,
    8,
    async (ip) => {
      const st = await Promise.all(HINT_PORTS.map((p) => tcpProbe(ip, p, 900)));
      ports.set(ip, HINT_PORTS.filter((_p, i) => st[i] === 'open'));
      try {
        const n = await Promise.race([dns.promises.reverse(ip), new Promise<string[]>((r) => setTimeout(() => r([]), 1500))]);
        if (n[0]) reverse.set(ip, n[0]);
      } catch {
        /* no name */
      }
      o.progress?.({ phase: 'ports', done: ++done, total: found.length });
    },
    o.stop,
  );
  o.progress?.({ phase: 'done', done: 1, total: 1 });
  const devices = buildDevices({ arp, pinged, mdns, ssdp, upnp, ports, reverse, gateway, self, nets, oui: o.oui });
  return { devices, notes: [...plan.notes, ...(noPing ? ['Ping is not available here, so devices were found by knocking on common ports instead.'] : [])], swept: plan.targets.length, gateway };
}

export const hostName = (): string => os.hostname();
