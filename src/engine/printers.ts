/**
 * Printers moved to a new computer.
 *
 * Windows to Windows: the old computer's queues, ports and drivers are saved with Microsoft's PrintBrm (as
 * administrator) and put back on the new one with PrintBrm too, which never replaces a printer that is
 * already there. Without PrintBrm (no administrator rights, or a computer of another kind such as Windows on
 * ARM), each network printer is added on its own when its driver is already on the new computer.
 * Mac and Linux: network printers are added through CUPS as driverless (IPP Everywhere, AirPrint) printers.
 * A printer whose driver cannot be moved is listed with its make and model, so the right driver can be installed.
 * USB printers are found again when they are plugged in.
 */
import { CommandDef, Platform, SafetyDef } from './types';

export interface PrinterInfo {
  name: string;
  /** The driver's name on Windows, or the make and model on a Mac or Linux. */
  driver: string;
  connection: 'network' | 'shared' | 'usb' | 'virtual' | 'other';
  /** How to reach a network printer: ipp://, ipps://, socket://, lpd://, dnssd://, or \\server\printer. */
  uri?: string;
  /** A network printer's address. */
  host?: string;
  isDefault: boolean;
  location?: string;
}

/** Printers every Windows computer has, or that come with a program: nothing to move. */
const VIRTUAL = /^(Microsoft (Print to PDF|XPS Document Writer)|OneNote( \(Desktop\)| for Windows 10)?|Send To OneNote.*|Fax|Adobe PDF|PDF24.*|Foxit .*PDF.*|CutePDF.*|Snagit.*|Webex Document Loader|Microsoft Shared Fax Driver)$/i;

/** The output of the Windows printer listing (src/main/moveprobe.ts WIN_PRINTERS), turned into printers. */
export function printersFromWindows(raw: { printers?: any[]; ports?: any[]; default?: string }): PrinterInfo[] {
  const ports = new Map<string, any>((raw.ports ?? []).map((p) => [String(p.Name ?? ''), p]));
  const out: PrinterInfo[] = [];
  for (const p of raw.printers ?? []) {
    const name = String(p.Name ?? '').trim();
    if (!name) continue;
    const driver = String(p.DriverName ?? '');
    const portName = String(p.PortName ?? '');
    const port = ports.get(portName);
    let connection: PrinterInfo['connection'] = 'other';
    let host: string | undefined;
    let uri: string | undefined;
    // A connection to a printer shared by another computer comes first: its port can look like a virtual one.
    if (/^\\\\[^\\]+\\.+/.test(name) || String(p.Type ?? '') === 'Connection' || Number(p.Type) === 1) {
      connection = 'shared';
      uri = name.startsWith('\\\\') ? name : String(p.ShareName ?? '') && p.ComputerName ? `\\\\${p.ComputerName}\\${p.ShareName}` : undefined;
    } else if (VIRTUAL.test(name) || /^(PORTPROMPT:|FILE:|nul:|XPSPort:|PDF|SHRFAX:|Microsoft\.Office\.OneNote|ONENOTE)/i.test(portName)) connection = 'virtual';
    else if (/^USB\d+|^DOT4_|^LPT\d|^COM\d/i.test(portName)) connection = 'usb';
    else if (/^WSD-/i.test(portName)) connection = 'network';
    else if (port && (port.PrinterHostAddress || /^https?:\/\//i.test(portName))) {
      connection = 'network';
      host = port.PrinterHostAddress ? String(port.PrinterHostAddress) : hostOf(portName);
      uri = /^https?:\/\//i.test(portName) ? portName.replace(/^http/i, 'ipp') : `socket://${host}:${Number(port.PortNumber) || 9100}`;
    } else if (/^(IP_)?\d{1,3}(\.\d{1,3}){3}(_\d+)?$/.test(portName)) {
      connection = 'network';
      host = /(\d{1,3}(\.\d{1,3}){3})/.exec(portName)![1];
      uri = `socket://${host}:9100`;
    } else if (/Microsoft (Print To PDF|XPS)|Send to Microsoft OneNote|OneNote/i.test(driver)) connection = 'virtual';
    out.push({ name, driver, connection, ...(uri ? { uri } : {}), ...(host ? { host } : {}), isDefault: String(raw.default ?? '') === name, ...(p.Location ? { location: String(p.Location) } : {}) });
  }
  return out;
}

/** The address inside a printer URI (ipp://host:631/..., socket://host:9100, lpd://host/queue). */
export function hostOf(uri: string): string | undefined {
  const m = /^[a-z]+:\/\/(?:[^@/]*@)?(\[[0-9a-f:.%]+\]|[^/:?#]+)/i.exec(uri);
  return m ? m[1] : undefined;
}

/**
 * CUPS printers (Mac and Linux) from `lpstat -v` ("device for NAME: URI"), `lpstat -d` ("system default
 * destination: NAME") and, per printer, `lpoptions -p NAME` (printer-make-and-model='...').
 */
export function printersFromCups(lpstatV: string, lpstatD: string, options: Record<string, string>): PrinterInfo[] {
  const def = /destination:\s*(\S+)/.exec(lpstatD)?.[1] ?? '';
  const out: PrinterInfo[] = [];
  for (const line of lpstatV.split('\n')) {
    // English and the common translations put the URI after the last ": ".
    const m = /^\S+\s+\S+\s+(\S+?):\s+(\S+)\s*$/.exec(line.trim()) ?? /^.*?\s(\S+):\s+(\S+:\/\/?\S*)\s*$/.exec(line.trim());
    if (!m) continue;
    const [, name, uri] = m;
    const opts = options[name] ?? '';
    const model = /printer-make-and-model='([^']*)'/.exec(opts)?.[1] ?? /printer-make-and-model=(\S+)/.exec(opts)?.[1] ?? '';
    const location = /printer-location='([^']*)'/.exec(opts)?.[1];
    const scheme = uri.split(':')[0].toLowerCase();
    const connection: PrinterInfo['connection'] = ['ipp', 'ipps', 'http', 'https', 'socket', 'lpd', 'dnssd', 'mdns'].includes(scheme) ? 'network' : scheme === 'smb' ? 'shared' : scheme === 'usb' || scheme === 'hp' && /usb/i.test(uri) ? 'usb' : ['cups-pdf', 'file', 'pdf'].includes(scheme) ? 'virtual' : 'other';
    const host = connection === 'network' && scheme !== 'dnssd' && scheme !== 'mdns' ? hostOf(uri) : undefined;
    out.push({ name, driver: model, connection, uri, ...(host ? { host } : {}), isDefault: name === def, ...(location ? { location } : {}) });
  }
  return out;
}

