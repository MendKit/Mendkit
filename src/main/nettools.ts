import { app, BrowserWindow, ipcMain, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { ChannelReport, Device, DnsAdvice, DnsChange, dnsAdvice, dnsChangeProblems, dnsSetCommand, dnsUndoCommand, DnsTiming, loadOui, localNets, PORT_NAMES, portCheckProblem, PUBLIC_DNS, routerUrl, tcpProbe, WifiNet } from '../engine/nettools';
import { thisComputer } from '../engine/appsettings';
import { requireConfirmed } from '../engine/safety';
import { Engine } from '../engine/runner';
import { Platform, RunSummary } from '../engine/types';
import { dnsServersHere, dnsTimings, readDnsTarget, readGateway, readWifi, sweepNetwork } from './netprobe';
import { ResultLine, saveResults } from './seclib';
import { isElevated } from './system';

/**
 * Network tools (all systems): devices on this network, Wi-Fi channels, DNS speed, the router's admin page and a
 * port check. All read-only and limited to this computer's own private subnet. The one change, setting DNS
 * servers, asks first (the main process refuses without the confirmation), records what was there, and the Undo
 * Center puts it back.
 */
export function registerNetTools(ctx: { engine: Engine; getWin: () => BrowserWindow | null }): void {
  const { engine } = ctx;
  const platform = process.platform as Platform;
  const oui = loadOui(path.join(app.getAppPath(), 'definitions'));
  const journal = () => path.join(app.getPath('userData'), 'net-dns-changes.json');
  const readJournal = (): DnsChange[] => {
    try {
      const j = JSON.parse(fs.readFileSync(journal(), 'utf8'));
      return Array.isArray(j) ? j : [];
    } catch {
      return [];
    }
  };
  const writeJournal = (j: DnsChange[]) => fs.writeFileSync(journal(), JSON.stringify(j, null, 2));
  let sweeping = false;
  let stop = false;
  // The last results, kept here so "Add to the report" writes what MendKit itself found, not what a screen sends.
  let last: { devices?: { devices: Device[]; swept: number }; wifi?: { networks: WifiNet[]; report: ChannelReport | null }; dns?: { current: DnsTiming[]; publics: DnsTiming[]; advice: DnsAdvice } } = {};

  ipcMain.handle('net-overview', async () => {
    const nets = localNets();
    const gateway = await readGateway();
    return {
      platform,
      nets: nets.map((n) => ({ iface: n.iface, address: n.address, cidr: n.cidr, private: n.private })),
      gateway,
      routerUrl: routerUrl(gateway, nets),
      dns: dnsServersHere(gateway),
      elevated: isElevated(),
    };
  });

  ipcMain.handle('net-devices', async () => {
    if (sweeping) throw new Error('MendKit is already looking for devices. Wait for it to finish, or press Stop.');
    sweeping = true;
    stop = false;
    try {
      const r = await sweepNetwork({ oui, progress: (p) => ctx.getWin()?.webContents.send('mendkit:net', p), stop: () => stop });
      last.devices = { devices: r.devices, swept: r.swept };
      return { ...r, stopped: stop };
    } finally {
      sweeping = false;
    }
  });
  ipcMain.handle('net-cancel', () => {
    stop = true;
  });

  ipcMain.handle('net-wifi', async () => {
    const r = await readWifi();
    last.wifi = { networks: r.networks, report: r.report };
    return r;
  });
  ipcMain.handle('net-open-location', () => {
    // Windows 11 lists nearby Wi-Fi networks only for apps allowed to use the location.
    if (platform === 'win32') shell.openExternal('ms-settings:privacy-location');
    return platform === 'win32';
  });

  ipcMain.handle('net-dns-test', async () => {
    const gateway = await readGateway();
    const servers = dnsServersHere(gateway);
    const [t, target] = await Promise.all([dnsTimings(servers), readDnsTarget()]);
    const advice = dnsAdvice(t.current, t.publics);
    last.dns = { ...t, advice };
    return { ...t, advice, providers: PUBLIC_DNS, target: { describe: target.describe, canChange: !!target.target, why: target.why ?? '' } };
  });

  ipcMain.handle('net-dns-set', async (_e, providerId: string, confirmed?: boolean): Promise<RunSummary> => {
    requireConfirmed(confirmed, 'Changing the DNS servers');
    const prov = PUBLIC_DNS.find((p) => p.id === String(providerId));
    if (!prov) throw new Error('Choose one of the DNS services listed.');
    // Read again now: the change is built from the setting as it is at this moment, and refuses if it moves.
    const t = await readDnsTarget();
    if (!t.target) throw new Error(t.why || 'MendKit cannot change the DNS servers on this computer.');
    const cmd = dnsSetCommand(t.target, prov.servers);
    const rec: DnsChange = { id: new Date().toISOString().replace(/[:.]/g, '-'), when: new Date().toISOString(), platform, title: `DNS set to ${prov.name} (${prov.servers.join(', ')}) on ${t.describe.split(':')[0]}`, target: t.target, set: prov.servers, computer: thisComputer() };
    const summary = await engine.runSteps('net-dns-set', `Set DNS to ${prov.name}`, 'command', [cmd], { elevated: isElevated() });
    if (summary.steps[0]?.status === 'ok') writeJournal([...readJournal(), rec]);
    return summary;
  });

  ipcMain.handle('net-dns-undo-list', () => readJournal().filter((r) => !dnsChangeProblems(r, platform).length).map((r) => ({ id: r.id, when: r.when, title: r.title })));
  ipcMain.handle('net-dns-undo', async (_e, id: string, confirmed?: boolean): Promise<RunSummary> => {
    requireConfirmed(confirmed, 'Putting back the DNS servers');
    const rec = readJournal().find((r) => r.id === String(id));
    if (!rec) throw new Error('MendKit has no record of that change. It may have been put back already.');
    const bad = dnsChangeProblems(rec, platform);
    if (bad.length) throw new Error(`MendKit will not use this record, because ${bad[0]}.`);
    const summary = await engine.runSteps('net-dns-undo', 'Put back the DNS servers', 'command', [dnsUndoCommand(rec)], { elevated: isElevated() });
    if (summary.steps[0]?.status === 'ok') writeJournal(readJournal().filter((r) => r.id !== rec.id));
    return summary;
  });

  ipcMain.handle('net-router-open', async () => {
    const url = routerUrl(await readGateway(), localNets());
    if (!url) throw new Error('No router was found on this computer\'s local network.');
    await shell.openExternal(url);
    return url;
  });

  ipcMain.handle('net-port-check', async (_e, ip: string, ports: number[]) => {
    const host = String(ip ?? '').trim();
    const list = [...new Set((Array.isArray(ports) ? ports : []).map(Number))];
    const problem = portCheckProblem(host, list, localNets());
    if (problem) throw new Error(problem);
    const out: { port: number; state: string; name: string }[] = [];
    for (const port of list) out.push({ port, state: await tcpProbe(host, port), name: PORT_NAMES[port] ?? '' });
    return out;
  });

  /** Writes the last results as a MendKit run, for Reports, the customer report and the job report. */
  ipcMain.handle('net-report', async (_e, what: string): Promise<RunSummary> => {
    const lines: ResultLine[] = [];
    if (what === 'devices' && last.devices) {
      const d = last.devices.devices;
      lines.push({ id: 'record-net-devices', title: 'Devices on this network', level: 'info', message: `${d.length} device${d.length === 1 ? '' : 's'} found (${last.devices.swept} addresses tried): ${d.slice(0, 25).map((x) => `${x.label} at ${x.ip}${x.names[0] ? ` "${x.names[0]}"` : ''}`).join('; ')}${d.length > 25 ? '; and more (the log lists them all)' : ''}.`, detail: d.map((x) => `${x.ip}  ${x.mac || '-'}  ${x.label}  ${x.names.join(', ')}  ${x.model}  ports ${x.ports.join(',') || '-'}`) });
    } else if (what === 'wifi' && last.wifi?.report) {
      const r = last.wifi.report;
      lines.push({ id: 'record-net-wifi', title: 'Wi-Fi channels', level: r.current && r.best24 !== null && r.current.band === '2.4' && r.current.channel !== r.best24 && /Set your router/.test(r.advice) ? 'attention' : 'info', message: r.advice, detail: last.wifi.networks.map((n) => `${n.ssid || '(hidden)'}  ${n.band} GHz  channel ${n.channel}  signal ${n.signal}%${n.connected ? '  (this computer)' : ''}`) });
    } else if (what === 'dns' && last.dns) {
      const a = last.dns.advice;
      lines.push({ id: 'record-net-dns', title: 'DNS speed', level: a.verdict === 'failing' ? 'problem' : a.verdict === 'faster' ? 'attention' : 'good', message: a.text, detail: [...last.dns.current, ...last.dns.publics].map((t) => `${t.label} (${t.server}): median ${t.median ?? '-'} ms, ${t.failures} failed`) });
    } else throw new Error('Run the check first, then add it to the report.');
    return saveResults(engine, `net-${what}`, what === 'devices' ? 'Devices on this network' : what === 'wifi' ? 'Wi-Fi channel check' : 'DNS speed test', 'recipe', lines);
  });
}