/** A printer name CUPS accepts: no spaces, "/", "\", "#" or control characters, at most 127 characters. */
export function cupsName(name: string): string {
  const s = name.replace(/^\\\\[^\\]+\\/, '').replace(/[\s/\\#\x00-\x1f\x7f'"]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 127);
  return s || 'Printer';
}

export interface PrinterPlan {
  printer: PrinterInfo;
  verdict: 'move' | 'manual' | 'skip';
  detail: string;
  after?: string;
  /** How it is added: PrintBrm puts back everything at once; the others add this one printer. */
  how?: 'printbrm' | 'windows-port' | 'windows-shared' | 'cups-driverless';
}

/**
 * What happens to each printer. `have` lists printer names already on the new computer (never replaced);
 * `drivers` lists the driver names the new Windows computer already has; `printbrm` says whether a PrintBrm
 * export came with the move and can be used here.
 */
export function printerPlans(list: PrinterInfo[], target: Platform, opts: { have: string[]; drivers?: string[]; printbrm?: boolean }): PrinterPlan[] {
  const have = new Set(opts.have.map((n) => n.toLowerCase()));
  const drivers = new Set((opts.drivers ?? []).map((d) => d.toLowerCase()));
  return list.map((p): PrinterPlan => {
    const install = `Install the driver for ${p.driver || 'this printer'} from the maker's website, then add the printer${p.host ? ` at ${p.host}` : ''}.`;
    if (p.connection === 'virtual') return { printer: p, verdict: 'skip', detail: `${p.name} is a built-in or program printer, not a real one.` };
    const nameHere = target === 'win32' ? p.name : cupsName(p.name);
    if (have.has(nameHere.toLowerCase())) return { printer: p, verdict: 'skip', detail: `A printer called ${nameHere} is already on the new computer, so it is left as it is.` };
    if (p.connection === 'usb') return { printer: p, verdict: 'manual', detail: `${p.name} is connected by USB.`, after: `Plug ${p.name} into the new computer. ${target === 'linux' ? 'Most printers are found by themselves; if not, ' : 'The system usually finds it; if not, '}${install}` };
    if (target === 'win32') {
      if (opts.printbrm) return { printer: p, verdict: 'move', how: 'printbrm', detail: `${p.name} is put back with its driver and port by Windows' own printer migration (PrintBrm).` };
      if (p.connection === 'shared' && p.uri?.startsWith('\\\\')) return { printer: p, verdict: 'move', how: 'windows-shared', detail: `${p.name} is connected again from ${p.uri.split('\\').filter(Boolean)[0]}. The other computer must be on and reachable.` };
      if (p.connection === 'network' && p.host && p.driver && drivers.has(p.driver.toLowerCase())) return { printer: p, verdict: 'move', how: 'windows-port', detail: `${p.name} is added at ${p.host} with the ${p.driver} driver, which this computer already has.` };
      if (p.connection === 'network') return { printer: p, verdict: 'manual', detail: `${p.name}: its driver (${p.driver || 'unknown'}) is not on the new computer, so MendKit cannot add it.`, after: `Open Settings, Bluetooth & devices, Printers & scanners and click Add device: Windows finds most network printers and installs a driver by itself. If it does not, ${install.charAt(0).toLowerCase()}${install.slice(1)}` };
      return { printer: p, verdict: 'manual', detail: `${p.name} is connected in a way MendKit cannot move.`, after: install };
    }
    // Mac and Linux: CUPS, driverless.
    if (p.connection === 'network' && p.uri && /^(ipp|ipps|dnssd|mdns|http|https):/i.test(p.uri)) return { printer: p, verdict: 'move', how: 'cups-driverless', detail: `${p.name} is added as a driverless printer (IPP Everywhere or AirPrint)${p.host ? ` at ${p.host}` : ''}. If a test page does not print, install the maker's driver.` };
    if (p.connection === 'network' && p.host) return { printer: p, verdict: 'move', how: 'cups-driverless', detail: `${p.name} at ${p.host} is added as a driverless printer. Most network printers made since 2013 work this way; if a test page does not print, install the maker's driver.` };
    return { printer: p, verdict: 'manual', detail: `${p.name} cannot be added without its driver.`, after: install };
  });
}

const PRINTER_SAFETY: SafetyDef = { level: 'change', warn: 'Adds printers from the old computer. Printers already on this computer are never replaced.', undo: 'Undo Center, Settings from the old computer, Put back: the printers MendKit added are removed again.' };
const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** Windows: PrintBrm restore of the old computer's export, never replacing what is there (no -O FORCE). */
export function printbrmRestoreCommand(file: string): CommandDef {
  const script = [
    "$ErrorActionPreference = 'Continue'",
    `$f = ${psq(file)}`,
    "$before = @(Get-Printer -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })",
    "& (Join-Path $env:windir 'System32\\spool\\tools\\PrintBrm.exe') -R -F $f -NOACL 2>&1 | Out-String",
    "$added = @(Get-Printer -ErrorAction SilentlyContinue | Where-Object { $before -notcontains $_.Name } | ForEach-Object { $_.Name })",
    "'MK_ADDED_PRINTERS ' + (ConvertTo-Json -InputObject $added -Compress)",
  ].join('\n');
  return { id: 'move-printers-printbrm', name: 'Put back the printers (PrintBrm)', description: '', exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script], admin: true, literalArgs: true, typicalMinutes: 5, timeoutMinutes: 30, safety: PRINTER_SAFETY, friendly: { title: 'Printers from the old computer', ok: 'The printers were put back with their drivers.', problem: 'Windows could not put the printers back. Add them from Settings, Printers & scanners.' } };
}

/** Windows: one network printer on a TCP/IP port, with a driver this computer already has. */
export function windowsAddPrinterCommand(p: PrinterInfo, i: number): CommandDef {
  const port = `MendKit_${p.host}`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$n = ${psq(p.name)}; $h = ${psq(p.host ?? '')}; $d = ${psq(p.driver)}; $port = ${psq(port)}`,
    "if (Get-Printer -Name $n -ErrorAction SilentlyContinue) { 'MK_ALREADY_THERE'; exit 0 }",
    "if (-not (Get-PrinterPort -Name $port -ErrorAction SilentlyContinue)) { Add-PrinterPort -Name $port -PrinterHostAddress $h; 'MK_PORT_ADDED' }",
    'Add-Printer -Name $n -DriverName $d -PortName $port',
    "'MK_PRINTER_ADDED'",
  ].join('\n');
  return { id: `move-printer-${i}`, name: `Add the printer ${p.name}`, description: '', exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script], admin: true, literalArgs: true, typicalMinutes: 1, safety: PRINTER_SAFETY, friendly: { title: `Printer ${p.name}`, ok: `${p.name} was added.`, problem: `${p.name} could not be added. Add it from Settings, Printers & scanners.`, notes: [{ pattern: 'MK_ALREADY_THERE', level: 'info', message: `A printer called ${p.name} was already here, so it was left as it is.` }] } };
}

/** Windows: a shared printer on another computer (\\server\printer), for this account. */
export function windowsSharedPrinterCommand(p: PrinterInfo, i: number): CommandDef {
  const script = ["$ErrorActionPreference = 'Stop'", `$c = ${psq(p.uri ?? p.name)}`, "if (Get-Printer -Name $c -ErrorAction SilentlyContinue) { 'MK_ALREADY_THERE'; exit 0 }", 'Add-Printer -ConnectionName $c', "'MK_PRINTER_ADDED'"].join('\n');
  return { id: `move-printer-${i}`, name: `Connect the shared printer ${p.name}`, description: '', exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script], admin: false, literalArgs: true, typicalMinutes: 1, safety: PRINTER_SAFETY, friendly: { title: `Printer ${p.name}`, ok: `${p.name} was connected.`, problem: `${p.name} could not be connected. The computer sharing it must be switched on and on the same network; try again there.`, notes: [{ pattern: 'MK_ALREADY_THERE', level: 'info', message: `${p.name} was already connected.` }] } };
}

/** The URI CUPS should use for a driverless printer. */
export function driverlessUri(p: PrinterInfo): string | null {
  if (p.uri && /^(ipp|ipps|dnssd|mdns):/i.test(p.uri)) return p.uri;
  if (p.uri && /^https?:/i.test(p.uri)) return p.uri.replace(/^http/i, 'ipp');
  if (p.host) return `ipp://${p.host}/ipp/print`;
  return null;
}

/** Mac and Linux: a driverless CUPS queue (lpadmin -m everywhere), never replacing one of the same name. */
export function cupsAddPrinterCommand(p: PrinterInfo, i: number): CommandDef | null {
  const uri = driverlessUri(p);
  if (!uri || /[\s'"\\]/.test(uri)) return null;
  const name = cupsName(p.name);
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const script = `if lpstat -p ${q(name)} >/dev/null 2>&1; then echo MK_ALREADY_THERE; exit 0; fi; lpadmin -p ${q(name)} -E -v ${q(uri)} -m everywhere${p.location ? ` -L ${q(p.location)}` : ''} && echo MK_PRINTER_ADDED`;
  return { id: `move-printer-${i}`, name: `Add the printer ${name}`, description: '', exec: 'sh', args: ['-c', script], admin: true, literalArgs: true, typicalMinutes: 1, timeoutMinutes: 3, safety: PRINTER_SAFETY, friendly: { title: `Printer ${name}`, ok: `${name} was added as a driverless printer. Print a test page to check it.`, problem: `${name} could not be added as a driverless printer. Install the maker's driver for ${p.driver || 'it'}.`, notes: [{ pattern: 'MK_ALREADY_THERE', level: 'info', message: `A printer called ${name} was already here, so it was left as it is.` }] } };
}

/** Takes away a printer MendKit added (built from the undo record, never from saved command text). */
export function removePrinterCommand(platform: Platform, name: string): CommandDef {
  const base = { id: 'move-undo-printer', name: `Remove the printer ${name}`, description: '', admin: true, literalArgs: true, typicalMinutes: 1, safety: { level: 'change' as const, warn: 'Removes a printer MendKit added from the old computer.', undo: 'Add it again from Migrate, or from the system printer settings.' }, friendly: { title: `Printer ${name}`, ok: `${name} was removed.`, problem: `${name} could not be removed. Remove it from the system printer settings.` } };
  if (platform === 'win32') return { ...base, exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', `Remove-Printer -Name ${psq(name)} -ErrorAction Stop`] };
  if (/[\s/\\#'"]/.test(name)) throw new Error('Bad printer name');
  return { ...base, exec: 'lpadmin', args: ['-x', name] };
}

/** Makes a printer the default for this account (Windows: this person; Mac and Linux: lpoptions, this person). */
export function defaultPrinterCommand(platform: Platform, name: string): CommandDef {
  const base = { id: 'move-default-printer', name: `Make ${name} the default printer`, description: '', admin: false, literalArgs: true, typicalMinutes: 1, safety: { level: 'change' as const, warn: 'Changes which printer is used when none is chosen.', undo: 'Choose another default printer in the system printer settings.' }, friendly: { title: 'Default printer', ok: `${name} is now the default printer.`, problem: 'The default printer could not be set. Choose it in the system printer settings.' } };
  if (platform === 'win32') return { ...base, exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-CimInstance Win32_Printer | Where-Object { $_.Name -eq ${psq(name)} } | Select-Object -First 1; if (-not $p) { exit 1 }; Invoke-CimMethod -InputObject $p -MethodName SetDefaultPrinter | Out-Null`] };
  return { ...base, exec: 'lpoptions', args: ['-d', cupsName(name)] };
}
